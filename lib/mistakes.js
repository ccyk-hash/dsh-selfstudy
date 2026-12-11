/**
 * 分科错题本（M3.2）。
 *
 * 计划 §3.2 要的东西全在这里：`mistakes` 表的分科读写、四档错因、AI 断点解析的
 * `ai_note` 缓存、同章 ≥3 题的提醒，以及「一键转 `pending` 卡」。
 *
 * 三条设计约束，写之前先讲清楚，因为它们决定了实现形状：
 *
 * 1. **`subject_id` 必填。** 错题本按科切分是计划的原话，也是这个功能唯一有
 *    意义的口径——「我这一科的错题」才对复习有用；跨科混在一起，权重和章节都
 *    对不上号。缺 `subject_id` 直接抛，不做「默认取第一个学科」这种猜测。
 * 2. **`ai_note` 是缓存，不是日志。** 二次查看必须零模型请求（验收原文），
 *    所以 `ai_note` 非空就直接返回，`force` 才重算。反过来，**题干或正解一改，
 *    旧解析就作废**——留着会让「按旧题写的解析」挂在新题下面，比没有更坏。
 * 3. **转卡不改错题。** 错题是「我当时为什么错」的记录，卡是「以后怎么记」的
 *    载体，两者生命周期不同。转卡只写 `mistakes.card_id` 做溯源，不删错题，
 *    也不因为卡被删掉就把错题一起带走。
 */

import { createHash, randomBytes } from 'node:crypto'
import { transact, resolveLessonId } from './db.js'
import { resolveAiRoute, streamText } from './ai.js'

/** 四档错因，与 `db.js` 里 `mistakes.err_type` 的 CHECK 约束逐字一致。 */
export const ERR_TYPES = ['知识缺口', '记忆错误', '计算失误', '审题失误']

/** 同章错题达到这个条数就提醒「这一章该回头看了」。 */
export const CHAP_ALERT_THRESHOLD = 3

const nowSec = () => Date.now() / 1000

/**
 * 错题正文的预算。
 *
 * 题干里可能粘了整张机理截图，`![](user_images/...)` 一行就上百字符，但真正
 * 喂给模型的应该是「这道题问什么」。这里只裁给模型的那一份，库里存全文。
 */
const NOTE_SOURCE_BUDGET = 3000
const NOTE_MAX_TOKENS = 1200
const NOTE_TIMEOUT_MS = 120_000

function clip(text, budget) {
  const source = String(text ?? '').trim()
  if (source.length <= budget) return source
  return `${source.slice(0, budget)}\n……（后略）`
}

/** Uniform projection: DB snake_case → desk camelCase. */
function shapeMistake(r) {
  return {
    id: r.id,
    subjectId: r.subject_id,
    chap: r.chap ?? '.',
    resourceId: r.resource_id ?? '',
    unitId: r.unit_id ?? '',
    stem: r.stem ?? '',
    wrongAnswer: r.wrong_answer ?? '',
    correct: r.correct ?? '',
    errType: r.err_type ?? '',
    cardId: r.card_id ?? '',
    aiNote: r.ai_note ?? '',
    created: Number(r.created ?? 0),
    updated: Number(r.updated ?? 0),
  }
}

/**
 * Create one mistake.
 *
 * @param {any} db
 * @param {{ subjectId: string, stem: string, wrongAnswer?: string, correct?: string,
 *   errType?: string, chap?: string, resourceId?: string, unitId?: string }} input
 */
export function createMistake(db, input) {
  const subjectId = String(input?.subjectId ?? '').trim()
  if (subjectId === '') throw new Error('subjectId 必填：错题本必须按科记录')
  const subject = db.prepare('SELECT id, name FROM subjects WHERE id = ?').get(subjectId)
  if (!subject) throw new Error(`学科不存在：${subjectId}`)

  const stem = String(input?.stem ?? '').trim()
  if (stem === '') throw new Error('题干不能为空')

  // 错因缺省给「知识缺口」：它是四档里最常见的一档，也比「先存个空值」有用。
  const errType = String(input?.errType ?? '').trim() || ERR_TYPES[0]
  if (!ERR_TYPES.includes(errType)) {
    throw new Error(`errType 必须是 ${ERR_TYPES.join(' / ')}，收到 ${errType}`)
  }

  const chap = String(input?.chap ?? '').trim() || '.'
  const id = `mistake/${subjectId}#${createHash('sha1')
    .update(`${stem}|${errType}|${randomBytes(8).toString('hex')}`)
    .digest('hex')
    .slice(0, 12)}`
  const ts = nowSec()

  db.prepare(`
    INSERT INTO mistakes (id, subject_id, chap, resource_id, unit_id, stem,
      wrong_answer, correct, err_type, card_id, ai_note, created, updated)
    VALUES (?,?,?,?,?,?,?,?,?,'','',?,?)
  `).run(
    id, subjectId, chap,
    String(input?.resourceId ?? ''), String(input?.unitId ?? ''),
    stem, String(input?.wrongAnswer ?? ''), String(input?.correct ?? ''),
    errType, ts, ts,
  )
  return { ok: true, id, errType, chap }
}

