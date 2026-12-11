/**
 * Study-desk domain layer: dashboard aggregates, the audit flow, the review
 * flow, and undo.
 *
 * Everything here is a pure function over an open `study.db` handle, so the
 * HTTP layer in `index.js` stays a thin router and the same functions can be
 * exercised from a script.
 *
 * Two invariants worth stating up front, because they are easy to break:
 *
 * 1. **Review writes are transactional and snapshot-backed.** `u` must restore
 *    `s/d/state/reps/lapses/last/due/last_grade` exactly; `review_log` alone
 *    cannot do that (see `REVIEW_SNAPSHOT_DDL` in `db.js`).
 * 2. **The audit gate is what makes a card reviewable.** `review_queue` only
 *    returns `audit='ok'` cards, so the 916 pending cards stay out of the
 *    review flow until a human passes them.
 */

import { createHash } from 'node:crypto'
import { transact, resolveLessonId } from './db.js'
import { schedule, DAY } from './fsrs.js'
import { phasePolicy, inScope, sortForPhase } from './phase.js'

/** A card counts as "mastered" once its stability clears this many days. */
export const MASTERY_S_DAYS = 21

/**
 * How many due rows the review queue pulls before phase filtering.
 *
 * 冲刺阶段要在 SQL 之外按权重过滤，所以候选必须比 `limit` 宽；一科最大也就
 * 几百张到期卡，2000 足够，且不会把整表拉进内存。
 */
const CANDIDATE_CAP = 2000

const nowSec = () => Date.now() / 1000

/** Local-midnight boundary of `ts` (seconds), as a day index. */
function dayIndex(ts) {
  const d = new Date(ts * 1000)
  d.setHours(0, 0, 0, 0)
  return Math.round(d.getTime() / 86400000)
}

/**
 * List every active subject with its card counts.
 *
 * `pending`/`approved`/`due` are all computed in one pass so the switcher can
 * show a badge without a second round trip per subject.
 */
export function listSubjects(db, opts = {}) {
  const includeArchived = opts?.includeArchived === true
  const rows = db.prepare(`
    SELECT s.id, s.name, s.term, s.study_phase, s.status,
           COUNT(c.id)                                            AS total,
           SUM(CASE WHEN c.audit = 'pending' THEN 1 ELSE 0 END)   AS pending,
           SUM(CASE WHEN c.audit = 'ok'      THEN 1 ELSE 0 END)   AS approved,
           SUM(CASE WHEN c.audit = 'ok' AND c.due <= ? THEN 1 ELSE 0 END) AS due
      FROM subjects s
      LEFT JOIN cards c ON c.subject_id = s.id
     GROUP BY s.id
     ORDER BY s.id
  `).all(nowSec())
  return rows
    .filter((r) => includeArchived || (r.status ?? 'active') !== 'archived')
    .map((r) => ({
      id: r.id,
      name: r.name,
      term: r.term ?? '',
      phase: r.study_phase ?? 'normal',
      status: r.status ?? 'active',
      total: Number(r.total ?? 0),
      pending: Number(r.pending ?? 0),
      approved: Number(r.approved ?? 0),
      due: Number(r.due ?? 0),
    }))
}

/**
 * Consecutive-day streak, counted from `review_log` (undone rows excluded).
 *
 * A day counts when at least one review happened in it. The streak includes
 * today if today has a review, otherwise it may still be "alive" from
 * yesterday — but for the 1.3 acceptance ("review 5 cards → streak === 1")
 * the simple today-anchored reading is the one that must hold, so today with
 * no review yields 0.
 */
export function reviewStreak(db) {
  const rows = db.prepare(
    'SELECT ts FROM review_log WHERE undone = 0 ORDER BY ts DESC'
  ).all()
  if (rows.length === 0) return 0
  const days = new Set(rows.map((r) => dayIndex(Number(r.ts))))
  const today = dayIndex(nowSec())
  if (!days.has(today)) return 0
  let streak = 0
  for (let d = today; days.has(d); d -= 1) streak += 1
  return streak
}

/**
 * Per-subject dashboard payload for the「今日」tab.
 * @param {any} db
 * @param {string} subjectId
 */
