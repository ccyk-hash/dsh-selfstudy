/**
 * lib/syllabus-miner.js — 海量资料考纲定位与信号挖掘引擎（阶段 S1.2）
 *
 * 三条硬约束（来自 dsh_selfstudy_syllabus_upgrade_plan.md §3.1）：
 *   1. **零 LLM**：本模块不 import 任何模型客户端、不发网络请求，纯函数式读库 + 读盘；
 *   2. **零全量拼接**：逐个单元 `readUnitBody()` 读 `vault/` 下的 Markdown，
 *      任何时刻内存里只有一份正文，200 份资料也不会有「拼串 OOM」；
 *   3. **单单元证据包 ≤ 450 字符**：`EvidenceBundle` 序列化长度由
 *      `fitEvidenceBundleBudget()` 逐级降配保证，S2 的 Map 阶段据此切批。
 *
 * 四个入口（S1.2 契约）：
 *   - `discoverAnchorResources(studyDb, subjectId, opts)` —— 资料先验权重与显式考纲源发现；
 *   - `mapExamSamplesToUnits(studyDb, searchDb, opts)` —— 真题/样卷反向映射到教材单元；
 *   - `mineUnitSignals(studyDb, searchDb, opts)` —— 逐单元信号密度扫描 → `EvidenceBundle[]`；
 *   - `draftWeightsFromSignals(bundles, existingWeights, opts)` —— 离线启发式出权重草稿。
 *
 * 与既有模块的分工：
 *   - 章节口径沿用 `lib/exam.js: chapterOf()` 的「`·` 前主标题」习惯，
 *     但额外把「第一章 / 第3章 / Chapter 3 / 1.2 / 03_xxx」归一成 `ch01` 这种稳定键，
 *     否则「第一章 绪论」与「第1章 绪论」在课件与教材之间永远对不上；
 *   - 正文只经 `lib/md-normalizer.js: readUnitBody(dataDir, unit)` 读取，
 *     与金库、检索、AI 讲义三处同一条读法（剥 Frontmatter、只收 `.md`）。
 */

import { readUnitBody } from './md-normalizer.js'
import { searchDocs } from './search.js'

/** 证据包序列化上限（字符）。 */
export const EVIDENCE_BUDGET = 450
/** 单条 cue 截断长度。 */
export const CUE_MAX_CHARS = 160
/** 单条跳过线索截断长度。 */
export const SKIP_CUE_MAX_CHARS = 80
/** 证据包里 headings / cues / skipCues 的条数上限。 */
export const HEADINGS_MAX = 8
export const CUES_MAX = 3
export const SKIP_CUES_MAX = 2

export const MINER_VERSION = 1

/* ───────────────────────────── 正则与词表 ───────────────────────────── */

/** 强考纲提示词（§3.1-3 Positive Cues）。 */
export const POSITIVE_CUE_RE =
  /(重点|必考|核心|掌握|熟记|常考|易错|考点|大题|简答|论述|推导|机理|区分|★|※)/

/** 弱化/排除提示词（§3.1-3 Negative Cues）。 */
export const NEGATIVE_CUE_RE = /(不考|不做要求|选学|自学了解|略讲|阅读材料|拓展内容|非重点)/

/** 资料标题/路径命中即视为「显式考纲源」（§3.1-1）。 */
export const OUTLINE_TITLE_RE =
  /(考纲|教学大纲|复习提纲|期末重点|期中重点|划重点|必背|考点汇总|syllabus|review|outline)/i

/** 页边料：目录、封面、致谢等不算「核心章节」。 */
const MARGIN_TITLE_RE =
  /(目录|封面|致谢|参考文献|课程介绍|评分标准|作业要求|syllabus|schedule)/i

/** 单元级硬排除：标题本身就写着不考/选学。 */
const UNIT_SKIP_TITLE_RE = /(不考|选学|略讲|作废)/

/** 句级硬排除：整章/整节范围声明（「本章不考」「以下内容不作要求」）。 */
const UNIT_SKIP_SENT_RE =
  /(本章|本节|此部分|这一章|以下内容).{0,6}(不考|不做要求|略讲|选学)/

/** 题干虚词：检索前剥掉，避免「下列/正确的是」把 BM25 拉向无关单元。 */
const QUESTION_STOPWORDS =
  /(下列|以下|关于|正确|不正确|错误|的是|试述|简述|试说明|说明|指出|写出|何谓|什么|哪些|属于|主要|作用|原理|比较|并且|以及|其中|已知|要求|请|回答|叙述|阐述|选择|填空|判断|计算|推导|分[)）]?)/g

/** 题型标题识别（`## 选择题` / `## 三、机理题`）。 */
const QUESTION_TYPE_RE =
  /(选择|填空|判断|简答|论述|计算|机理|推导|名词解释|合成|鉴别|问答|推断|结构|反应)/

/** 题号起点：`1.` `1、` `1)` `（1）` `一、`。 */
const QUESTION_START_RE = /^\s*(?:(\d+)\s*[.、)）]|([一二三四五六七八九十]+)\s*、)\s*/

const CJK_RUN_RE = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]{2,}/g

/* ───────────────────────────── 小工具 ───────────────────────────── */