/**
 * Edit one mistake.
 *
 * `ai_note` is dropped whenever the question itself changes: the note explains a
 * specific stem + correct answer, so keeping it after an edit would attach an
 * explanation of a different question. An untouched edit (tags only) keeps it.
 *
 * @param {any} db
 * @param {{ mistakeId: string, stem?: string, wrongAnswer?: string, correct?: string,
 *   errType?: string, chap?: string }} input
 */
export function updateMistake(db, input) {
  const mistakeId = String(input?.mistakeId ?? '')
  if (!mistakeId) throw new Error('mistakeId 必填')
  const row = db.prepare('SELECT * FROM mistakes WHERE id = ?').get(mistakeId)
  if (!row) throw new Error(`错题不存在：${mistakeId}`)

  const pick = (key, current) => (input?.[key] === undefined ? current : String(input[key]).trim())

  const stem = pick('stem', String(row.stem ?? ''))
  if (stem === '') throw new Error('题干不能清空')
  const wrongAnswer = pick('wrongAnswer', String(row.wrong_answer ?? ''))
  const correct = pick('correct', String(row.correct ?? ''))
  const chap = pick('chap', String(row.chap ?? '.')) || '.'
  const errType = pick('errType', String(row.err_type ?? '')) || ERR_TYPES[0]
  if (!ERR_TYPES.includes(errType)) {
    throw new Error(`errType 必须是 ${ERR_TYPES.join(' / ')}，收到 ${errType}`)
  }

  const questionChanged =
    stem !== String(row.stem ?? '') ||
    correct !== String(row.correct ?? '') ||
    wrongAnswer !== String(row.wrong_answer ?? '')
  const aiNote = questionChanged ? '' : String(row.ai_note ?? '')

  db.prepare(`
    UPDATE mistakes SET stem = ?, wrong_answer = ?, correct = ?, chap = ?, err_type = ?,
      ai_note = ?, updated = ?
     WHERE id = ?
  `).run(stem, wrongAnswer, correct, chap, errType, aiNote, nowSec(), mistakeId)

  return { ok: true, id: mistakeId, aiNoteCleared: questionChanged && String(row.ai_note ?? '') !== '' }
}

/**
 * Delete one mistake.
 *
 * The card it spawned stays: that card may already be in review with its own
 * FSRS history, and deleting it because the note was tidied would throw away
 * scheduling state the student earned.
 *
 * @param {any} db
 * @param {{ mistakeId: string }} input
 */
export function deleteMistake(db, input) {
  const mistakeId = String(input?.mistakeId ?? '')
  if (!mistakeId) throw new Error('mistakeId 必填')
  const row = db.prepare('SELECT id FROM mistakes WHERE id = ?').get(mistakeId)
  if (!row) throw new Error(`错题不存在：${mistakeId}`)
  db.prepare('DELETE FROM mistakes WHERE id = ?').run(mistakeId)
  return { ok: true, id: mistakeId }
}

/**
 * Read one subject's mistakes, newest first, with the chapter alert list.
 *
 * The alert is computed from the whole subject rather than the filtered page:
 * "this chapter has 3+ mistakes" is a fact about the subject, and hiding it
 * because the current filter happens to show one row would defeat the reminder.
 *
 * @param {any} db
 * @param {{ subjectId: string, chap?: string, errType?: string, q?: string,
 *   limit?: number, offset?: number }} opts
 */