export function subjectDashboard(db, subjectId) {
  const now = nowSec()
  const card = db.prepare(`
    SELECT COUNT(*)                                              AS total,
           SUM(CASE WHEN audit = 'pending' THEN 1 ELSE 0 END)    AS pending,
           SUM(CASE WHEN audit = 'ok'      THEN 1 ELSE 0 END)    AS approved,
           SUM(CASE WHEN audit = 'ok' AND due <= ? THEN 1 ELSE 0 END) AS due,
           SUM(CASE WHEN audit = 'ok' AND s >= ? THEN 1 ELSE 0 END)   AS mastered
      FROM cards WHERE subject_id = ?
  `).get(now, MASTERY_S_DAYS, subjectId)

  // 角标必须与复习队列同口径：冲刺阶段只算考纲内的到期卡，否则徽标写着 40、
  // 点进去只有 3 张，学生会以为队列坏了。
  const policy = phasePolicy(db, subjectId)
  const due = policy.weighted
    ? db.prepare(`
        SELECT id, unit_id FROM cards
         WHERE subject_id = ? AND audit = 'ok' AND due <= ?
      `).all(subjectId, now)
        .filter((r) => inScope(policy, { unitId: r.unit_id })).length
    : Number(card?.due ?? 0)

  const total = Number(card?.total ?? 0)
  const approved = Number(card?.approved ?? 0)
  const mastered = Number(card?.mastered ?? 0)

  // 自学完成度 comes from study_lessons (M2). Before any lesson exists the
  // honest answer is "unknown", not "0%" — a 0 would read as "you have done
  // nothing" when the feature simply is not there yet.
  const lesson = db.prepare(`
    SELECT COUNT(*) AS total,
           SUM(CASE WHEN status = 'completed' THEN 1 ELSE 0 END) AS done
      FROM study_lessons l
      JOIN study_courses c ON c.id = l.course_id
     WHERE c.subject_id = ?
  `).get(subjectId)
  const lessonTotal = Number(lesson?.total ?? 0)
  const lessonDone = Number(lesson?.done ?? 0)

  const mistakes = db.prepare(
    'SELECT COUNT(*) AS n FROM mistakes WHERE subject_id = ?'
  ).get(subjectId)

  const reviewedToday = db.prepare(`
    SELECT COUNT(*) AS n FROM review_log
     WHERE undone = 0 AND ts >= ?
       AND card_id IN (SELECT id FROM cards WHERE subject_id = ?)
  `).get(dayStartSec(now), subjectId)

  return {
    subjectId,
    total,
    pending: Number(card?.pending ?? 0),
    approved,
    due,
    mastered,
    // Guard the divide: an empty subject has no mastery rate, not 0%.
    masteryRate: approved > 0 ? mastered / approved : null,
    lessonTotal,
    lessonDone,
    selfStudyRate: lessonTotal > 0 ? lessonDone / lessonTotal : null,
    mistakes: Number(mistakes?.n ?? 0),
    reviewedToday: Number(reviewedToday?.n ?? 0),
    streak: reviewStreak(db),
    masteryThresholdDays: MASTERY_S_DAYS,
    // 阶段策略一并回传，让「今日」页能显示 0.95 保留率与空考纲提示，
    // 不用客户端自己再猜一遍。
    phase: policy.phase,
    retention: policy.retention,
    weighted: policy.weighted,
    weightRows: policy.weightRows,
    weightsEmpty: policy.weightRows === 0,
    phaseNotice: policy.notice,
  }
}

/** Unix seconds of local midnight for `ts`. */
function dayStartSec(ts) {
  const d = new Date(ts * 1000)
  d.setHours(0, 0, 0, 0)
  return d.getTime() / 1000
}

/**
 * Move one subject between `normal` / `midterm` / `final`.
 *
 * The phase is what later selects the `topic_weights` row set (M2.2), so it has
 * to be persisted rather than kept in the browser: the weight table is keyed by
 * it, and a stale client value would silently read the wrong column of weights.
 *
 * @param {any} db
 * @param {{ subjectId: string, phase: 'normal'|'midterm'|'final' }} input
 */
