/**
 * 统计与诊断（M4.1）：跨科总览 + 单科独立评估。
 *
 * 这一层**只做聚合，不出图**。图表是前端用纯 SVG 画的，后端交出去的是可以
 * 独立复算的数字——计划 §M4.1 的验收是「切换学科实时重绘，与 SQLite 聚合
 * 一致」，所以 `scripts/verify-stats.mjs` 会用另一条等价 SQL 把这些数再算
 * 一遍逐项比对。后端在这里悄悄改口径，验收就会红。
 *
 * 四条口径约定，先说清楚，免得前后端各算一套：
 *
 * 1. **掌握**沿用 `study.js` 的 `MASTERY_S_DAYS`（21 天），与「今日」页同阈值。
 * 2. **掌握率的分母是已通过审核的卡**（`audit='ok'`），不是全部卡。待审卡还
 *    没进入学习系统，算进去只会把掌握率稀释成一个没意义的数。
 * 3. **复习趋势只数 `undone=0` 的日志**。撤销过的评分不算「复习过」，否则
 *    撤销一次就等于多复习一次，趋势图会凭空长高。
 * 4. **到期数走阶段策略**（`phasePolicy` + `inScope`），与「今日」页角标同源。
 *    冲刺阶段只算考纲内的到期卡，这里要是偷懒用裸 SQL，统计页写着 40、点进
 *    复习队列只有 3 张，学生会以为哪边坏了。
 */

import { MASTERY_S_DAYS } from './study.js'
import { phasePolicy, inScope } from './phase.js'
import { ERR_TYPES } from './mistakes.js'

const nowSec = () => Date.now() / 1000

/** 掌握度分桶：边界与 `MASTERY_S_DAYS` 对齐，最后一桶就是「已掌握」。 */
export const MASTERY_BUCKETS = [
  { key: 's0', label: '未起步', hint: 'S = 0' },
  { key: 's1', label: '≤1 天', hint: '0 < S ≤ 1' },
  { key: 's7', label: '1–7 天', hint: '1 < S ≤ 7' },
  { key: 's21', label: '7–21 天', hint: '7 < S ≤ 21' },
  { key: 's99', label: '≥21 天', hint: 'S > 21，记为掌握' },
]

/** 审核构成的三片，顺序固定：环形图的颜色不能随数据抖动。 */
export const AUDIT_SLICES = [
  { key: 'pending', label: '待审核' },
  { key: 'ok', label: '已通过' },
  { key: 'rejected', label: '已拒绝' },
]

/** 趋势图默认窗口（天）。 */
export const TREND_DAYS = 14