export function listMistakes(db, opts = {}) {
  const subjectId = String(opts.subjectId ?? '').trim()
  if (subjectId === '') throw new Error('subjectId 必填')

  const where = ['subject_id = ?']
  const args = [subjectId]
  if (opts.chap) { where.push('chap = ?'); args.push(String(opts.chap)) }
  if (opts.errType) { where.push('err_type = ?'); args.push(String(opts.errType)) }
  if (opts.q) {
    where.push('(stem LIKE ? OR correct LIKE ? OR wrong_answer LIKE ?)')
    const like = `%${opts.q}%`
    args.push(like, like, like)
  }
  const clause = `WHERE ${where.join(' AND ')}`
  const limit = Math.min(Math.max(Number(opts.limit) || 50, 1), 500)
  const offset = Math.max(Number(opts.offset) || 0, 0)

  const total = db.prepare(`SELECT COUNT(*) AS n FROM mistakes ${clause}`).get(...args)
  const rows = db.prepare(`
    SELECT * FROM mistakes ${clause}
     ORDER BY created DESC, id DESC
     LIMIT ? OFFSET ?
  `).all(...args, limit, offset)

  const chapRows = db.prepare(`
    SELECT chap, COUNT(*) AS n FROM mistakes WHERE subject_id = ? GROUP BY chap
  `).all(subjectId)
  const chaps = chapRows
    .map((r) => ({ chap: r.chap ?? '.', count: Number(r.n ?? 0) }))
    .sort((a, b) => b.count - a.count || a.chap.localeCompare(b.chap))
  const alerts = chaps.filter((c) => c.count >= CHAP_ALERT_THRESHOLD)

  const errRows = db.prepare(`
    SELECT err_type, COUNT(*) AS n FROM mistakes WHERE subject_id = ? GROUP BY err_type
  `).all(subjectId)
  const byErrType = Object.fromEntries(ERR_TYPES.map((t) => [t, 0]))
  for (const r of errRows) byErrType[r.err_type] = Number(r.n ?? 0)

  return {
    ok: true,
    total: Number(total?.n ?? 0),
    limit,
    offset,
    threshold: CHAP_ALERT_THRESHOLD,
    mistakes: rows.map(shapeMistake),
    chaps,
    alerts,
    byErrType,
  }
}

/**
 * AI 解析一道错题，结果落在 `ai_note` 上做缓存。
 *
 * 验收要求「二次查看命中 `ai_note` 缓存零重复请求」，所以缓存命中是正常路径，
 * 不是优化：`force` 才重算。模型不可用时**不报错也不写空串**——写空串会把
 * 「没解析过」和「解析失败」混成一件事，下次就分不清该不该重试。
 *
 * @param {any} db
 * @param {any} scope
 * @param {{ mistakeId: string, force?: boolean }} opts
 */
export async function explainMistake(db, scope, opts) {
  const mistakeId = String(opts?.mistakeId ?? '')
  if (!mistakeId) throw new Error('mistakeId 必填')
  const row = db.prepare('SELECT * FROM mistakes WHERE id = ?').get(mistakeId)
  if (!row) throw new Error(`错题不存在：${mistakeId}`)

  const cached = String(row.ai_note ?? '')
  if (cached !== '' && opts?.force !== true) {
    return { ok: true, cached: true, aiNote: cached, model: '' }
  }

  const route = resolveAiRoute(scope)
  if (!route.available) {
    return { ok: false, reason: `AI 不可用：${route.reason}`, code: 'AI_UNAVAILABLE' }
  }

  const prompt = [
    '你在帮一名本科生分析一道错题。下面是题干、他写的答案、正确答案与错因分类。',
    '',
    `题干：${clip(row.stem, NOTE_SOURCE_BUDGET)}`,
    `他的答案：${String(row.wrong_answer ?? '').trim() || '（未填）'}`,
    `正确答案：${String(row.correct ?? '').trim() || '（未填）'}`,
    `错因分类：${row.err_type}`,
    '',
    '要求：',
    '- 中文，Markdown，`### 错在哪` / `### 正确思路` / `### 下次怎么避免` 三段。',
    '- 直接针对这道题，不要泛泛谈学习方法；总长不超过 400 字。',
    '- 化学反应用 $\\ce{...}$，有机结构式用 ```smiles 代码块，数学用 $...$。',
  ].join('\n')

  let answer = ''
  try {
    for await (const delta of streamText(scope, {
      prompt,
      maxTokens: NOTE_MAX_TOKENS,
      timeoutMs: NOTE_TIMEOUT_MS,
    })) {
      if (delta.type === 'text') answer += delta.text
    }
  } catch (error) {
    return { ok: false, reason: String(error?.message ?? error), code: error?.code === 'AI_UNAVAILABLE' ? 'AI_UNAVAILABLE' : 'AI_FAILED' }
  }

  const note = answer.trim()
  if (note === '') return { ok: false, reason: '模型返回空内容，未写入缓存', code: 'AI_EMPTY' }

  db.prepare('UPDATE mistakes SET ai_note = ?, updated = ? WHERE id = ?').run(note, nowSec(), mistakeId)
  return { ok: true, cached: false, aiNote: note, model: `${route.provider}/${route.model}` }
}