export function setStudyPhase(db, input) {
  const subjectId = String(input?.subjectId ?? '')
  const phase = String(input?.phase ?? '')
  if (!subjectId) throw new Error('subjectId 必填')
  if (!['normal', 'midterm', 'final'].includes(phase)) {
    throw new Error(`phase 必须是 normal/midterm/final，收到 ${phase}`)
  }
  const info = db.prepare('UPDATE subjects SET study_phase = ? WHERE id = ?').run(phase, subjectId)
  if (Number(info.changes) === 0) throw new Error(`学科不存在：${subjectId}`)
  // 切阶段后把新策略回给 UI：冲刺会立刻换成 0.95 保留率并按考纲过滤队列，
  // 客户端要能马上把这条差异说出来，而不是让学生自己发现队列变短了。
  const policy = phasePolicy(db, subjectId)
  return {
    subjectId,
    phase,
    retention: policy.retention,
    weighted: policy.weighted,
    weightRows: policy.weightRows,
    notice: policy.notice,
  }
}

/** 结课归档状态。 */
export const SUBJECT_STATUSES = ['active', 'archived']

/**
 * 结课归档 / 取消归档（M3.1）。
 *
 * 归档只改 `subjects.status`，**不动任何卡片与复习进度**——归档是可逆的
 * 视图操作，不是删除。列表默认隐藏归档科目，`includeArchived` 才显示。
 *
 * @param {any} db
 * @param {{ subjectId: string, status?: 'active'|'archived' }} input
 */
export function setSubjectStatus(db, input) {
  const subjectId = String(input?.subjectId ?? '')
  const status = String(input?.status ?? '')
  if (!subjectId) throw new Error('subjectId 必填')
  if (!SUBJECT_STATUSES.includes(status)) {
    throw new Error(`status 必须是 active/archived，收到 ${status}`)
  }
  const info = db.prepare('UPDATE subjects SET status = ? WHERE id = ?').run(status, subjectId)
  if (Number(info.changes) === 0) throw new Error(`学科不存在：${subjectId}`)
  return { subjectId, status }
}

/**
 * Read-only card list for the「题库」tab.
 * @param {any} db
 * @param {{ subjectId?: string, audit?: string, q?: string, limit?: number, offset?: number }} opts
 */
export function listCards(db, opts = {}) {
  const where = []
  const args = []
  if (opts.subjectId) {
    where.push('subject_id = ?')
    args.push(opts.subjectId)
  }
  if (opts.audit) {
    where.push('audit = ?')
    args.push(opts.audit)
  }
  if (opts.q) {
    where.push('(front LIKE ? OR back LIKE ?)')
    const like = `%${opts.q}%`
    args.push(like, like)
  }
  const clause = where.length ? `WHERE ${where.join(' AND ')}` : ''
  const limit = Math.min(Math.max(Number(opts.limit) || 50, 1), 500)
  const offset = Math.max(Number(opts.offset) || 0, 0)

  const total = db.prepare(`SELECT COUNT(*) AS n FROM cards ${clause}`).get(...args)
  const rows = db.prepare(`
    SELECT id, subject_id, chap, src, kind, front, back, difficulty, tags,
           audit, s, d, state, reps, lapses, due, last_grade
      FROM cards ${clause}
     ORDER BY subject_id, chap, id
     LIMIT ? OFFSET ?
  `).all(...args, limit, offset)

  return {
    total: Number(total?.n ?? 0),
    limit,
    offset,
    cards: rows.map(shapeCard),
  }
}

/** Uniform card projection shared by the queue and the list. */
function shapeCard(r) {
  return {
    id: r.id,
    subjectId: r.subject_id,
    chap: r.chap ?? '',
    src: r.src ?? '',
    kind: r.kind ?? '',
    front: r.front ?? '',
    back: r.back ?? '',
    difficulty: r.difficulty ?? '',
    tags: r.tags ?? '',
    audit: r.audit ?? 'pending',
    s: Number(r.s ?? 0),
    d: Number(r.d ?? 0),
    state: Number(r.state ?? 0),
    reps: Number(r.reps ?? 0),
    lapses: Number(r.lapses ?? 0),
    due: Number(r.due ?? 0),
    lastGrade: Number(r.last_grade ?? 0),
  }
}

/**
 * Create one card from the desk (题库双向写：网页直接写库).
 *
 * Deliberately the same shape `addManualCard` writes for a lesson, but this one
 * is reachable from the card tab without a lesson context. New cards enter the
 * audit gate as `pending` — writing a card never puts it straight into review,
 * because the human still has to read it once.
 *
 * @param {any} db
 * @param {{ subjectId: string, front: string, back: string, chap?: string,
 *   kind?: string, difficulty?: string, tags?: string, src?: string }} input
 */
