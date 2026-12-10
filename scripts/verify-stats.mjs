#!/usr/bin/env node
/**
 * verify-stats.mjs — M4.1 验收：跨科总览与单科独立评估仪表盘
 *
 * 覆盖（对应 dsh_selfstudy_v16.md §M4.1 验收「切换学科实时重绘，与 SQLite
 * 聚合一致」）：
 *   ① 单科 `eval` 的每个数都由**另一条等价 SQL** 独立复算并逐项比对
 *   ② 掌握率分母是已通过卡（不是全部卡）；待审卡不稀释掌握率
 *   ③ 到期数走阶段策略：`final` 阶段 `weight=0` 的到期卡被排除，`normal` 阶段计入
 *   ④ 复习趋势只数 `undone=0`；撤销过的评分不出现在任何一天
 *   ⑤ 趋势窗口补齐空白天（14 天必须有 14 个点，缺的补 0）
 *   ⑥ 掌握度五桶边界正确：S=0 / 1 / 7 / 21 / 22 分别落进对应桶
 *   ⑦ 错题类型四类固定顺序、缺类补 0；章节排行按数量降序
 *   ⑧ 审核构成三片之和等于卡总数
 *   ⑨ 跨科总览 `aggregate` 等于各科行求和（不含 archived）
 *   ⑩ 学科对比图的行序与 SQLite 一致；空库不炸
 *   ⑪ 结论（verdict）在四种典型局面上给出对应 level
 *   ⑫ `buildStats` 两种 scope 都能出数，未知学科抛错
 *
 * 用法：node scripts/verify-stats.mjs [--quiet]
 * 退出码：0 全绿 / 1 有失败项
 */

import { mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const QUIET = process.argv.includes('--quiet')

const results = []
const ok = (name, detail = '') => { results.push({ pass: true, name, detail }); if (!QUIET) console.log(`  ✔ ${name}${detail ? ` — ${detail}` : ''}`) }
const bad = (name, detail = '') => { results.push({ pass: false, name, detail }); console.log(`  ✘ ${name}${detail ? ` — ${detail}` : ''}`) }
const section = (title) => { if (!QUIET) console.log(`\n${title}`) }
const eq = (name, got, want, detail = '') => {
  if (JSON.stringify(got) === JSON.stringify(want)) ok(name, detail || `${JSON.stringify(got)}`)
  else bad(name, `期望 ${JSON.stringify(want)}，实际 ${JSON.stringify(got)}${detail ? ` — ${detail}` : ''}`)
}
const near = (name, got, want, eps = 1e-9, detail = '') => {
  if (got === null || got === undefined) return bad(name, `期望 ${want}，实际 ${got}`)
  if (Math.abs(Number(got) - Number(want)) <= eps) ok(name, detail || String(got))
  else bad(name, `期望 ${want}，实际 ${got}${detail ? ` — ${detail}` : ''}`)
}

const stats = await import(pathToFileURL(join(ROOT, 'lib/stats.js')).href)
const { openStudyDb } = await import(pathToFileURL(join(ROOT, 'lib/db.js')).href)

/* ───────────────── 临时库与造数 ───────────────── */
const work = mkdtempSync(join(tmpdir(), 'selfstudy-stats-'))
const dataDir = join(work, 'data')
mkdirSync(dataDir, { recursive: true })
const { db } = openStudyDb(dataDir)

const NOW = Math.floor(Date.now() / 1000)
const DAY = 86400

db.prepare('INSERT INTO subjects (id, name, term, study_phase, status) VALUES (?,?,?,?,?)')
  .run('chem', '有机化学', '2026 秋', 'normal', 'active')
db.prepare('INSERT INTO subjects (id, name, term, study_phase, status) VALUES (?,?,?,?,?)')
  .run('bio', '生物化学', '2026 秋', 'final', 'active')
db.prepare('INSERT INTO subjects (id, name, term, study_phase, status) VALUES (?,?,?,?,?)')
  .run('old', '已归档科', '2025 春', 'normal', 'archived')
db.prepare('INSERT INTO subjects (id, name, term, study_phase, status) VALUES (?,?,?,?,?)')
  .run('empty', '空学科', '2026 秋', 'normal', 'active')

// 资源与单元：`bio` 需要单元才能挂考纲权重。
db.prepare(`INSERT INTO resources (id, subject_id, doc_role, title, source_format, vault_rel_dir, status)
            VALUES (?,?,?,?,?,?,?)`).run('r1', 'bio', 'textbook', '生化上册', 'html', 'bio/r1', 'canonical')
db.prepare(`INSERT INTO resource_units (id, resource_id, seq, unit_type, title, file_rel_path)
            VALUES (?,?,?,?,?,?)`).run('u1', 'r1', 1, 'chapter', '糖类', 'u1.html')
db.prepare(`INSERT INTO resource_units (id, resource_id, seq, unit_type, title, file_rel_path)
            VALUES (?,?,?,?,?,?)`).run('u2', 'r1', 2, 'chapter', '脂类', 'u2.html')
db.prepare(`INSERT INTO resources (id, subject_id, doc_role, title, source_format, vault_rel_dir, status)
            VALUES (?,?,?,?,?,?,?)`).run('r2', 'chem', 'textbook', '有机', 'html', 'chem/r2', 'canonical')
db.prepare(`INSERT INTO resource_units (id, resource_id, seq, unit_type, title, file_rel_path)
            VALUES (?,?,?,?,?,?)`).run('u3', 'r2', 1, 'chapter', '烷烃', 'u3.html')

// `bio` final 阶段考纲：u1 权重 2，u2 权重 0（明确不考）。
db.prepare(`INSERT INTO topic_weights (id, subject_id, phase, unit_id, topic_name, weight, source_type)
            VALUES (?,?,?,?,?,?,?)`).run('w1', 'bio', 'final', 'u1', '糖类', 2, 'manual')
db.prepare(`INSERT INTO topic_weights (id, subject_id, phase, unit_id, topic_name, weight, source_type)
            VALUES (?,?,?,?,?,?,?)`).run('w2', 'bio', 'final', 'u2', '脂类', 0, 'manual')

const CARD_COLS = `id, subj, chap, src, kind, front, back, s, d, due, audit, subject_id, unit_id`
const insCard = db.prepare(`INSERT INTO cards (${CARD_COLS}) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`)
let seq = 0
/** 造一张卡；`s` 是稳定度（天），`due` 是到期时刻（秒）。 */
function card(subjectId, opts = {}) {
  seq += 1
  const id = `c${String(seq).padStart(3, '0')}`
  insCard.run(
    id, subjectId, opts.chap ?? '.', 'src', opts.kind ?? 'fact', `正面 ${id}`, `背面 ${id}`,
    Number(opts.s ?? 0), 5, Number(opts.due ?? NOW - 100), opts.audit ?? 'ok', subjectId,
    opts.unitId ?? '',
  )
  return id
}

// chem：3 张已通过（S=0 / 5 / 30），2 张待审，1 张拒绝。全部到期。
const chemA = card('chem', { s: 0, chap: '烷烃' })
const chemB = card('chem', { s: 5, chap: '烷烃' })
const chemC = card('chem', { s: 30, chap: '烯烃' })
card('chem', { audit: 'pending', chap: '烯烃' })
card('chem', { audit: 'pending', chap: '烯烃' })
card('chem', { audit: 'rejected', chap: '烷烃' })

// bio：u1 上 2 张已通过（到期），u2 上 1 张已通过（到期，但 final 阶段权重 0 应被排除）。
const bioIn1 = card('bio', { s: 22, unitId: 'u1', chap: '糖类' })
const bioIn2 = card('bio', { s: 1, unitId: 'u1', chap: '糖类' })
const bioOut = card('bio', { s: 7, unitId: 'u2', chap: '脂类' })
// bio 还有一张待审，用来验证掌握率分母不含待审。
card('bio', { audit: 'pending', unitId: 'u1', chap: '糖类' })

// 归档科也塞一张卡，验证 aggregate 不把它算进去。
card('old', { s: 30 })

/* 复习日志：今天 3 条、昨天 2 条，另有 1 条撤销、1 条 40 天前（窗口外）。 */
const insLog = db.prepare(
  'INSERT INTO review_log (card_id, grade, elapsed_ms, before_s, after_s, before_d, after_d, ts, undone) VALUES (?,?,?,?,?,?,?,?,?)'
)
const today0 = (() => { const d = new Date(); d.setHours(0, 0, 0, 0); return d.getTime() / 1000 })()
insLog.run(chemA, 1, 3000, 0, 1, 5, 5, today0 + 3600, 0)
insLog.run(chemB, 3, 2000, 5, 12, 5, 5, today0 + 7200, 0)
insLog.run(chemC, 4, 1500, 30, 60, 5, 5, today0 + 9000, 0)
insLog.run(chemA, 2, 4000, 0, 1, 5, 5, today0 - DAY + 3600, 0)
insLog.run(bioIn1, 1, 5000, 22, 30, 5, 5, today0 - DAY + 7200, 0)
// 撤销的一条：必须完全不计入趋势，也不计入「今日已复习」。
insLog.run(chemB, 4, 1000, 12, 40, 5, 5, today0 + 9500, 1)
// 窗口外：40 天前。
insLog.run(chemC, 3, 1000, 60, 80, 5, 5, today0 - 40 * DAY, 0)

/* 错题：chem 三类各若干，bio 一类；外加归档科一条。 */
const insMistake = db.prepare(
  'INSERT INTO mistakes (id, subject_id, chap, stem, err_type, created, updated) VALUES (?,?,?,?,?,?,?)'
)
insMistake.run('m1', 'chem', '烷烃', '题1', '知识缺口', NOW, NOW)
insMistake.run('m2', 'chem', '烷烃', '题2', '知识缺口', NOW, NOW)
insMistake.run('m3', 'chem', '烷烃', '题3', '记忆错误', NOW, NOW)
insMistake.run('m4', 'chem', '烯烃', '题4', '计算失误', NOW, NOW)
insMistake.run('m5', 'bio', '糖类', '题5', '审题失误', NOW, NOW)
insMistake.run('m6', 'old', '旧章', '题6', '知识缺口', NOW, NOW)

/* 课时：chem 3 节完成 2 节。 */
db.prepare(`INSERT INTO study_courses (id, subject_id, title, source_type, depth, syllabus_json)
            VALUES (?,?,?,?,?,?)`).run('co1', 'chem', '有机课', 'topic', 'standard', '[]')
const insLesson = db.prepare(
  'INSERT INTO study_lessons (id, course_id, seq, title, status) VALUES (?,?,?,?,?)'
)
insLesson.run('l1', 'co1', 1, '第一课', 'completed')
insLesson.run('l2', 'co1', 2, '第二课', 'completed')
insLesson.run('l3', 'co1', 3, '第三课', 'pending')

/* ───────────────── ① 单科 eval 与独立 SQL 复算 ───────────────── */
section('① 单科 eval 与独立 SQL 一致')
const chem = stats.subjectDiagnosis(db, 'chem')

const sqlTotal = db.prepare("SELECT COUNT(*) AS n FROM cards WHERE subject_id='chem'").get().n
const sqlApproved = db.prepare("SELECT COUNT(*) AS n FROM cards WHERE subject_id='chem' AND audit='ok'").get().n
const sqlPending = db.prepare("SELECT COUNT(*) AS n FROM cards WHERE subject_id='chem' AND audit='pending'").get().n
const sqlRejected = db.prepare("SELECT COUNT(*) AS n FROM cards WHERE subject_id='chem' AND audit='rejected'").get().n
const sqlMastered = db.prepare("SELECT COUNT(*) AS n FROM cards WHERE subject_id='chem' AND audit='ok' AND s >= 21").get().n

eq('total 与 SQL 一致', chem.eval.total, sqlTotal)
eq('approved 与 SQL 一致', chem.eval.approved, sqlApproved)
eq('pending 与 SQL 一致', chem.eval.pending, sqlPending)
eq('rejected 与 SQL 一致', chem.eval.rejected, sqlRejected)
eq('mastered 与 SQL 一致（S>=21）', chem.eval.mastered, sqlMastered)
eq('total 拆解自洽（approved+pending+rejected）',
  chem.eval.approved + chem.eval.pending + chem.eval.rejected, chem.eval.total)

/* ───────────────── ② 掌握率分母 ───────────────── */
section('② 掌握率分母是已通过卡')
near('masteryRate = mastered/approved', chem.eval.masteryRate, sqlMastered / sqlApproved)
// 若错误地用全部卡做分母：1/6；正确是 1/3。
near('masteryRate 未被待审卡稀释', chem.eval.masteryRate, 1 / 3, 1e-9, '正确 0.3333，错误口径会是 0.1667')
if (Math.abs(chem.eval.masteryRate - 1 / 6) < 1e-9) bad('掌握率没有用全部卡当分母', '实际用了 total 做分母')

/* ───────────────── ③ 阶段策略下的到期数 ───────────────── */
section('③ 到期数走阶段策略')
eq('chem(normal) 到期 = 全部已通过到期卡', chem.eval.due, 3)
const bio = stats.subjectDiagnosis(db, 'bio')
eq('bio(final) 排除 weight=0 的到期卡', bio.eval.due, 2, 'u2 上 1 张 weight=0 不应计入')
eq('bio(final) weighted 生效', bio.eval.weighted, true)
const bioNormal = (() => {
  db.prepare("UPDATE subjects SET study_phase='normal' WHERE id='bio'").run()
  const r = stats.subjectDiagnosis(db, 'bio')
  db.prepare("UPDATE subjects SET study_phase='final' WHERE id='bio'").run()
  return r
})()
eq('bio(normal) 到期 = 3（不按考纲过滤）', bioNormal.eval.due, 3)
eq('bio(normal) weighted=false', bioNormal.eval.weighted, false)

/* ───────────────── ④ 趋势只数 undone=0 ───────────────── */
section('④ 趋势排除撤销与窗口外')
const trend = chem.charts.reviewTrend
eq('chem 14 天趋势总数为 4（今日 3 + 昨日 1）', trend.total, 4)
const sqlTrendTotal = db.prepare(`
  SELECT COUNT(*) AS n FROM review_log r JOIN cards c ON c.id=r.card_id
   WHERE r.undone=0 AND r.ts >= ? AND c.subject_id='chem'
`).get(Date.now() / 1000 - 14 * 86400).n
eq('趋势总数与 SQL 一致', trend.total, sqlTrendTotal)
const todayKey = trend.points[trend.points.length - 1]
eq('今日点数 = 3', todayKey.count, 3)
eq('今日 grade=1 的失误数 = 1', todayKey.lapsed, 1)
const yKey = trend.points[trend.points.length - 2]
eq('昨日点数 = 1', yKey.count, 1)

/* ───────────────── ⑤ 窗口补齐 ───────────────── */
section('⑤ 趋势窗口补齐空白天')
eq('14 天恰好 14 个点', trend.points.length, 14)
eq('空白天补 0（第 1 天）', trend.points[0].count, 0)
eq('点数之和等于 total', trend.points.reduce((s, p) => s + p.count, 0), trend.total)
eq('max 等于最大点', trend.max, Math.max(...trend.points.map((p) => p.count)))
const trend7 = stats.reviewTrend(db, { subjectId: 'chem', days: 7 })
eq('days=7 出 7 个点', trend7.points.length, 7)
const trend60 = stats.reviewTrend(db, { subjectId: 'chem', days: 200 })
eq('days 上限夹到 60', trend60.points.length, 60)

/* ───────────────── ⑥ 掌握度五桶边界 ───────────────── */
section('⑥ 掌握度五桶边界')
const buckets = chem.charts.masteryBuckets
eq('桶数固定 5', buckets.buckets.length, 5)
eq('桶 key 顺序固定', buckets.buckets.map((b) => b.key), ['s0', 's1', 's7', 's21', 's99'])
// chem 已通过：S=0 → s0；S=5 → s7；S=30 → s99。
const bmap = new Map(buckets.buckets.map((b) => [b.key, b.value]))
eq('S=0 落 s0', bmap.get('s0'), 1)
eq('S=5 落 s7', bmap.get('s7'), 1)
eq('S=30 落 s99', bmap.get('s99'), 1)
eq('s1 为空', bmap.get('s1'), 0)
eq('s21 为空', bmap.get('s21'), 0)
eq('桶合计 = 已通过数', buckets.total, sqlApproved)
// 精确边界：单独造 1/7/21/22 四张卡验边界。
db.prepare('INSERT INTO subjects (id, name, term, study_phase, status) VALUES (?,?,?,?,?)')
  .run('edge', '边界科', '', 'normal', 'active')
for (const [s, name] of [[1, 'b1'], [7, 'b7'], [21, 'b21'], [22, 'b22']]) {
  db.prepare(`INSERT INTO cards (id, subj, chap, src, kind, front, back, s, d, due, audit, subject_id)
              VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).run(name, 'edge', '.', 's', 'fact', 'f', 'b', s, 5, 0, 'ok', 'edge')
}
const edge = stats.masteryBuckets(db, 'edge')
const emap = new Map(edge.buckets.map((b) => [b.key, b.value]))
eq('S=1 落 s1', emap.get('s1'), 1)
eq('S=7 落 s7', emap.get('s7'), 1)
eq('S=21 落 s21', emap.get('s21'), 1)
eq('S=22 落 s99', emap.get('s99'), 1)

/* ───────────────── ⑦ 错题类型与章节排行 ───────────────── */
section('⑦ 错题类型固定四类 + 章节排行')
const mtypes = chem.charts.mistakeTypes
eq('错题类型顺序固定', mtypes.types.map((t) => t.key), ['知识缺口', '记忆错误', '计算失误', '审题失误'])
const tmap = new Map(mtypes.types.map((t) => [t.key, t.value]))
eq('知识缺口 = 2', tmap.get('知识缺口'), 2)
eq('记忆错误 = 1', tmap.get('记忆错误'), 1)
eq('计算失误 = 1', tmap.get('计算失误'), 1)
eq('审题失误缺类补 0', tmap.get('审题失误'), 0)
eq('错题合计 = 4', mtypes.total, 4)
const chap = chem.charts.chapterMistakes
eq('章节排行降序', chap.rows.map((r) => r.chap), ['烷烃', '烯烃'])
eq('烷烃 3 条', chap.rows[0].value, 3)
eq('max = 3', chap.max, 3)

/* ───────────────── ⑧ 审核构成 ───────────────── */
section('⑧ 审核构成三片之和 = 卡总数')
const mix = chem.charts.auditMix
eq('三片固定顺序', mix.slices.map((s) => s.key), ['pending', 'ok', 'rejected'])
eq('三片之和 = total', mix.slices.reduce((s, x) => s + x.value, 0), sqlTotal)
eq('mix.total = 卡总数', mix.total, sqlTotal)

/* ───────────────── ⑨ 跨科总览 ───────────────── */
section('⑨ 跨科总览 aggregate')
const ov = stats.statsOverview(db)
const activeRows = ov.rows.filter((r) => r.status !== 'archived')
eq('aggregate.subjects 不含归档', ov.aggregate.subjects, activeRows.length)
eq('aggregate.total = 各科求和', ov.aggregate.total, activeRows.reduce((s, r) => s + r.total, 0))
eq('aggregate.approved = 各科求和', ov.aggregate.approved, activeRows.reduce((s, r) => s + r.approved, 0))
eq('aggregate.pending = 各科求和', ov.aggregate.pending, activeRows.reduce((s, r) => s + r.pending, 0))
eq('aggregate.due = 各科求和', ov.aggregate.due, activeRows.reduce((s, r) => s + r.due, 0))
eq('aggregate.mistakes = 各科求和', ov.aggregate.mistakes, activeRows.reduce((s, r) => s + r.mistakes, 0))
eq('归档科出现在 rows 里但不进 aggregate', ov.rows.some((r) => r.id === 'old'), true)
near('aggregate.masteryRate = 求和后相除', ov.aggregate.masteryRate,
  activeRows.reduce((s, r) => s + r.mastered, 0) / activeRows.reduce((s, r) => s + r.approved, 0))
// 全库 SQL 交叉验算（不含归档）。
const sqlAll = db.prepare(`
  SELECT COUNT(*) AS total,
         SUM(CASE WHEN audit='ok' THEN 1 ELSE 0 END) AS approved,
         SUM(CASE WHEN audit='pending' THEN 1 ELSE 0 END) AS pending
    FROM cards WHERE subject_id IN (SELECT id FROM subjects WHERE status != 'archived')
`).get()
eq('全库 total 与 SQL 一致', ov.aggregate.total, Number(sqlAll.total))
eq('全库 approved 与 SQL 一致', ov.aggregate.approved, Number(sqlAll.approved))
eq('全库 pending 与 SQL 一致', ov.aggregate.pending, Number(sqlAll.pending))

/* ───────────────── ⑩ 学科对比图 ───────────────── */
section('⑩ 学科对比图')
const cmp = ov.charts.subjectCompare
eq('对比图只含活跃学科', cmp.rows.map((r) => r.id), ['bio', 'chem', 'edge', 'empty'])
eq('对比图行序按 id', cmp.rows.map((r) => r.id), [...cmp.rows.map((r) => r.id)].sort())
eq('每行 approved+pending <= total', cmp.rows.every((r) => r.approved + r.pending <= r.total), true)
eq('max 等于最大 total', cmp.max, Math.max(...cmp.rows.map((r) => r.total)))

/* ───────────────── ⑪ 结论 level ───────────────── */
section('⑪ verdict 在四种局面上给对 level')
// chem：3 张已通过卡全部到期 → duePressure=1.0，必然 danger；headline 应说出到期压力。
eq('chem 到期压力 100% → danger', chem.verdict.level, 'danger')
eq('chem headline 说到期压力', /到期 3 张/.test(chem.verdict.headline), true)
eq('chem headline 非空', typeof chem.verdict.headline === 'string' && chem.verdict.headline.length > 0, true)
eq('chem notes 最多 3 条', chem.verdict.notes.length <= 3, true)
// 空学科 → info。
const emptyDiag = stats.subjectDiagnosis(db, 'empty')
eq('空学科 → info', emptyDiag.verdict.level, 'info')
eq('空学科 headline 提到没有卡片', /还没有卡片/.test(emptyDiag.verdict.headline), true)
// 全部待审 → danger。
db.prepare('INSERT INTO subjects (id, name, term, study_phase, status) VALUES (?,?,?,?,?)')
  .run('stuck', '全待审科', '', 'normal', 'active')
db.prepare(`INSERT INTO cards (id, subj, chap, src, kind, front, back, s, d, due, audit, subject_id)
            VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).run('st1', 'stuck', '.', 's', 'fact', 'f', 'b', 0, 5, 0, 'pending', 'stuck')
const stuckDiag = stats.subjectDiagnosis(db, 'stuck')
eq('全待审 → danger', stuckDiag.verdict.level, 'danger')
eq('全待审 headline 提到待审', /待审/.test(stuckDiag.verdict.headline), true)
eq('全待审 headline 不说到期压力', /到期/.test(stuckDiag.verdict.headline), false,
  'headline 必须由触发原因决定，不能按 level 反查')
// 到期压力 > 50% → danger：造一科 4 张已通过、3 张到期。
db.prepare('INSERT INTO subjects (id, name, term, study_phase, status) VALUES (?,?,?,?,?)')
  .run('press', '高压科', '', 'normal', 'active')
for (let i = 0; i < 4; i += 1) {
  db.prepare(`INSERT INTO cards (id, subj, chap, src, kind, front, back, s, d, due, audit, subject_id)
              VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run(`p${i}`, 'press', '.', 's', 'fact', 'f', 'b', 25, 5, i < 3 ? NOW - 10 : NOW + 99999, 'ok', 'press')
}
const pressDiag = stats.subjectDiagnosis(db, 'press')
eq('到期压力 75% → danger', pressDiag.verdict.level, 'danger')
near('duePressure = 0.75', pressDiag.eval.duePressure, 0.75)

/* ───────────────── ⑫ buildStats 与错误处理 ───────────────── */
section('⑫ buildStats 两 scope + 未知学科')
eq('scope=all 出总览', stats.buildStats(db, { scope: 'all' }).scope, 'all')
eq('scope=subject 出单科', stats.buildStats(db, { scope: 'subject', subjectId: 'chem' }).scope, 'subject')
eq('默认 scope 是 all', stats.buildStats(db, {}).scope, 'all')
let threw = ''
try { stats.subjectDiagnosis(db, 'nope') } catch (e) { threw = String(e.message) }
eq('未知学科抛错', /学科不存在/.test(threw), true)
threw = ''
try { stats.subjectDiagnosis(db, '') } catch (e) { threw = String(e.message) }
eq('空 subjectId 抛错', /必填/.test(threw), true)

/* ───────────────── 收尾 ───────────────── */
try { db.close() } catch { /* 已关 */ }
rmSync(work, { recursive: true, force: true })

const failed = results.filter((r) => !r.pass)
console.log(`\n${failed.length === 0 ? '全部通过' : '有失败项'}：${results.length - failed.length}/${results.length}`)
if (failed.length > 0) {
  for (const f of failed) console.log(`  ✘ ${f.name}${f.detail ? ` — ${f.detail}` : ''}`)
  process.exitCode = 1
}