/**
 * 手写解析，覆盖 `ai_note`。
 *
 * 离线时这是唯一能让错题本「有解析」的通道——计划在 M2.3 就把「无模型下
 * 100% 可用」定成基线，错题本不该是例外。传空串等于清掉解析，回到未解析态。
 *
 * @param {any} db
 * @param {{ mistakeId: string, aiNote: string }} input
 */
export function setMistakeNote(db, input) {
  const mistakeId = String(input?.mistakeId ?? '')
  if (!mistakeId) throw new Error('mistakeId 必填')
  const row = db.prepare('SELECT id FROM mistakes WHERE id = ?').get(mistakeId)
  if (!row) throw new Error(`错题不存在：${mistakeId}`)
  const note = String(input?.aiNote ?? '').trim()
  db.prepare('UPDATE mistakes SET ai_note = ?, updated = ? WHERE id = ?').run(note, nowSec(), mistakeId)
  return { ok: true, id: mistakeId, cleared: note === '' }
}

/**
 * 一键转 `pending` 卡。
 *
 * 幂等：`card_id` 已指向一张还存在的卡时直接返回那张，不重复建。理由很实际——
 * 按钮会被连点，而同一道错题在题库里出现两份，审核时就得读两遍同样的东西。
 *
 * 卡的正面用「题干」，背面用「正确答案 + 错因提醒」，因为复习时最该被问住的
 * 就是「这题的正确解法是什么」，而不是「你当时选错了哪个」。
 *
 * @param {any} db
 * @param {{ mistakeId: string, chap?: string }} input
 */
export function mistakeToCard(db, input) {
  const mistakeId = String(input?.mistakeId ?? '')
  if (!mistakeId) throw new Error('mistakeId 必填')

  return transact(db, () => {
    const row = db.prepare('SELECT * FROM mistakes WHERE id = ?').get(mistakeId)
    if (!row) throw new Error(`错题不存在：${mistakeId}`)

    const linked = String(row.card_id ?? '')
    if (linked !== '') {
      const existing = db.prepare('SELECT id, audit FROM cards WHERE id = ?').get(linked)
      if (existing) {
        return { ok: true, id: existing.id, reused: true, audit: existing.audit ?? 'pending' }
      }
      // 卡被删了：清掉悬空引用，往下重新建一张。
      db.prepare('UPDATE mistakes SET card_id = ?, updated = ? WHERE id = ?').run('', nowSec(), mistakeId)
    }

    const subjectId = String(row.subject_id)
    const subject = db.prepare('SELECT name FROM subjects WHERE id = ?').get(subjectId)
    if (!subject) throw new Error(`学科不存在：${subjectId}`)

    const front = String(row.stem ?? '').trim()
    if (front === '') throw new Error('题干为空，无法转卡')
    const correct = String(row.correct ?? '').trim()
    const wrong = String(row.wrong_answer ?? '').trim()
    const back = [
      correct === '' ? '（正确答案未填）' : correct,
      wrong === '' ? '' : `\n\n> 我当时写的：${wrong}`,
      `\n\n> 错因：${row.err_type}`,
    ].join('')

    const chap = String(input?.chap ?? row.chap ?? '').trim()
    const cardId = `mistake/${subjectId}#${createHash('sha1')
      .update(`${mistakeId}|${randomBytes(8).toString('hex')}`)
      .digest('hex')
      .slice(0, 12)}`

    db.prepare(`
      INSERT INTO cards (id, subj, chap, src, kind, front, back, tag, extra,
        s, d, reps, lapses, state, last, due, last_grade,
        subject_id, resource_id, unit_id, difficulty, tags, audit, lesson_id)
      VALUES (?,?,?,?,?,?,?,'','',0,0,0,0,0,0,0,0,?,?,?,?,?,'pending',?)
    `).run(
      cardId, subject.name, chap === '.' ? '' : chap, `mistake:${mistakeId}`, 'qa', front, back,
      subjectId, String(row.resource_id ?? ''), String(row.unit_id ?? ''), '2', '错题',
      resolveLessonId(db, String(row.unit_id ?? ''), ''),
    )

    db.prepare('UPDATE mistakes SET card_id = ?, updated = ? WHERE id = ?').run(cardId, nowSec(), mistakeId)
    return { ok: true, id: cardId, reused: false, audit: 'pending' }
  })
}