export function createCard(db, input) {
  const subjectId = String(input?.subjectId ?? '')
  if (!subjectId) throw new Error('subjectId 必填')
  const front = String(input?.front ?? '').trim()
  const back = String(input?.back ?? '').trim()
  if (front === '' || back === '') throw new Error('正面与背面都要填')
  const subject = db.prepare('SELECT id, name FROM subjects WHERE id = ?').get(subjectId)
  if (!subject) throw new Error(`学科不存在：${subjectId}`)

  const kind = String(input?.kind ?? 'qa').trim() || 'qa'
  const difficulty = ['1', '2', '3'].includes(String(input?.difficulty ?? '')) ? String(input.difficulty) : '2'
  const chap = String(input?.chap ?? '').trim()
  const src = String(input?.src ?? '').trim()
  const tags = String(input?.tags ?? '').trim()
  const id = `desk/${subjectId}#${createHash('sha1').update(`${front}|${back}|${Date.now()}`).digest('hex').slice(0, 12)}`

  db.prepare(`
    INSERT INTO cards (id, subj, chap, src, kind, front, back, tag, extra,
      s, d, reps, lapses, state, last, due, last_grade,
      subject_id, resource_id, unit_id, difficulty, tags, audit, lesson_id)
    VALUES (?,?,?,?,?,?,?,'','',0,0,0,0,0,0,0,0,?,?,?,?,?,'pending',?)
  `).run(
    id, subject.name, chap, src, kind, front, back,
    subjectId, '', '', difficulty, tags, resolveLessonId(db, '', String(input?.lessonId ?? '')),
  )
  return { ok: true, id }
}

/**
 * Edit one card in place from the desk.
 *
 * Only the human-facing fields are writable: `s/d/state/reps/lapses/last/due`
 * belong to FSRS and must never be reachable from a form, or a typo would
 * silently reset a card's memory state. Editing content also pushes the card
 * back to `pending` when asked (`resetAudit`), since a rewritten card has not
 * been read in its new form.
 *
 * @param {any} db
 * @param {{ cardId: string, front?: string, back?: string, chap?: string,
 *   kind?: string, difficulty?: string, tags?: string, resetAudit?: boolean }} input
 */
export function updateCard(db, input) {
  const cardId = String(input?.cardId ?? '')
  if (!cardId) throw new Error('cardId 必填')
  const row = db.prepare('SELECT * FROM cards WHERE id = ?').get(cardId)
  if (!row) throw new Error(`卡片不存在：${cardId}`)

  const front = input?.front === undefined ? String(row.front ?? '') : String(input.front).trim()
  const back = input?.back === undefined ? String(row.back ?? '') : String(input.back).trim()
  if (front === '' || back === '') throw new Error('正面与背面都不能清空')

  const chap = input?.chap === undefined ? String(row.chap ?? '') : String(input.chap).trim()
  const kind = input?.kind === undefined ? String(row.kind ?? '') : String(input.kind).trim()
  const tags = input?.tags === undefined ? String(row.tags ?? '') : String(input.tags).trim()
  const difficulty = input?.difficulty === undefined
    ? String(row.difficulty ?? '')
    : (['1', '2', '3'].includes(String(input.difficulty)) ? String(input.difficulty) : String(row.difficulty ?? ''))
  const audit = input?.resetAudit === true ? 'pending' : String(row.audit ?? 'pending')

  db.prepare(`
    UPDATE cards SET front = ?, back = ?, chap = ?, kind = ?, tags = ?, difficulty = ?, audit = ?
     WHERE id = ?
  `).run(front, back, chap, kind, tags, difficulty, audit, cardId)
  return { ok: true, id: cardId, audit }
}

/**
 * Delete one card from the desk.
 *
 * `review_log` rows referencing the card are removed with it: a log line whose
 * card no longer exists cannot be undone, and leaving it would make the streak
 * count phantom reviews. The transaction keeps both tables consistent.
 *
 * @param {any} db
 * @param {{ cardId: string }} input
 */