/** 句读切分：先按行，再按中文句末标点。空行产生的空串一律丢掉。 */
function splitSentences(body) {
  const out = []
  for (const block of String(body ?? '').split(/\n+/)) {
    const line = block.trim()
    if (!line) continue
    if (/^#{1,6}\s/.test(line)) continue // 标题单独走 headings，不进句子池
    for (const part of line.split(/(?<=[。！？!?；;])/)) {
      const s = part.trim()
      if (s) out.push(s)
    }
  }
  return out
}

/** 取 Top-N，按「分值降序 → 出现顺序升序」稳定排序。 */
function topScored(items) {
  return items
    .map((item, index) => ({ ...item, index }))
    .sort((a, b) => (b.score - a.score) || (a.index - b.index))
}

/** 中文数字 → 整数（1–99 足够覆盖教材章节）。 */
export function cnToInt(str) {
  const s = String(str ?? '').trim()
  if (/^\d+$/.test(s)) return Number(s)
  const map = { 零: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 }
  if (s === '十') return 10
  if (s.includes('十')) {
    const [tens, ones] = s.split('十')
    const t = tens ? (map[tens] ?? 0) : 1
    const o = ones ? (map[ones] ?? 0) : 0
    return t * 10 + o
  }
  return map[s] ?? Number.NaN
}

const pad2 = (n) => String(Math.max(0, Number(n) || 0)).padStart(2, '0')

/**
 * 章节键：`第一章 烷烃 · 0001` → `ch01`；`Chapter 3` → `ch03`；`绪论` → `ch00`。
 *
 * 沿 `lib/exam.js: chapterOf()` 的口径先取 `·` 前主标题，再做确定性归一，
 * 保证教材（第一章）与课件（Ch.1）能落到同一章上。
 *
 * @param {string} title
 * @returns {string} `chNN` | `appendix` | `misc`
 */
export function extractChapterKey(title) {
  const head = String(title ?? '').split('·')[0].trim()
  if (!head) return 'misc'

  let m
  if ((m = head.match(/^第\s*([零一二两三四五六七八九十\d]+)\s*章/))) {
    const n = cnToInt(m[1])
    if (Number.isFinite(n) && n >= 0) return `ch${pad2(n)}`
  }
  if ((m = head.match(/^(?:chapter|ch\.?)\s*(\d+)/i))) {
    return `ch${pad2(Number(m[1]))}`
  }
  if ((m = head.match(/^(\d+)\.\d+/))) {
    return `ch${pad2(Number(m[1]))}`
  }
  // 裸数字只在「1–2 位、且后面是分隔符而非顿号」时算章号：
  // 「03_烯烃」→ ch03，但「1、概念」是节序号、「2024 真题」是年份，都不该抢章。
  if ((m = head.match(/^(\d{1,2})(?:\s|[_\-—–:：]|$)/))) {
    const n = Number(m[1])
    if (Number.isFinite(n) && n >= 0 && n <= 40) return `ch${pad2(n)}`
  }
  if (/^(绪论|前言|导论|引言|总论|概论|introduction|preface)/i.test(head)) return 'ch00'
  if (/^(附录|appendix)/i.test(head)) return 'appendix'
  return 'misc'
}

/**
 * 严格章节键：**只认显式章标记**，不认裸数字与 `N.M`。
 *
 * 兜底层（路径 / 资源标题 / 资源目录）一律走这个版本：文件名里的 `2025`、
 * `第1部分`、`1、概念` 都不是章号，用 `extractChapterKey()` 会误吸。
 *
 * @param {string} text
 * @returns {string} `chNN` | `ch00` | `appendix` | `misc`
 */
export function extractChapterKeyStrict(text) {
  const head = String(text ?? '').split('·')[0].trim()
  if (!head) return 'misc'
  let m
  if ((m = head.match(/第\s*([零一二两三四五六七八九十\d]+)\s*章/))) {
    const n = cnToInt(m[1])
    if (Number.isFinite(n) && n >= 0) return `ch${pad2(n)}`
  }
  if ((m = head.match(/(?:chapter|ch\.?)\s*(\d+)/i))) return `ch${pad2(Number(m[1]))}`
  if (/^(绪论|前言|导论|引言|总论|概论|introduction|preface)/i.test(head)) return 'ch00'
  if (/^(附录|appendix)/i.test(head)) return 'appendix'
  return 'misc'
}

/** `a/b/c.md` → `['c', 'b']`：文件名去扩展名 + 直接父目录，由内向外。 */
function pathHints(path, depth = 2) {
  const parts = String(path ?? '')
    .split('/')
    .map((seg) => seg.trim())
    .filter(Boolean)
  if (parts.length === 0) return []
  const out = []
  const file = parts[parts.length - 1].replace(/\.[a-z0-9]{1,6}$/i, '')
  if (file) out.push(file)
  for (let i = parts.length - 2; i >= 0 && out.length < depth; i -= 1) out.push(parts[i])
  return out.slice(0, depth)
}

/** `chapter_hint` 归一：只接受 `chNN` / `appendix`；`multi`/空/非法一律视为未指定。 */
export function normaliseChapterHint(raw) {
  const s = String(raw ?? '').trim().toLowerCase()
  if (!s) return ''
  if (s === 'appendix') return 'appendix'
  const m = s.match(/^(?:ch)?(\d{1,2})$/)
  if (m) {
    const n = Number(m[1])
    if (Number.isFinite(n) && n >= 0 && n <= 99) return `ch${String(n).padStart(2, '0')}`
  }
  const strict = extractChapterKeyStrict(s)
  return strict === 'misc' ? '' : strict
}

/**
 * 六级兜底定章：单元标题 → 单元路径（文件名 + 直接父目录，由内向外）→
 * 资料显式 `chapter_hint` → 资源标题 → 资源目录（末两级，由内向外）→ `misc`。
 *
 * 单元层优先、资源层兜底：整本教材一个 resource 挂十几章，强制资源级会把全书
 * 压成同一章；而单章课件的单元标题不带章，兜底后自然共享同一章号。
 *
 * @param {{ title?: string, file_rel_path?: string }} unit
 * @param {{ title?: string, vaultRelDir?: string, vault_rel_dir?: string,
 *           chapterHint?: string, chapter_hint?: string }} [anchor]
 * @returns {{ chapterKey: string, chapterSource: 'unit_title'|'unit_path'|'resource_hint'|'resource_title'|'resource_dir'|'fallback' }}
 */
export function resolveChapterKey(unit, anchor = {}) {
  const byTitle = extractChapterKey(unit?.title)
  if (byTitle !== 'misc') return { chapterKey: byTitle, chapterSource: 'unit_title' }

  for (const hint of pathHints(unit?.file_rel_path, 2)) {
    const key = extractChapterKeyStrict(hint)
    if (key !== 'misc') return { chapterKey: key, chapterSource: 'unit_path' }
  }

  // 用户/自动给资料指定的章（`resources.chapter_hint`）。
  // 只认完全归一后的键，且 `multi`（跨章综合资料）不参与——多章样卷必须逐题归章。
  const hintKey = normaliseChapterHint(anchor?.chapterHint ?? anchor?.chapter_hint)
  if (hintKey) return { chapterKey: hintKey, chapterSource: 'resource_hint' }

  const byResource = extractChapterKeyStrict(anchor?.title)
  if (byResource !== 'misc') return { chapterKey: byResource, chapterSource: 'resource_title' }

  const resourceDir = anchor?.vaultRelDir ?? anchor?.vault_rel_dir ?? ''
  for (const hint of pathHints(`${resourceDir}/x`, 2)) {
    const key = extractChapterKeyStrict(hint)
    if (key !== 'misc') return { chapterKey: key, chapterSource: 'resource_dir' }
  }

  return { chapterKey: 'misc', chapterSource: 'fallback' }
}

/** 单元是否「有实质内容」：页边料与空壳不算。 */
function isSubstantialUnit(unit, charCount, headingCount) {
  if (MARGIN_TITLE_RE.test(String(unit.title ?? ''))) return false
  if (extractChapterKey(unit.title) === 'appendix') return false
  return charCount >= 120 || headingCount >= 2
}

/* ───────────────────────────── 1. 资料先验 ───────────────────────────── */

const ROLE_BASE_SCORE = { exam_sample: 100, slides: 60, notes: 45, textbook: 30 }

/**
 * 扫描学科下 `status IN ('canonical','supplement')` 的资料，给出先验权重。
 *
 * 打分（§3.1-1）：
 *   - `doc_role = exam_sample` → 100（真题基准）
 *   - 标题/路径命中 `OUTLINE_TITLE_RE` → 在角色基分上 +40（显式考纲源）
 *   - 其余按角色：slides 60 / notes 45 / textbook 30
 *
 * `charCount` 只在传了 `dataDir` 时统计（否则为 `null`）：它要读正文，
 * 而纯排序用不上它，不该让一次排序把全学科 Markdown 读一遍。
 *
 * @param {import('node:sqlite').DatabaseSync} studyDb
 * @param {string} subjectId
 * @param {{ dataDir?: string }} [opts]
 * @returns {Array<{ id: string, title: string, docRole: string, status: string,
 *   priorityScore: number, isExplicitOutline: boolean, charCount: number|null,
 *   unitCount: number, vaultRelDir: string }>}
 */
export function discoverAnchorResources(studyDb, subjectId, opts = {}) {
  const dataDir = opts.dataDir ?? null
  const rows = studyDb
    .prepare(
      `SELECT r.id, r.subject_id, r.title, r.doc_role, r.status, r.vault_rel_dir,
              r.chapter_hint, r.chapter_hint_source,
              COUNT(u.id) AS unit_count
         FROM resources r
         LEFT JOIN resource_units u ON u.resource_id = r.id
        WHERE r.subject_id = ? AND r.status IN ('canonical','supplement')
        GROUP BY r.id
        ORDER BY r.doc_role, r.title`,
    )
    .all(String(subjectId))

  const out = []
  for (const row of rows) {
    const docRole = String(row.doc_role ?? '')
    const title = String(row.title ?? '')
    const vaultRelDir = String(row.vault_rel_dir ?? '')
    const isExplicitOutline =
      OUTLINE_TITLE_RE.test(title) || OUTLINE_TITLE_RE.test(vaultRelDir)
    const base = ROLE_BASE_SCORE[docRole] ?? 20
    const priorityScore = (docRole === 'exam_sample' ? base : base + (isExplicitOutline ? 40 : 0))

    let charCount = null
    if (dataDir) {
      charCount = 0
      const units = studyDb
        .prepare(
          // `resource_units` 没有 subject_id 列：学科归属只挂在 resources 上，
          // `readUnitBody` 要的 subjectId 得从外层行带进来（真实库已踩过）。
          `SELECT id, file_rel_path, title FROM resource_units
            WHERE resource_id = ? ORDER BY seq`,
        )
        .all(String(row.id))
      for (const unit of units) {
        try {
          charCount += readUnitBody(dataDir, { ...unit, subject_id: row.subject_id }).length
        } catch {
          /* 历史单元缺文件：按 0 字记，不中断整科扫描 */
        }
      }
    }

    out.push({
      id: String(row.id),
      title,
      docRole,
      status: String(row.status ?? ''),
      priorityScore,
      isExplicitOutline,
      charCount,
      unitCount: Number(row.unit_count ?? 0),
      vaultRelDir,
      chapterHint: String(row.chapter_hint ?? ''),
      chapterHintSource: String(row.chapter_hint_source ?? ''),
    })
  }

  out.sort((a, b) => (b.priorityScore - a.priorityScore) || a.title.localeCompare(b.title, 'zh'))
  return out
}

/* ───────────────────────────── 单元清单 ───────────────────────────── */

/**
 * 取可扫描的单元（带资源元信息，`readUnitBody` 需要的两列也在里面）。
 *
 * @param {import('node:sqlite').DatabaseSync} studyDb
 * @param {string} subjectId
 * @param {{ resourceIds?: string[]|null, includeExamSample?: boolean }} [opts]
 */
function listUnits(studyDb, subjectId, opts = {}) {
  const includeExamSample = opts.includeExamSample === true
  const resourceIds = Array.isArray(opts.resourceIds) ? opts.resourceIds.map(String) : null
  if (resourceIds && resourceIds.length === 0) return []

  const clauses = [`r.subject_id = ?`, `r.status IN ('canonical','supplement')`]
  const params = [String(subjectId)]
  if (!includeExamSample) clauses.push(`r.doc_role <> 'exam_sample'`)
  if (resourceIds) {
    clauses.push(`u.resource_id IN (${resourceIds.map(() => '?').join(',')})`)
    params.push(...resourceIds)
  }

  return studyDb
    .prepare(
      `SELECT u.id, u.resource_id, u.seq, u.unit_type, u.title, u.file_rel_path,
              r.subject_id, r.doc_role, r.status, r.title AS resource_title, r.vault_rel_dir
         FROM resource_units u
         JOIN resources r ON r.id = u.resource_id
        WHERE ${clauses.join(' AND ')}
        ORDER BY u.resource_id, u.seq, u.id`,
    )
    .all(...params)
}

/* ───────────────────────────── 2. 真题反向映射 ───────────────────────────── */

/** 题干 → 检索 query：剥分值、剥虚词、压空白、截断 60 字。 */
function questionToQuery(text) {
  return String(text ?? '')
    .replace(/[（(]\s*\d+\s*分\s*[)）]/g, ' ')
    .replace(QUESTION_STOPWORDS, ' ')
    .replace(/[，。；：、？！（）()【】[\]"'"'《》,.;:?!]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 60)
}

/**
 * 把一份样卷的 Markdown 切成题目块。
 *
 * 题型靠 `^#{1,3}\s*` 标题追踪（`## 选择题` → 后续题都算选择题），
 * 题号靠 `^\s*(?:\d+[.、)）]|[一二三四五六七八九十]+、)` 切分，
 * 分值取题干里的 `(\d+)\s*分`。
 *
 * @param {string} body
 * @returns {Array<{ type: string, score: number, text: string }>}
 */
export function splitExamQuestions(body) {
  const out = []
  let currentType = '综合题'
  let cur = null

  const push = () => {
    if (!cur) return
    const text = cur.text.replace(/\s+/g, ' ').trim()
    if (text) {
      const score = Number(/(\d+)\s*分/.exec(text)?.[1] ?? 0)
      out.push({ type: cur.type, score, text })
    }
    cur = null
  }

  for (const raw of String(body ?? '').split('\n')) {
    const trimmed = raw.trim()
    const heading = /^#{1,3}\s*(.+)$/.exec(trimmed)
    if (heading) {
      push()
      const title = heading[1].trim()
      if (QUESTION_TYPE_RE.test(title) && title.length <= 20) currentType = title
      continue
    }
    if (QUESTION_START_RE.test(raw)) {
      push()
      cur = { type: currentType, text: raw.replace(QUESTION_START_RE, '') }
      continue
    }
    if (cur) cur.text += '\n' + trimmed
  }
  push()
  return out
}

/** 题目 → 标题兜底匹配用的中文片段（≥2 字）。 */
function cjkRuns(text) {
  return [...new Set(String(text ?? '').match(CJK_RUN_RE) ?? [])]
}

/**
 * 真题/样卷反向映射（§3.1-2）。
 *
 * 主路径：每道题 `searchDocs(..., { limit: 5 })`，只统计命中 `targetResourceIds`
 * 范围内、且本身不是 `exam_sample` 的单元。
 * 降级路径（空索引 / 查询抛错 / 无 query 词）：题面中文片段与单元标题的
 * 字符覆盖度匹配，命中数 ≥ 1 才计一次，且在 `meta.engine` 里写明 `title_fallback`，
 * 绝不假装「检索过」。
 *
 * 返回值是 `Map<unitId, { examHits, examScoreSum, examTypes: Set<string>, examSamples: string[] }>`，
 * 另附只读元信息 `map.meta = { engine, degraded, reason, questions, samples, skippedSamples }`。
 *
 * @param {import('node:sqlite').DatabaseSync} studyDb
 * @param {import('node:sqlite').DatabaseSync|null} searchDb
 * @param {{ subjectId: string, dataDir: string, sampleResourceIds?: string[]|null,
 *   targetResourceIds?: string[]|null, perQuestionLimit?: number }} opts
 */
export function mapExamSamplesToUnits(studyDb, searchDb, opts) {
  const subjectId = String(opts?.subjectId ?? '')
  const dataDir = opts?.dataDir ? String(opts.dataDir) : ''
  if (!dataDir) throw new TypeError('mapExamSamplesToUnits 需要 dataDir 才能读取样卷正文')

  const targetResourceIds = Array.isArray(opts?.targetResourceIds)
    ? opts.targetResourceIds.map(String)
    : null
  const sampleResourceIds = Array.isArray(opts?.sampleResourceIds)
    ? opts.sampleResourceIds.map(String)
    : null
  const limit = Math.min(20, Math.max(1, Number(opts?.perQuestionLimit ?? 5) || 5))

  const samples = listUnits(studyDb, subjectId, {
    includeExamSample: true,
    resourceIds: sampleResourceIds,
  }).filter((u) => u.doc_role === 'exam_sample' || u.unit_type === 'exam_paper')

  const targets = listUnits(studyDb, subjectId, { resourceIds: targetResourceIds }).filter(
    (u) => u.doc_role !== 'exam_sample' && u.unit_type !== 'exam_paper',
  )
  const targetIds = new Set(targets.map((u) => String(u.id)))
  const targetTitles = targets.map((u) => ({ id: String(u.id), title: String(u.title ?? '') }))

  const byUnit = new Map()
  const touched = (unitId) => {
    const key = String(unitId)
    let rec = byUnit.get(key)
    if (!rec) {
      rec = { examHits: 0, examScoreSum: 0, examTypes: new Set(), examSamples: [] }
      byUnit.set(key, rec)
    }
    return rec
  }

  const meta = {
    engine: 'bm25',
    degraded: false,
    reason: '',
    questions: 0,
    samples: samples.length,
    skippedSamples: 0,
  }

  let searchAvailable = false
  if (searchDb) {
    try {
      const probe = searchDocs(searchDb, { query: '考', subjectId, limit: 1 })
      searchAvailable = probe?.empty !== true
      if (!searchAvailable) {
        meta.degraded = true
        meta.engine = 'title_fallback'
        meta.reason = 'search_index.db 为空：先 rebuildSearchIndex 才有真题反向命中'
      }
    } catch (error) {
      searchAvailable = false
      meta.degraded = true
      meta.engine = 'title_fallback'
      meta.reason = `检索不可用（${error?.message ?? error}）：退回标题匹配`
    }
  } else {
    meta.degraded = true
    meta.engine = 'title_fallback'
    meta.reason = '未提供 search_index.db：退回标题匹配'
  }

  for (const sample of samples) {
    let body = ''
    try {
      body = readUnitBody(dataDir, sample)
    } catch {
      meta.skippedSamples += 1
      continue
    }
    const questions = splitExamQuestions(body)
    meta.questions += questions.length

    for (const question of questions) {
      const query = questionToQuery(question.text)
      const hits = []

      if (searchAvailable && query) {
        // 样卷本身也在索引里，而且题干就是它自己的原文：`mode='all'` 时它会把
        // 所有词元全命中、独自占满整个精确层，真正讲这个知识点的教材单元反而被挤掉。
        // 所以先按整句查一次，取不到目标单元就退到「逐词累加」，等价于手工做
        // `mode='any'`，但不受样卷整句命中的干扰。
        const collect = (text) => {
          const out = []
          let res = null
          try {
            // 放大取数：样卷常占前几位，多取一些再过滤。
            res = searchDocs(searchDb, {
              query: text,
              subjectId,
              limit: Math.min(50, Math.max(limit * 4, 20)),
            })
          } catch {
            res = null
          }
          for (const hit of res?.hits ?? []) {
            const unitId = String(hit.unitId ?? hit.id ?? '')
            if (!unitId || !targetIds.has(unitId)) continue
            if (hit.docRole === 'exam_sample') continue
            out.push({ unitId, score: Number(hit.score) || 0 })
          }
          return out
        }

        hits.push(...collect(query).slice(0, limit))

        if (hits.length === 0) {
          const agg = new Map()
          const words = query.split(' ').filter((word) => word.length >= 2).slice(0, 8)
          for (const word of words) {
            for (const hit of collect(word)) {
              agg.set(hit.unitId, (agg.get(hit.unitId) ?? 0) + hit.score)
            }
          }
          const ranked = [...agg.entries()].sort((a, b) => b[1] - a[1]).slice(0, limit)
          for (const [unitId, score] of ranked) hits.push({ unitId, score })
        }
      }

      if (hits.length === 0) {
        // 标题兜底：题面里出现了单元标题的中文片段就记一次（按覆盖字符数排队）。
        const scored = []
        for (const target of targetTitles) {
          let cover = 0
          for (const run of cjkRuns(target.title)) if (question.text.includes(run)) cover += run.length
          if (cover >= 4) scored.push({ unitId: target.id, score: cover })
        }
        scored.sort((a, b) => b.score - a.score)
        if (scored.length) hits.push(scored[0])
      }

      const seen = new Set()
      for (const hit of hits.slice(0, 3)) {
        if (seen.has(hit.unitId)) continue
        seen.add(hit.unitId)
        const rec = touched(hit.unitId)
        rec.examHits += 1
        rec.examScoreSum += Number(question.score) || 0
        rec.examTypes.add(question.type)
        if (rec.examSamples.length < 2) {
          const sampleText = `(${question.score || 0}分) ${question.text}`.slice(0, 100)
          if (!rec.examSamples.includes(sampleText)) rec.examSamples.push(sampleText)
        }
      }
    }
  }

  Object.defineProperty(byUnit, 'meta', { value: meta, enumerable: false })
  return byUnit
}

/* ───────────────────────────── 3. 正文信号密度扫描 ───────────────────────────── */

/** 抽取标题行（`#`…`####`），最多 8 条。 */
function extractHeadings(body) {
  const out = []
  for (const raw of String(body ?? '').split('\n')) {
    const m = /^(#{1,4})\s+(.+)$/.exec(raw.trim())
    if (!m) continue
    const text = `${m[1]} ${m[2].trim()}`
    if (!out.includes(text)) out.push(text)
    if (out.length >= HEADINGS_MAX) break
  }
  return out
}

/**
 * 强考纲提示句：命中的句子带上前后各一句作为窗口，按「命中词数 + 加粗加成」排序取 Top 3。
 */
function extractCues(body) {
  const sentences = splitSentences(body)
  const scored = []
  for (let i = 0; i < sentences.length; i += 1) {
    const s = sentences[i]
    const matches = s.match(new RegExp(POSITIVE_CUE_RE.source, 'g'))
    if (!matches) continue
    const bold = /\*\*[^*]+\*\*/.test(s) ? 2 : 0
    const window = [sentences[i - 1], s, sentences[i + 1]].filter(Boolean).join(' ')
    scored.push({
      score: matches.length + bold,
      text: window.trim().slice(0, CUE_MAX_CHARS),
    })
  }
  const out = []
  for (const item of topScored(scored)) {
    if (out.length >= CUES_MAX) break
    if (out.some((existing) => existing.slice(0, 40) === item.text.slice(0, 40))) continue
    out.push(item.text)
  }
  return out
}

/** 弱化/排除提示句：最多 2 条，每条 ≤ 80 字。 */
function extractSkipCues(body) {
  const out = []
  for (const sentence of splitSentences(body)) {
    if (!NEGATIVE_CUE_RE.test(sentence)) continue
    const text = sentence.slice(0, SKIP_CUE_MAX_CHARS)
    if (out.includes(text)) continue
    out.push(text)
    if (out.length >= SKIP_CUES_MAX) break
  }
  return out
}

/** 单单元的卡片量 / 遗忘次数 / 错题数（缺表或缺列一律按 0 记）。 */
function aggregatePersonalSignals(studyDb, subjectId) {
  const cards = new Map()
  const mistakes = new Map()
  try {
    const rows = studyDb
      .prepare(
        `SELECT unit_id, COUNT(*) AS n, COALESCE(SUM(lapses), 0) AS lapses
           FROM cards WHERE subject_id = ? AND unit_id <> '' GROUP BY unit_id`,
      )
      .all(String(subjectId))
    for (const row of rows) {
      cards.set(String(row.unit_id), { n: Number(row.n ?? 0), lapses: Number(row.lapses ?? 0) })
    }
  } catch {
    /* cards 表/列缺失：个人信号降级为 0，不影响教材信号 */
  }
  try {
    const rows = studyDb
      .prepare(
        `SELECT unit_id, COUNT(*) AS n FROM mistakes
          WHERE subject_id = ? AND unit_id IS NOT NULL AND unit_id <> '' GROUP BY unit_id`,
      )
      .all(String(subjectId))
    for (const row of rows) mistakes.set(String(row.unit_id), Number(row.n ?? 0))
  } catch {
    /* mistakes 表缺失同理 */
  }
  return { cards, mistakes }
}

/**
 * 启发式权重（§3.1-5 + S1.2 决策树）：
 *
 *   1. 有 skipCue 且 `examHits >= 1` → **2 档**（真题硬证据优先，防漏考），`conflict: skip_vs_exam`
 *   2. 单元级硬排除（标题「不考/选学」或「本章不考」这类范围句）且无真题 → **0 档**
 *   3. `examHits >= 2`，或 `examHits >= 1` 且有强正向 cue → **3 档**
 *   4. 有正向 cue 但同时有局部 skipCue → **2 档**，`conflict: cue_vs_partial_skip`
 *   5. 只有 skipCue（无正向 cue、无真题）→ **0 档**
 *   6. `examHits === 1` / 有正向 cue / 显式考纲 / 课件核心章节 → **2 档**
 *   7. 其余（只出现在教材、无任何考纲线索）→ **1 档**
 *
 * @param {{ title?: string, cues?: string[], skipCues?: string[], examHits?: number,
 *   isExplicitOutline?: boolean, inSlidesCore?: boolean }} b
 * @returns {{ weight: number, conflict: string|null }}
 */
export function computeSuggestedWeight(b) {
  const cues = b.cues ?? []
  const skipCues = b.skipCues ?? []
  const examHits = Number(b.examHits ?? 0) || 0
  const hasSkip = skipCues.length > 0
  const isUnitLevelSkip =
    UNIT_SKIP_TITLE_RE.test(String(b.title ?? '')) || skipCues.some((s) => UNIT_SKIP_SENT_RE.test(s))

  if (hasSkip && examHits >= 1) return { weight: 2, conflict: 'skip_vs_exam' }
  if (isUnitLevelSkip && examHits === 0) {
    return { weight: 0, conflict: cues.length > 0 ? 'unit_skip_override_cue' : null }
  }
  if (examHits >= 2 || (examHits >= 1 && cues.length > 0)) return { weight: 3, conflict: null }
  if (hasSkip && cues.length > 0) return { weight: 2, conflict: 'cue_vs_partial_skip' }
  if (hasSkip) return { weight: 0, conflict: null }
  if (examHits === 1 || cues.length > 0 || b.isExplicitOutline || b.inSlidesCore) {
    return { weight: 2, conflict: null }
  }
  return { weight: 1, conflict: null }
}

/**
 * 信号置信度（0.10–0.98，两位小数）。证据越硬越高，正负冲突扣分。
 *
 * @param {object} b
 * @returns {number}
 */
export function computeSignalConfidence(b) {
  let c = 0.35
  const cues = b.cues ?? []
  const skipCues = b.skipCues ?? []
  const examHits = Number(b.examHits ?? 0) || 0
  if (Number(b.charCount ?? 0) >= 200) c += 0.1
  if (cues.length > 0) c += Math.min(0.2, cues.length * 0.08)
  if (skipCues.length > 0) c += 0.15
  if (examHits >= 1) c += Math.min(0.25, 0.15 + (examHits - 1) * 0.05)
  if (b.inSlidesCore) c += 0.1
  if (b.isExplicitOutline) c += 0.1
  if (skipCues.length > 0 && (examHits > 0 || cues.length > 0)) c -= 0.25
  return Number(Math.max(0.1, Math.min(0.98, c)).toFixed(2))
}

const BUDGET_STEPS = [
  (b) => { b.examSamples = b.examSamples.slice(0, 1).map((s) => s.slice(0, 60)) },
  (b) => { b.examSamples = [] },
  (b) => { b.headings = b.headings.slice(0, 3).map((s) => s.slice(0, 24)) },
  (b) => { b.headings = [] },
  (b) => { b.examTypes = b.examTypes.slice(0, 2) },
  (b) => { b.examTypes = [] },
  (b) => { b.skipCues = b.skipCues.slice(0, 1).map((s) => s.slice(0, 40)) },
  (b) => { b.cues = b.cues.slice(0, 2).map((s) => s.slice(0, 90)) },
  (b) => { b.cues = b.cues.slice(0, 1).map((s) => s.slice(0, 70)) },
  (b) => { b.cues = []; b.skipCues = []; b.title = b.title.slice(0, 20) },
]

/**
 * 把证据包压进 `maxLen` 字符（默认 450）。
 *
 * 裁剪顺序＝从最次要到最核心：整题摘要 → 小节标题 → 题型 → skipCues → cues → 标题，
 * 权重/置信度/真题命中数这些「结论字段」永不裁掉。
 *
 * @param {object} raw
 * @param {number} [maxLen]
 * @returns {object}
 */
export function fitEvidenceBundleBudget(raw, maxLen = EVIDENCE_BUDGET) {
  const b = {
    unitId: raw.unitId,
    resourceId: raw.resourceId,
    docRole: raw.docRole,
    unitType: raw.unitType,
    chapterKey: raw.chapterKey,
    chapterSource: raw.chapterSource,
    title: String(raw.title ?? '').slice(0, 40),
    charCount: raw.charCount,
    headings: (raw.headings ?? []).slice(0, HEADINGS_MAX).map((s) => String(s).slice(0, 40)),
    cues: (raw.cues ?? []).slice(0, CUES_MAX).map((s) => String(s).slice(0, CUE_MAX_CHARS)),
    skipCues: (raw.skipCues ?? []).slice(0, SKIP_CUES_MAX).map((s) => String(s).slice(0, SKIP_CUE_MAX_CHARS)),
    examHits: raw.examHits ?? 0,
    examTypes: (raw.examTypes ?? []).slice(0, 4),
    examSamples: (raw.examSamples ?? []).slice(0, 2).map((s) => String(s).slice(0, 100)),
    mistakeCount: raw.mistakeCount ?? 0,
    cardCount: raw.cardCount ?? 0,
    suggestedWeight: raw.suggestedWeight,
    confidence: raw.confidence,
  }

  for (const shrink of BUDGET_STEPS) {
    if (JSON.stringify(b).length <= maxLen) return b
    shrink(b)
  }
  return b
}

/* ────────────────── 2-b. 资料章归属：显式写入与自动建议 ────────────────── */

/** `chapter_hint` 取值域校验：`''` | `chNN` | `appendix` | `multi`。 */
export function validateChapterHint(raw) {
  const s = String(raw ?? '').trim()
  if (s === '' || s === 'multi' || s === 'appendix') return s
  const norm = normaliseChapterHint(s)
  if (!norm || norm === 'appendix') return s === 'appendix' ? 'appendix' : ''
  return norm
}

/**
 * 写一份资料的章归属（人工真源）。
 *
 * `chapterHintSource='manual'` 是铁律：自动匹配永不覆盖 manual，
 * 所以这里总写 manual，且 `suggestResourceChapterHints` 只改非 manual 的行。
 *
 * @param {import('node:sqlite').DatabaseSync} studyDb
 * @param {{ resourceId: string, chapterHint: string }} input
 */
export function setResourceChapterHint(studyDb, input = {}) {
  const resourceId = String(input.resourceId ?? '')
  if (!resourceId) return { ok: false, code: 'BAD_INPUT', reason: '缺少 resourceId' }
  const hint = validateChapterHint(input.chapterHint)
  const row = studyDb.prepare('SELECT id, title, subject_id FROM resources WHERE id = ?').get(resourceId)
  if (!row) return { ok: false, code: 'NOT_FOUND', reason: '资料不存在' }
  studyDb
    .prepare('UPDATE resources SET chapter_hint = ?, chapter_hint_source = ? WHERE id = ?')
    .run(hint, hint ? 'manual' : '', resourceId)
  return { ok: true, resourceId, title: String(row.title ?? ''), chapterHint: hint, chapterHintSource: hint ? 'manual' : '' }
}

/** 去掉课件/讲义之类的角色噪声词，只留下能代表内容的名词。 */
const DECK_NOISE_RE = /(课件|讲义|ppt|pptx|幻灯片|幻灯片版|复习|整理|资料|笔记|合集|扫描版|第[零一二三四五六七八九十\d]+部分|全[零一二三四五六七八九十\d]+章)/gi
const normalizeDeckTitle = (raw) =>
  String(raw ?? '')
    .replace(DECK_NOISE_RE, ' ')
    .replace(/[\s_\-—–·:：,，。()（）\[\]【】]/g, '')
    .toLowerCase()

/**
 * 自动建议/回填资料章归属（离线可用的本地匹配，`useLlm` 仅作预留）。
 *
 * 规则：以同科已带显式章名的单元标题建「标准章名」表，把资料标题剥掉
 * 角色噪声词后与标准章名做双向包含匹配；**唯一命中**才写 `auto`，
 * 多义或零命中一律跳过（宁可留空，也不猜）。manual 行永不被覆盖。
 *
 * @param {import('node:sqlite').DatabaseSync} studyDb
 * @param {{ subjectId: string, useLlm?: boolean, dryRun?: boolean }} opts
 */
export function suggestResourceChapterHints(studyDb, opts = {}) {
  const subjectId = String(opts.subjectId ?? '')
  if (!subjectId) return { ok: false, code: 'BAD_INPUT', reason: '缺少 subjectId' }
  const dryRun = opts.dryRun === true

  // ① 标准章名表：chNN → 人类可读标题（优先教材，其次笔记/课件）。
  const labelRows = studyDb
    .prepare(
      `SELECT u.title AS title, r.doc_role AS doc_role
         FROM resource_units u JOIN resources r ON r.id = u.resource_id
        WHERE r.subject_id = ? AND r.status IN ('canonical','supplement')
        ORDER BY CASE r.doc_role WHEN 'textbook' THEN 0 WHEN 'notes' THEN 1 ELSE 2 END`,
    )
    .all(subjectId)
  const labels = new Map()
  for (const row of labelRows) {
    const key = extractChapterKeyStrict(row.title)
    if (key === 'misc' || key === 'appendix') continue
    if (labels.has(key)) continue
    labels.set(key, String(row.title ?? ''))
  }

  // ② 候选资料：非人工指定、非样卷（样卷天然跨章）。
  const resources = studyDb
    .prepare(
      `SELECT id, title, doc_role, chapter_hint, chapter_hint_source
         FROM resources
        WHERE subject_id = ? AND status IN ('canonical','supplement')
          AND doc_role <> 'exam_sample'
        ORDER BY title`,
    )
    .all(subjectId)

  const updated = []
  const skipped = []
  for (const res of resources) {
    const current = String(res.chapter_hint ?? '')
    const source = String(res.chapter_hint_source ?? '')
    if (source === 'manual') {
      skipped.push({ resourceId: res.id, title: res.title, reason: 'manual' })
      continue
    }
    if (current) {
      skipped.push({ resourceId: res.id, title: res.title, reason: '已有指定' })
      continue
    }
    // 标题本身已带章的资源不需要 hint：它在 `resource_title` 一级就能解析，
    // 多写一行反而会把这个「随单元天然分章」的资源钉死在某一章上。
    if (extractChapterKeyStrict(res.title) !== 'misc') {
      skipped.push({ resourceId: res.id, title: res.title, reason: '标题已带章' })
      continue
    }
    const deck = normalizeDeckTitle(res.title)
    if (deck.length < 2) {
      skipped.push({ resourceId: res.id, title: res.title, reason: '标题太短' })
      continue
    }
    const hits = []
    for (const [key, label] of labels) {
      const canon = normalizeDeckTitle(label)
      if (canon.length < 2) continue
      if (deck.includes(canon) || canon.includes(deck)) hits.push({ key, label })
    }
    if (hits.length !== 1) {
      skipped.push({
        resourceId: res.id,
        title: res.title,
        reason: hits.length === 0 ? '无匹配' : `多义（${hits.map((h) => h.key).join('/')}）`,
      })
      continue
    }
    const hit = hits[0]
    if (!dryRun) {
      studyDb
        .prepare('UPDATE resources SET chapter_hint = ?, chapter_hint_source = ? WHERE id = ?')
        .run(hit.key, 'auto', res.id)
    }
    updated.push({ resourceId: res.id, title: res.title, chapterHint: hit.key, matched: hit.label })
  }

  return {
    ok: true,
    dryRun,
    scanned: resources.length,
    updated,
    skipped,
    llmUsed: false,
    note: opts.useLlm === true
      ? '本地匹配优先；LLM 语义补齐尚未接入（离线一致性更好，等有真实缺口再开）'
      : undefined,
  }
}

/**
 * 逐单元信号扫描（§3.1-3/4）。
 *
 * 只扫 `status IN ('canonical','supplement')` 且非 `exam_sample` 的单元：
 * 样卷是「尺子」，不该在自学树/考纲列表里冒充知识点。
 *
 * @param {import('node:sqlite').DatabaseSync} studyDb
 * @param {import('node:sqlite').DatabaseSync|null} searchDb
 * @param {{ subjectId: string, dataDir: string, resourceIds?: string[]|null }} opts
 * @returns {{ bundles: object[], meta: object }}
 */
export function mineUnitSignals(studyDb, searchDb, opts) {
  const started = Date.now()
  const subjectId = String(opts?.subjectId ?? '')
  const dataDir = opts?.dataDir ? String(opts.dataDir) : ''
  if (!dataDir) throw new TypeError('mineUnitSignals 需要 dataDir 才能读取金库正文')

  const resourceIds = Array.isArray(opts?.resourceIds) ? opts.resourceIds.map(String) : null
  const units = listUnits(studyDb, subjectId, { resourceIds })
  const anchors = discoverAnchorResources(studyDb, subjectId)
  const anchorById = new Map(anchors.map((a) => [a.id, a]))
  const examMap = mapExamSamplesToUnits(studyDb, searchDb, {
    subjectId,
    dataDir,
    targetResourceIds: resourceIds,
  })
  const examMeta = examMap.meta ?? {}
  const { cards, mistakes } = aggregatePersonalSignals(studyDb, subjectId)

  // 显式考纲源命中的章节：这些章节下的单元额外算「有考纲骨架」。
  const outlineChapters = new Set()
  for (const unit of units) {
    const anchor = anchorById.get(String(unit.resource_id))
    if (!anchor?.isExplicitOutline) continue
    let body = ''
    try {
      body = readUnitBody(dataDir, unit)
    } catch {
      continue
    }
    const { chapterKey: key } = resolveChapterKey(unit, anchor)
    if (key !== 'misc' && isSubstantialUnit(unit, body.length, extractHeadings(body).length)) {
      outlineChapters.add(key)
    }
  }

  const slidesCoreChapters = new Set()
  for (const unit of units) {
    if (unit.doc_role !== 'slides') continue
    let body = ''
    try {
      body = readUnitBody(dataDir, unit)
    } catch {
      continue
    }
    const { chapterKey: key } = resolveChapterKey(unit, anchorById.get(String(unit.resource_id)))
    if (key === 'misc' || key === 'appendix') continue
    if (isSubstantialUnit(unit, body.length, extractHeadings(body).length)) slidesCoreChapters.add(key)
  }

  const bundles = []
  let skipped = 0
  for (const unit of units) {
    const anchor = anchorById.get(String(unit.resource_id))
    if (!anchor) {
      skipped += 1
      continue
    }
    let body = ''
    try {
      body = readUnitBody(dataDir, unit)
    } catch {
      skipped += 1
      continue
    }
    const headings = extractHeadings(body)
    const { chapterKey, chapterSource } = resolveChapterKey(unit, anchor)
    const inSlidesCore =
      isSubstantialUnit(unit, body.length, headings.length) &&
      (unit.doc_role === 'slides' || slidesCoreChapters.has(chapterKey))
    const exam = examMap.get(String(unit.id))
    const personal = cards.get(String(unit.id)) ?? { n: 0, lapses: 0 }

    const base = {
      unitId: String(unit.id),
      resourceId: String(unit.resource_id),
      docRole: String(unit.doc_role ?? ''),
      unitType: String(unit.unit_type ?? ''),
      chapterKey,
      chapterSource,
      title: String(unit.title ?? ''),
      charCount: body.length,
      headings,
      cues: extractCues(body),
      skipCues: extractSkipCues(body),
      examHits: exam?.examHits ?? 0,
      examTypes: [...(exam?.examTypes ?? [])],
      examSamples: [...(exam?.examSamples ?? [])],
      mistakeCount: mistakes.get(String(unit.id)) ?? 0,
      cardCount: personal.n,
      isExplicitOutline: Boolean(anchor.isExplicitOutline || outlineChapters.has(chapterKey)),
      inSlidesCore,
    }

    const { weight, conflict } = computeSuggestedWeight(base)
    const confidence = computeSignalConfidence(base)
    bundles.push(
      fitEvidenceBundleBudget({ ...base, conflict, suggestedWeight: weight, confidence }),
    )
  }

  // `examHits` / `resourceIds` 是给 `extractTopicWeights` 做跨章校准时用的：
  // Map 键是 unitId、值是命中次数（不是 mapExamSamplesToUnits 返回的记录对象）。
  const examHits = new Map()
  for (const [unitId, rec] of examMap) examHits.set(String(unitId), Number(rec?.examHits ?? 0) || 0)

  return {
    bundles,
    examHits,
    resourceIds: anchors.map((a) => String(a.id)),
    meta: {
      subjectId,
      units: units.length,
      scanned: bundles.length,
      skipped,
      anchors: anchors.map((a) => ({
        id: a.id,
        title: a.title,
        docRole: a.docRole,
        priorityScore: a.priorityScore,
        isExplicitOutline: a.isExplicitOutline,
      })),
      exam: { ...examMeta },
      elapsedMs: Date.now() - started,
      version: MINER_VERSION,
    },
  }
}

/* ───────────────────────────── 4. 权重草稿 ───────────────────────────── */

/** 把已有的权重行归一成 `Map<unitId, row>`（手动/锁定行要能被识别出来）。 */
function toWeightMap(existingWeights) {
  const map = new Map()
  if (!existingWeights) return map
  const rows = existingWeights instanceof Map ? [...existingWeights.values()] : existingWeights
  for (const row of rows) {
    if (!row) continue
    const id = String(row.unitId ?? row.unit_id ?? '')
    if (!id) continue
    map.set(id, row)
  }
  return map
}

/** 一句话理由，进 `evidence_json.reason`，上限 200 字。 */
function buildReason(bundle, conflict) {
  const bits = []
  if (bundle.examHits > 0) {
    const types = (bundle.examTypes ?? []).slice(0, 2).join('/')
    bits.push(`真题命中 ${bundle.examHits} 次${types ? `（${types}）` : ''}`)
  }
  if ((bundle.cues ?? []).length) bits.push(`线索句：${bundle.cues[0].slice(0, 40)}`)
  if ((bundle.skipCues ?? []).length) bits.push(`弱化提示：${bundle.skipCues[0].slice(0, 24)}`)
  if (bundle.docRole === 'slides') bits.push('来自课件')
  else if (bundle.docRole) bits.push(`来自${bundle.docRole}`)
  if (conflict === 'skip_vs_exam') bits.push('弱化提示与真题冲突：按真题保 2 档')
  if (conflict === 'cue_vs_partial_skip') bits.push('局部弱化提示：按重点句保 2 档')
  if (conflict === 'unit_skip_override_cue') bits.push('单元级「不考」优先于重点句')
  if (bits.length === 0) bits.push('仅教材出现、无考纲线索')
  return bits.join('；').slice(0, 200)
}

/**
 * 离线启发式出权重草稿（取代「全标 2 档」的 `draftWeightsFromOutline`）。
 *
 * `existingWeights` 里 `source_type === 'manual'` 或 `locked` 的行默认原样保留
 * （`opts.allowOverrideManual === true` 才覆盖），避免离线重扫把用户手打的星覆盖掉。
 *
 * @param {object[]} bundles - `mineUnitSignals().bundles`
 * @param {Array<object>|Map<string, object>|null} existingWeights
 * @param {{ phase?: string, allowOverrideManual?: boolean }} [opts]
 * @returns {Array<{ unitId: string, topicName: string, weight: number, sourceType: string,
 *   questionTypes: string[], reason: string, confidence: number, preserved: boolean,
 *   evidence: object }>}
 */
export function draftWeightsFromSignals(bundles, existingWeights = null, opts = {}) {
  const allowOverrideManual = opts.allowOverrideManual === true
  const phase = String(opts.phase ?? '')
  const existing = toWeightMap(existingWeights)
  const rows = []

  for (const bundle of bundles ?? []) {
    const unitId = String(bundle.unitId ?? '')
    if (!unitId) continue
    const prev = existing.get(unitId)
    const isManual = String(prev?.sourceType ?? prev?.source_type ?? '') === 'manual'
    const locked = Number(prev?.locked ?? 0) === 1
    const preserve = Boolean(prev) && (locked || (isManual && !allowOverrideManual))

    const conflict = bundle.conflict ?? null
    const weight = preserve ? Number(prev?.weight ?? prev?.weight_value ?? 2) : bundle.suggestedWeight
    const confidence = preserve
      ? Number(prev?.confidence ?? bundle.confidence)
      : bundle.confidence

    const evidence = {
      reason: preserve ? '已有手动/锁定权重，本次保留' : buildReason(bundle, conflict),
      questionTypes: (bundle.examTypes ?? []).slice(0, 4),
      examHits: bundle.examHits ?? 0,
      cues: (bundle.cues ?? []).slice(0, 3),
      confidence,
      docRole: bundle.docRole ?? '',
      chapterKey: bundle.chapterKey ?? '',
      conflict,
      sourceType: preserve ? String(prev?.sourceType ?? prev?.source_type ?? 'manual') : 'multi_extracted',
    }

    rows.push({
      unitId,
      topicName: String(bundle.title ?? '').slice(0, 120),
      weight,
      sourceType: evidence.sourceType,
      questionTypes: evidence.questionTypes,
      reason: evidence.reason,
      confidence,
      preserved: preserve,
      phase,
      evidence,
    })
  }
  return rows
}