/** 本地日期键 `MM-DD`：趋势图的横轴要按学生的本地日历走，不能用 UTC。 */
function dayKey(ts) {
  const d = new Date(ts * 1000)
  return `${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

/** 从今天往前数 `days` 天（含今天）的日期键序列。 */
function recentDayKeys(days) {
  const keys = []
  const d = new Date()
  d.setHours(0, 0, 0, 0)
  d.setDate(d.getDate() - (days - 1))
  for (let i = 0; i < days; i += 1) {
    keys.push(dayKey(d.getTime() / 1000))
    d.setDate(d.getDate() + 1)
  }
  return keys
}

/**
 * 一科的卡片计数（一条 SQL 出全部分组）。
 *
 * @param {any} db
 * @param {string} subjectId - 空串表示全科。
 */
function cardCounts(db, subjectId) {
  const row = db.prepare(`
    SELECT COUNT(*)                                                   AS total,
           SUM(CASE WHEN audit = 'pending'  THEN 1 ELSE 0 END)        AS pending,
           SUM(CASE WHEN audit = 'ok'       THEN 1 ELSE 0 END)        AS approved,
           SUM(CASE WHEN audit = 'rejected' THEN 1 ELSE 0 END)        AS rejected,
           SUM(CASE WHEN audit = 'ok' AND s >= ? THEN 1 ELSE 0 END)   AS mastered
      FROM cards
     WHERE (? = '' OR subject_id = ?)
  `).get(MASTERY_S_DAYS, subjectId, subjectId)
  return {
    total: Number(row?.total ?? 0),
    pending: Number(row?.pending ?? 0),
    approved: Number(row?.approved ?? 0),
    rejected: Number(row?.rejected ?? 0),
    mastered: Number(row?.mastered ?? 0),
  }
}

/**
 * 到期数：与「今日」页同口径（阶段策略过滤）。
 *
 * 一次把到期卡捞出来，再按各科自己的 `phasePolicy` 过滤——科目数量是个位数，
 * 但卡可能上千张，所以是「一次查询 + N 次内存过滤」，不是「N 次查询」。
 */
function dueBySubject(db, now) {
  const rows = db.prepare(
    `SELECT id, subject_id AS subjectId, unit_id AS unitId
       FROM cards WHERE audit = 'ok' AND due <= ?`
  ).all(now)
  const bySubject = new Map()
  for (const r of rows) {
    const list = bySubject.get(r.subjectId) ?? []
    list.push(r)
    bySubject.set(r.subjectId, list)
  }
  return bySubject
}

/**
 * 复习趋势：近 `days` 天每日复习张数（撤销的不算）。
 *
 * @param {any} db
 * @param {{ subjectId?: string, days?: number }} opts
 */
export function reviewTrend(db, opts = {}) {
  const subjectId = String(opts.subjectId ?? '')
  const days = Math.max(7, Math.min(60, Number(opts.days ?? TREND_DAYS) || TREND_DAYS))
  const keys = recentDayKeys(days)
  const floor = Date.now() / 1000 - days * 86400

  const rows = db.prepare(`
    SELECT r.ts AS ts, r.grade AS grade
      FROM review_log r
      JOIN cards c ON c.id = r.card_id
     WHERE r.undone = 0 AND r.ts >= ?
       AND (? = '' OR c.subject_id = ?)
  `).all(floor, subjectId, subjectId)

  const count = new Map(keys.map((k) => [k, 0]))
  const lapsed = new Map(keys.map((k) => [k, 0]))
  for (const r of rows) {
    const k = dayKey(Number(r.ts))
    if (!count.has(k)) continue
    count.set(k, count.get(k) + 1)
    // grade=1 是「忘了」，趋势图里单独标出来——复习量涨但全在忘，是坏信号。
    if (Number(r.grade) === 1) lapsed.set(k, lapsed.get(k) + 1)
  }

  const points = keys.map((k) => ({ day: k, count: count.get(k), lapsed: lapsed.get(k) }))
  return {
    days,
    points,
    total: points.reduce((s, p) => s + p.count, 0),
    max: points.reduce((s, p) => Math.max(s, p.count), 0),
  }
}

/** 审核构成（三片，缺的补 0，环形图不接受空洞）。 */
export function auditMix(db, subjectId = '') {
  const c = cardCounts(db, subjectId)
  const value = { pending: c.pending, ok: c.approved, rejected: c.rejected }
  return {
    slices: AUDIT_SLICES.map((s) => ({ ...s, value: value[s.key] ?? 0 })),
    total: c.total,
  }
}

/** 掌握度分布：只在已通过的卡上统计（待审卡没有 S 可言）。 */
export function masteryBuckets(db, subjectId = '') {
  const rows = db.prepare(`
    SELECT CASE
             WHEN s <= 0                 THEN 's0'
             WHEN s <= 1                 THEN 's1'
             WHEN s <= 7                 THEN 's7'
             WHEN s <= ?                 THEN 's21'
             ELSE 's99'
           END      AS bucket,
           COUNT(*) AS n
      FROM cards
     WHERE audit = 'ok' AND (? = '' OR subject_id = ?)
     GROUP BY bucket
  `).all(MASTERY_S_DAYS, subjectId, subjectId)
  const got = new Map(rows.map((r) => [r.bucket, Number(r.n)]))
  return {
    buckets: MASTERY_BUCKETS.map((b) => ({ ...b, value: got.get(b.key) ?? 0 })),
    total: [...got.values()].reduce((s, n) => s + n, 0),
  }
}

/** 错题类型分布，按 `ERR_TYPES` 的固定顺序出四类。 */
export function mistakeTypes(db, subjectId = '') {
  const rows = db.prepare(`
    SELECT err_type AS type, COUNT(*) AS n
      FROM mistakes
     WHERE (? = '' OR subject_id = ?)
     GROUP BY err_type
  `).all(subjectId, subjectId)
  const got = new Map(rows.map((r) => [r.type, Number(r.n)]))
  return {
    types: ERR_TYPES.map((t) => ({ key: t, label: t, value: got.get(t) ?? 0 })),
    total: [...got.values()].reduce((s, n) => s + n, 0),
  }
}

/** 章节错题排行（单科诊断的第 4 张图：横向条形）。 */
export function chapterMistakes(db, subjectId, limit = 8) {
  const rows = db.prepare(`
    SELECT chap, COUNT(*) AS n
      FROM mistakes
     WHERE subject_id = ?
     GROUP BY chap
     ORDER BY n DESC, chap ASC
     LIMIT ?
  `).all(subjectId, Math.max(1, Math.min(20, Number(limit) || 8)))
  return {
    rows: rows.map((r) => ({ chap: String(r.chap || '.'), value: Number(r.n) })),
    max: rows.reduce((m, r) => Math.max(m, Number(r.n)), 0),
  }
}

/** 单科课时完成度（M2 的课程树）。 */
function lessonProgress(db, subjectId) {
  const row = db.prepare(`
    SELECT COUNT(*) AS total,
           SUM(CASE WHEN status = 'completed' THEN 1 ELSE 0 END) AS done
      FROM study_lessons l
      JOIN study_courses c ON c.id = l.course_id
     WHERE c.subject_id = ?
  `).get(subjectId)
  return { total: Number(row?.total ?? 0), done: Number(row?.done ?? 0) }
}

/** 考纲权重分布（0–3 四档），单科诊断用。 */
export function weightMix(db, subjectId, phase) {
  const rows = db.prepare(`
    SELECT weight, COUNT(*) AS n
      FROM topic_weights
     WHERE subject_id = ? AND phase = ?
     GROUP BY weight
  `).all(subjectId, phase)
  const got = new Map(rows.map((r) => [Number(r.weight), Number(r.n)]))
  return [0, 1, 2, 3].map((w) => ({ key: String(w), label: `${w} 档`, value: got.get(w) ?? 0 }))
}

/**
 * 单科诊断：四张图 + 一段规则化结论。
 *
 * 结论是规则拼的，不是模型写的——统计页不该依赖 LLM 可用性，否则断网时
 * 「诊断」两个字就成了空壳。
 *
 * @param {any} db
 * @param {string} subjectId
 */
export function subjectDiagnosis(db, subjectId) {
  const id = String(subjectId ?? '')
  if (id === '') throw new Error('subjectId 必填')
  const subject = db.prepare('SELECT id, name, term, study_phase FROM subjects WHERE id = ?').get(id)
  if (!subject) throw new Error(`学科不存在：${id}`)

  const now = nowSec()
  const counts = cardCounts(db, id)
  const policy = phasePolicy(db, id)
  const dueRows = dueBySubject(db, now).get(id) ?? []
  const due = policy.weighted ? dueRows.filter((r) => inScope(policy, { unitId: r.unitId })).length : dueRows.length

  const lessons = lessonProgress(db, id)
  const mistakes = db.prepare('SELECT COUNT(*) AS n FROM mistakes WHERE subject_id = ?').get(id)
  const mistakeCount = Number(mistakes?.n ?? 0)

  const reviewedToday = db.prepare(`
    SELECT COUNT(*) AS n FROM review_log r JOIN cards c ON c.id = r.card_id
     WHERE r.undone = 0 AND r.ts >= ? AND c.subject_id = ?
  `).get(dayStart(now), id)

  const evalResult = {
    total: counts.total,
    approved: counts.approved,
    pending: counts.pending,
    rejected: counts.rejected,
    due,
    mastered: counts.mastered,
    masteryRate: counts.approved > 0 ? counts.mastered / counts.approved : null,
    // 待审占比：分母用全部卡。这个数衡量「审核欠债」，分母换成 approved 会
    // 在 approved=0 时炸掉，也读不出「一张都还没审」的意思。
    auditBacklog: counts.total > 0 ? counts.pending / counts.total : null,
    // 到期压力：到期 / 已通过。>0.5 说明今天不复习就会滚雪球。
    duePressure: counts.approved > 0 ? due / counts.approved : null,
    mistakeDensity: counts.total > 0 ? (mistakeCount * 100) / counts.total : null,
    mistakes: mistakeCount,
    lessonTotal: lessons.total,
    lessonDone: lessons.done,
    selfStudyRate: lessons.total > 0 ? lessons.done / lessons.total : null,
    reviewedToday: Number(reviewedToday?.n ?? 0),
    phase: policy.phase,
    weighted: policy.weighted,
    masteryThresholdDays: MASTERY_S_DAYS,
  }

  return {
    scope: 'subject',
    subjectId: id,
    subject: {
      id: subject.id,
      name: subject.name,
      term: subject.term ?? '',
      phase: subject.study_phase ?? 'normal',
    },
    charts: {
      reviewTrend: reviewTrend(db, { subjectId: id }),
      auditMix: auditMix(db, id),
      masteryBuckets: masteryBuckets(db, id),
      chapterMistakes: chapterMistakes(db, id),
      mistakeTypes: mistakeTypes(db, id),
      weightMix: weightMix(db, id, policy.phase),
    },
    eval: evalResult,
    verdict: diagnose(evalResult),
  }
}

/**
 * 跨科总览：每科一行指标 + 全库四张图。
 *
 * @param {any} db
 */
export function statsOverview(db) {
  const now = nowSec()
  const subjects = db.prepare(
    'SELECT id, name, term, study_phase, status FROM subjects ORDER BY id'
  ).all()

  const dueMap = dueBySubject(db, now)
  const mistakeRows = db.prepare(
    'SELECT subject_id AS subjectId, COUNT(*) AS n FROM mistakes GROUP BY subject_id'
  ).all()
  const mistakeMap = new Map(mistakeRows.map((r) => [r.subjectId, Number(r.n)]))
  const lessonRows = db.prepare(`
    SELECT c.subject_id AS subjectId, COUNT(*) AS total,
           SUM(CASE WHEN l.status = 'completed' THEN 1 ELSE 0 END) AS done
      FROM study_lessons l JOIN study_courses c ON c.id = l.course_id
     GROUP BY c.subject_id
  `).all()
  const lessonMap = new Map(lessonRows.map((r) => [r.subjectId, { total: Number(r.total), done: Number(r.done) }]))

  const rows = subjects.map((s) => {
    const counts = cardCounts(db, s.id)
    const policy = phasePolicy(db, s.id)
    const dueAll = dueMap.get(s.id) ?? []
    const due = policy.weighted ? dueAll.filter((r) => inScope(policy, { unitId: r.unitId })).length : dueAll.length
    const lessons = lessonMap.get(s.id) ?? { total: 0, done: 0 }
    return {
      id: s.id,
      name: s.name,
      term: s.term ?? '',
      phase: s.study_phase ?? 'normal',
      status: s.status ?? 'active',
      total: counts.total,
      approved: counts.approved,
      pending: counts.pending,
      rejected: counts.rejected,
      due,
      mastered: counts.mastered,
      masteryRate: counts.approved > 0 ? counts.mastered / counts.approved : null,
      mistakes: mistakeMap.get(s.id) ?? 0,
      lessonTotal: lessons.total,
      lessonDone: lessons.done,
      selfStudyRate: lessons.total > 0 ? lessons.done / lessons.total : null,
    }
  })

  const active = rows.filter((r) => r.status !== 'archived')
  const sum = (key, list = active) => list.reduce((s, r) => s + Number(r[key] ?? 0), 0)
  const approvedTotal = sum('approved')
  const masteredTotal = sum('mastered')

  const aggregate = {
    subjects: active.length,
    total: sum('total'),
    approved: approvedTotal,
    pending: sum('pending'),
    rejected: sum('rejected'),
    due: sum('due'),
    mastered: masteredTotal,
    masteryRate: approvedTotal > 0 ? masteredTotal / approvedTotal : null,
    mistakes: sum('mistakes'),
  }

  return {
    scope: 'all',
    aggregate,
    rows,
    charts: {
      reviewTrend: reviewTrend(db, {}),
      auditMix: auditMix(db, ''),
      masteryBuckets: masteryBuckets(db, ''),
      mistakeTypes: mistakeTypes(db, ''),
      // 总览的第 4 张图是「学科对比」：横向分组条，两条系列是已通过与待审。
      subjectCompare: {
        rows: active.map((r) => ({
          id: r.id,
          label: r.name,
          approved: r.approved,
          pending: r.pending,
          total: r.total,
        })),
        max: active.reduce((m, r) => Math.max(m, r.total), 0),
      },
    },
    verdict: diagnoseOverview(aggregate, active),
  }
}

/**
 * 统一入口：`scope=all` 走总览，`scope=subject` 走单科。
 *
 * @param {any} db
 * @param {{ scope?: 'all'|'subject', subjectId?: string }} opts
 */
export function buildStats(db, opts = {}) {
  const scope = opts.scope === 'subject' ? 'subject' : 'all'
  if (scope === 'subject') return subjectDiagnosis(db, String(opts.subjectId ?? ''))
  return statsOverview(db)
}

/**
 * 单科结论：按优先级挑最该说的一句话，再补两条细节。
 *
 * `headline` 必须由**触发原因**决定，不能最后统一按 `level` 反查——「全部卡
 * 待审」和「到期压力 100%」都是 danger，但把它们说成同一句话，学生看到的
 * 结论就和图对不上了。所以每个分支自己写 headline，`headlineSet` 记录是否
 * 已经说过，后面只补细节不覆盖。
 */
function diagnose(e) {
  const notes = []
  let level = 'ok'
  let headline = ''

  if (e.total === 0) {
    return {
      level: 'info',
      headline: '这一科还没有卡片',
      notes: ['先导入资料并出卡，统计才有意义。'],
    }
  }

  if (e.approved === 0 && e.pending > 0) {
    level = 'danger'
    headline = `${e.pending} 张卡全在待审队列，复习还没开闸`
    notes.push(`全部 ${e.pending} 张卡都在待审队列里，复习队列还没启动。`)
    notes.push('审核通过是进入复习的唯一闸门，先清积压再看掌握率。')
  } else {
    if (e.duePressure !== null && e.duePressure > 0.5) {
      level = 'danger'
      headline = `到期 ${e.due} 张，占已通过卡的 ${pct(e.duePressure)}`
      notes.push(`到期 ${e.due} 张，占已通过卡的 ${pct(e.duePressure)}，今天不清会滚雪球。`)
    } else if (e.due > 0) {
      headline = `到期 ${e.due} 张，节奏正常`
      notes.push(`到期 ${e.due} 张，占已通过卡的 ${pct(e.duePressure)}，节奏正常。`)
    } else {
      headline = '当前没有到期卡'
      notes.push('当前没有到期卡。')
    }
    if (e.auditBacklog !== null && e.auditBacklog > 0.2) {
      if (level === 'ok') {
        level = 'warn'
        headline = `待审占比 ${pct(e.auditBacklog)}，审核欠债偏多`
      }
      notes.push(`待审占比 ${pct(e.auditBacklog)}，审核欠债偏多。`)
    }
    if (e.masteryRate !== null) {
      notes.push(`掌握率 ${pct(e.masteryRate)}（S ≥ ${e.masteryThresholdDays} 天记掌握）。`)
    }
  }

  if (e.mistakeDensity !== null && e.mistakeDensity >= 10) {
    if (level === 'ok') {
      level = 'warn'
      headline = `每 100 张卡有 ${e.mistakeDensity.toFixed(0)} 条错题`
    }
    notes.push(`每 100 张卡有 ${e.mistakeDensity.toFixed(0)} 条错题，错题密度偏高。`)
  }

  if (headline === '') headline = '节奏健康'
  return { level, headline, notes: notes.slice(0, 3) }
}

/** 跨科结论：先看有没有「一张都没审」的科，再看全库到期压力。 */
function diagnoseOverview(agg, rows) {
  const notes = []
  let level = 'ok'

  if (agg.subjects === 0) {
    return { level: 'info', headline: '还没有学科', notes: ['先建一个学科再谈统计。'] }
  }

  const stuck = rows.filter((r) => r.approved === 0 && r.pending > 0)
  if (stuck.length > 0) {
    level = 'danger'
    notes.push(`${stuck.length} 个学科的卡片全部卡在待审：${stuck.map((r) => r.name).join('、')}。`)
  }

  const idle = rows.filter((r) => r.total === 0)
  if (idle.length > 0) {
    notes.push(`${idle.length} 个学科还没有卡片：${idle.map((r) => r.name).join('、')}。`)
  }

  if (agg.approved > 0) {
    notes.push(`全库到期 ${agg.due} 张，已通过 ${agg.approved} 张，掌握率 ${pct(agg.masteryRate)}。`)
  }

  const headline = level === 'danger'
    ? '有学科还没开闸'
    : agg.due > 0
      ? `全库有 ${agg.due} 张卡到期`
      : '全库没有到期卡'

  return { level, headline, notes: notes.slice(0, 3) }
}

function pct(v) {
  if (v === null || v === undefined || Number.isNaN(v)) return '—'
  return `${(v * 100).toFixed(1)}%`
}

/** 本地零点（秒）。 */
function dayStart(ts) {
  const d = new Date(ts * 1000)
  d.setHours(0, 0, 0, 0)
  return d.getTime() / 1000
}