export function deleteCard(db, input) {
  const cardId = String(input?.cardId ?? '')
  if (!cardId) throw new Error('cardId 必填')
  return transact(db, () => {
    const row = db.prepare('SELECT id FROM cards WHERE id = ?').get(cardId)
    if (!row) throw new Error(`卡片不存在：${cardId}`)
    db.prepare('DELETE FROM review_log WHERE card_id = ?').run(cardId)
    db.prepare('DELETE FROM cards WHERE id = ?').run(cardId)
    return { ok: true, id: cardId }
  })
}

/**
 * Cards waiting for the audit flow (A/X/E), oldest first.
 * @param {any} db
 * @param {string} subjectId
 * @param {number} limit
 */
export function auditQueue(db, subjectId, limit = 20) {
  const rows = db.prepare(`
    SELECT id, subject_id, chap, src, kind, front, back, difficulty, tags,
           audit, s, d, state, reps, lapses, due, last_grade
      FROM cards
     WHERE subject_id = ? AND audit = 'pending'
     ORDER BY chap, id
     LIMIT ?
  `).all(subjectId, Math.min(Math.max(Number(limit) || 20, 1), 200))
  return rows.map(shapeCard)
}

/**
 * Cards due for review: approved, and `due` has arrived.
 *
 * M3.1 起队列按学科**当前阶段**过滤：冲刺阶段（`midterm`/`final`）只推考纲
 * `weight > 0` 的卡，并按权重降序优先；`normal` 与「整科还没录考纲」都退化为
 * 全量（见 `phase.js` 的口径说明）。过滤必须发生在 SQL 之外——权重是按
 * `unit_id` 加标题最长匹配算出来的，SQL 里没有这张映射表。
 *
 * 所以这里取「到期候选」的上限比 `limit` 宽（`CANDIDATE_CAP`），过滤排序后再
 * 截断。一科几百到几千张卡的量级下，这个上限足够让 `limit` 拿满。
 *
 * @param {any} db
 * @param {string} subjectId
 * @param {number} limit
 * @returns {{ cards: any[], policy: ReturnType<typeof phasePolicy> }}
 */
export function reviewQueueDetailed(db, subjectId, limit = 30) {
  const cap = Math.min(Math.max(Number(limit) || 30, 1), 200)
  const policy = phasePolicy(db, subjectId)
  const rows = db.prepare(`
    SELECT id, subject_id, chap, src, kind, front, back, difficulty, tags,
           audit, s, d, state, reps, lapses, due, last_grade, unit_id
      FROM cards
     WHERE subject_id = ? AND audit = 'ok' AND due <= ?
     ORDER BY due, id
     LIMIT ?
  `).all(subjectId, nowSec(), CANDIDATE_CAP)

  const inScopeRows = rows.filter((r) => inScope(policy, { unitId: r.unit_id }))
  const ordered = sortForPhase(policy, inScopeRows.map((r) => ({ ...r, unitId: r.unit_id })))
  return { cards: ordered.slice(0, cap).map(shapeCard), policy }
}

/**
 * Cards due for review (shape only). Kept for callers that do not need the
 * phase policy back — the router uses {@link reviewQueueDetailed}.
 * @param {any} db
 * @param {string} subjectId
 * @param {number} limit
 */
export function reviewQueue(db, subjectId, limit = 30) {
  return reviewQueueDetailed(db, subjectId, limit).cards
}

/**
 * Apply an audit decision to a batch of cards.
 *
 * - `approve` → `audit='ok'`, and `due` is pulled to now so the card enters the
 *   review queue immediately (a freshly approved card has never been scheduled;
 *   leaving `due` at 0 would work too, but now is clearer in the UI).
 * - `reject`  → `audit='rejected'`, kept in the table so the decision is
 *   reversible and the source text is not lost.
 * - `edit`    → rewrites `front`/`back` and leaves the audit state alone.
 *
 * @param {any} db
 * @param {{ action: 'approve'|'reject'|'edit', ids: string[], front?: string, back?: string }} input
 */
