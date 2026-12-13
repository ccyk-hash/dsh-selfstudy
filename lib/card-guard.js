/**
 * 入库门禁（runbook Phase 4 Task 4.3）：卡片写进 `cards` 之前必须过的四道闸。
 *
 * 这四道闸对应 2026-12 那次 901 张卡的人工清洗里被反复踩到的四个坑：
 *
 * 1. **资源状态**——`resources.status='archived'` 的旧版本切片不该再长出新卡。
 *    归档是「这份资料被替代了」，从它身上抽卡等于把过期结论灌进 FSRS。
 * 2. **完全重复**——唯一键是 `(subject_id, TRIM(front), TRIM(back))`。
 *    旧实现只按 `(unit_id, front)` 去重，同一句话从两份切片进来就变成两张卡，
 *    复习时会被问两遍、调度两次，等于把权重偷偷加倍。
 * 3. **泛化/噪声正面**——`存疑…`、`待核对`、`导读`、`结论概述`、`四个数`
 *    这类是教材版式的残渣，不是可提问的知识点；正面还必须长到能自包含。
 * 4. **kind 口径**——正面带问号就说明这是一问一答，不允许再写成 `term`/`note`
 *    （`note` 是摘录、`term` 是词条），必须落到 `qa`（问句）或 `def`（定义）。
 *
 * 门禁只做**判断**，不碰库：调用方拿到 `{ ok, reason }` 自己决定是丢弃、
 * 降级为 `audit='rejected'`，还是报错。这样批量导入、手动出卡、遗留迁移
 * 三条写库路径可以共用一套规则，但各自的失败处理方式不同。
 */

/** 噪声正面的版式词：命中即视为「不是知识点」。全部按「整串等于」匹配。 */
export const NOISE_FRONTS = new Set([
  '存疑',
  '待核对',
  '已核准',
  '建议',
  '导读',
  '结论概述',
  '四个数',
  '本节要点',
  '本章要点',
  '要点',
  '摘录',
  '过渡',
  '说明',
  '注释',
  '勘误',
  '读法',
  '小结',
  '前言',
  '后记',
  '目录',
])

/** 噪声正面的前缀：`存疑1`、`存疑 3`、`存疑（一）` 都是同一类残渣。 */
export const NOISE_PREFIXES = ['存疑', '待核对', '待补', '已核准', '过渡', '导读', '§', '第', '附录']

/** 正面最小长度（字符）。短于此长度无法自包含，必须改写。 */
export const MIN_FRONT_LENGTH = 6

/** 背面最小长度：少于 10 字基本是「见 back」「同上」这类指针而不是答案。 */
export const MIN_BACK_LENGTH = 10

/** 允许的 kind 取值。 */
export const CARD_KINDS = new Set(['def', 'fact', 'qa', 'term', 'note'])

const QUESTION_MARK = /[？?]/

/** 归一化：去首尾空白、压掉连续空白。去重与比较都用它。 */
export function normalizeText(value) {
  return String(value ?? '')
    .replace(/[\u3000\t\r\n]+/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim()
}

/** 这张正面是不是版式噪声。返回命中的原因，没命中返回 `null`。 */
export function noiseReason(front) {
  const text = normalizeText(front)
  if (text === '') return 'EMPTY_FRONT'
  if (NOISE_FRONTS.has(text)) return `NOISE_FRONT:${text}`
  // 纯括号/纯符号的正面（`【拓展】`、`（续）`、`---`）也不是知识点。
  if (/^[【（(\[「『<《].*[】）)\]」』>》]$/.test(text) && text.length <= 12) return 'NOISE_FRONT:bracket'
  if (/^[-—=*·\s]+$/.test(text)) return 'NOISE_FRONT:symbol'
  for (const prefix of NOISE_PREFIXES) {
    if (text.startsWith(prefix) && text.length <= prefix.length + 2) return `NOISE_FRONT:${prefix}*`
  }
  return null
}

/**
 * kind 口径校正。
 *
 * 正面带问号 → 只能是 `qa`（问句）或 `def`（`…是什么？` 的定义式问句）；
 * 已经写成 `qa`/`def`/`fact` 的原样放行，`term`/`note` 一律抬成 `qa`。
 */
export function coerceKind(front, kind) {
  const wanted = String(kind ?? '').trim()
  const fallback = CARD_KINDS.has(wanted) ? wanted : 'qa'
  if (!QUESTION_MARK.test(normalizeText(front))) return fallback
  if (fallback === 'qa' || fallback === 'def' || fallback === 'fact') return fallback
  return 'qa'
}

/** 去重键：`(subject_id, front, back)`，三段都做空白归一化。 */
export function cardIdentity(subjectId, front, back) {
  return [String(subjectId ?? '').trim(), normalizeText(front), normalizeText(back)].join('\u0000')
}

/**
 * 单张卡的判断（不查库）。
 *
 * @param {{ subjectId?: string, front?: string, back?: string, kind?: string,
 *   enforceLength?: boolean }} input
 * @returns {{ ok: boolean, reason: string, kind: string }}
 */
export function checkCard(input) {
  const front = normalizeText(input?.front)
  const back = normalizeText(input?.back)
  const enforceLength = input?.enforceLength !== false
  if (front === '') return { ok: false, reason: 'EMPTY_FRONT', kind: 'qa' }
  if (back === '') return { ok: false, reason: 'EMPTY_BACK', kind: 'qa' }
  const noise = noiseReason(front)
  if (noise !== null) return { ok: false, reason: noise, kind: coerceKind(front, input?.kind) }
  if (enforceLength && front.length < MIN_FRONT_LENGTH) {
    return { ok: false, reason: 'FRONT_TOO_SHORT', kind: coerceKind(front, input?.kind) }
  }
  if (enforceLength && back.length < MIN_BACK_LENGTH) {
    return { ok: false, reason: 'BACK_TOO_SHORT', kind: coerceKind(front, input?.kind) }
  }
  return { ok: true, reason: '', kind: coerceKind(front, input?.kind) }
}

/** 读资源状态；`resourceId` 为空或查不到都当作 `'canonical'`（未归档）。 */
export function resourceStatus(db, resourceId) {
  const id = String(resourceId ?? '').trim()
  if (id === '') return 'canonical'
  const row = db.prepare('SELECT status FROM resources WHERE id = ?').get(id)
  return row?.status ?? 'canonical'
}

/**
 * 带库的门禁：资源状态 + 单卡判断 + 完全重复。
 *
 * @param {any} db
 * @param {{ subjectId?: string, resourceId?: string, front?: string, back?: string,
 *   kind?: string, enforceLength?: boolean }} input
 * @returns {{ ok: boolean, reason: string, kind: string }}
 */
export function guardCard(db, input) {
  const status = resourceStatus(db, input?.resourceId)
  if (status === 'archived') return { ok: false, reason: 'RESOURCE_ARCHIVED', kind: 'qa' }
  const verdict = checkCard(input)
  if (!verdict.ok) return verdict
  const subjectId = String(input?.subjectId ?? '').trim()
  const dup = db
    .prepare('SELECT id FROM cards WHERE subject_id = ? AND TRIM(front) = ? AND TRIM(back) = ? LIMIT 1')
    .get(subjectId, normalizeText(input?.front), normalizeText(input?.back))
  if (dup) return { ok: false, reason: `DUPLICATE:${dup.id}`, kind: verdict.kind }
  return verdict
}