export function applyAudit(db, input) {
  const ids = Array.isArray(input?.ids) ? input.ids.filter((x) => typeof x === 'string' && x) : []
  if (ids.length === 0) return { updated: 0 }
  const action = input.action
  const marks = ids.map(() => '?').join(',')

  return transact(db, () => {
    if (action === 'approve') {
      const stmt = db.prepare(
        "UPDATE cards SET audit = 'ok', due = CASE WHEN due <= 0 THEN ? ELSE due END WHERE id = ?"
      )
      const t = nowSec()
      for (const id of ids) stmt.run(t, id)
      return { updated: ids.length }
    }
    if (action === 'reject') {
      const stmt = db.prepare("UPDATE cards SET audit = 'rejected' WHERE id = ?")
      for (const id of ids) stmt.run(id)
      return { updated: ids.length }
    }
    if (action === 'edit') {
      const front = String(input.front ?? '')
      const back = String(input.back ?? '')
      const stmt = db.prepare('UPDATE cards SET front = ?, back = ? WHERE id = ?')
      for (const id of ids) stmt.run(front, back, id)
      return { updated: ids.length }
    }
    throw new Error(`unknown audit action: ${action}`)
  })
}

/**
 * Group pending cards by `chap` or `src` so the audit panel can approve/reject
 * an entire source or chapter at once instead of clicking through hundreds of rows.
 *
 * @param {any} db
 * @param {string} subjectId
 */
export function auditGroups(db, subjectId) {
  const byChap = db.prepare(`
    SELECT chap AS value, COUNT(*) AS count
      FROM cards
     WHERE subject_id = ? AND audit = 'pending'
     GROUP BY chap
     ORDER BY count DESC, chap
  `).all(subjectId).map((r) => ({ value: String(r.value ?? ''), count: Number(r.count) }))

  const bySrc = db.prepare(`
    SELECT src AS value, COUNT(*) AS count
      FROM cards
     WHERE subject_id = ? AND audit = 'pending'
     GROUP BY src
     ORDER BY count DESC, src
  `).all(subjectId).map((r) => ({ value: String(r.value ?? ''), count: Number(r.count) }))

  const pending = byChap.reduce((sum, r) => sum + r.count, 0)
  return { byChap, bySrc, pending }
}

/**
 * Apply `approve` or `reject` to every pending card matching `(subjectId, groupBy, value)`.
 * Delegates to `applyAudit()` so transaction and `due` semantics stay single-source.
 *
 * @param {any} db
 * @param {{ subjectId?: string, groupBy?: 'chap'|'src', value?: string, action?: 'approve'|'reject' }} input
 */
export function applyAuditByGroup(db, input) {
  const subjectId = String(input?.subjectId ?? '')
  const groupBy = input?.groupBy
  const value = String(input?.value ?? '')
  const action = input?.action ?? 'approve'
  if (!subjectId) throw new Error('subjectId is required')
  if (groupBy !== 'chap' && groupBy !== 'src') {
    throw new Error(`invalid groupBy: ${groupBy} (expected 'chap' or 'src')`)
  }
  if (action !== 'approve' && action !== 'reject') {
    throw new Error(`invalid batch audit action: ${action} (expected 'approve' or 'reject')`)
  }
  const col = groupBy === 'chap' ? 'chap' : 'src'
  const rows = db.prepare(
    `SELECT id FROM cards WHERE subject_id = ? AND audit = 'pending' AND ${col} = ?`
  ).all(subjectId, value)
  const ids = rows.map((r) => String(r.id))
  if (ids.length === 0) return { updated: 0, ids: [] }
  const res = applyAudit(db, { action, ids })
  return { ...res, ids }
}

/**
 * Grade one card and record the transition.
 *
 * The write order matters: the snapshot is inserted **before** the card is
 * updated, so a crash between the two leaves an undoable log row rather than a
 * card whose previous state is gone.
 *
 * @param {any} db
 * @param {{ cardId: string, grade: number, elapsedMs?: number }} input
 */
export function gradeCard(db, input) {
  const cardId = String(input?.cardId ?? '')
  const grade = Number(input?.grade)
  if (!cardId) throw new Error('cardId 必填')
  if (![1, 2, 3, 4].includes(grade)) throw new Error('grade 必须是 1/2/3/4')

  const row = db.prepare('SELECT * FROM cards WHERE id = ?').get(cardId)
  if (!row) throw new Error(`卡片不存在：${cardId}`)
  if (row.audit !== 'ok') throw new Error(`卡片未通过审核，不能复习：${cardId}`)

  const before = {
    s: Number(row.s ?? 0), d: Number(row.d ?? 0), state: Number(row.state ?? 0),
    reps: Number(row.reps ?? 0), lapses: Number(row.lapses ?? 0),
    last: Number(row.last ?? 0), due: Number(row.due ?? 0),
    last_grade: Number(row.last_grade ?? 0),
  }
  // 冲刺阶段按 0.95 目标保留率排下次到期；`normal`/`midterm` 仍走 fsrs.js 默认 0.9。
  // 保留率必须由服务端按库里的 phase 决定——客户端传什么都不可信。
  const retention = phasePolicy(db, String(row.subject_id ?? '')).retention
  const next = schedule(before, grade, undefined, retention)

  return transact(db, () => {
    const logRow = db.prepare(`
      INSERT INTO log(ts, card, grade, s, d, interval) VALUES(?,?,?,?,?,?)
    `).run(next.last, cardId, grade, next.s, next.d, next.interval)
    const reviewRow = db.prepare(`
      INSERT INTO review_log(card_id, grade, elapsed_ms, before_s, after_s,
                             before_d, after_d, ts, undone)
      VALUES(?,?,?,?,?,?,?,?,0)
    `).run(
      cardId, grade, Number(input.elapsedMs ?? 0),
      before.s, next.s, before.d, next.d, next.last,
    )
    db.prepare('INSERT INTO review_snapshot(review_id, before_json) VALUES(?,?)')
      .run(Number(reviewRow.lastInsertRowid), JSON.stringify(before))
    db.prepare(`
      UPDATE cards SET s = ?, d = ?, state = ?, reps = ?, lapses = ?,
                       last = ?, due = ?, last_grade = ?
       WHERE id = ?
    `).run(next.s, next.d, next.state, next.reps, next.lapses,
      next.last, next.due, grade, cardId)

    return {
      reviewId: Number(reviewRow.lastInsertRowid),
      cardId,
      grade,
      before,
      after: {
        s: next.s, d: next.d, state: next.state, reps: next.reps,
        lapses: next.lapses, last: next.last, due: next.due, last_grade: grade,
      },
      interval: next.interval,
    }
  })
}

/**
 * Undo the most recent review of a card (or the most recent review overall).
 *
 * Restores the exact snapshot taken by `gradeCard` and flips `undone=1`.
 * Repeating the call is a no-op: only rows with `undone=0` are candidates.
 *
 * @param {any} db
 * @param {{ cardId?: string }} input
 */
export function undoReview(db, input = {}) {
  const cardId = input?.cardId ? String(input.cardId) : null
  const pick = cardId
    ? db.prepare(`
        SELECT id, card_id, ts FROM review_log
         WHERE undone = 0 AND card_id = ? ORDER BY id DESC LIMIT 1
      `).get(cardId)
    : db.prepare(`
        SELECT id, card_id, ts FROM review_log
         WHERE undone = 0 ORDER BY id DESC LIMIT 1
      `).get()

  if (!pick) return { undone: false, reason: '没有可撤销的复习记录' }

  const snap = db.prepare(
    'SELECT before_json FROM review_snapshot WHERE review_id = ?'
  ).get(pick.id)
  if (!snap) {
    // Without the snapshot the state cannot be restored exactly, and a partial
    // restore would be worse than none: refuse rather than guess.
    return { undone: false, reason: `review #${pick.id} 缺少快照，无法精确回滚` }
  }
  const before = JSON.parse(snap.before_json)

  return transact(db, () => {
    db.prepare('UPDATE review_log SET undone = 1 WHERE id = ?').run(pick.id)
    db.prepare(`
      UPDATE cards SET s = ?, d = ?, state = ?, reps = ?, lapses = ?,
                       last = ?, due = ?, last_grade = ?
       WHERE id = ?
    `).run(
      before.s, before.d, before.state, before.reps, before.lapses,
      before.last, before.due, before.last_grade, pick.card_id,
    )
    // The legacy `log` row is shared with study.py; the undo has to remove it
    // too, or `python study.py stats` would keep counting a review the desk
    // already retracted. Match on the *review* timestamp: `gradeCard` writes
    // `log.ts = next.last`, which is the same value stored in `review_log.ts`.
    db.prepare(`
      DELETE FROM log WHERE card = ? AND ts = ?
    `).run(pick.card_id, Number(pick.ts))
    return { undone: true, reviewId: pick.id, cardId: pick.card_id, restored: before }
  })
}

export { DAY }
