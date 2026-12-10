#!/usr/bin/env node
/**
 * 造一个「有数据」的统计演示库，用来肉眼验收 M4.1 的四张图。
 *
 * 真库现在 916 张卡全在 `pending`，图表必然全空——这能证明「没数据时不说谎」，
 * 但证明不了「有数据时画得对」。所以这里单独造一份：
 *
 *   node scripts/make-stats-demo.mjs --out D:/tmp/stats-demo/study.db
 *
 * 生成的数据刻意覆盖图表的每个分支：多种 S 值（五个桶都有）、三种审核态、
 * 近 14 天每天不同的复习量、若干 grade=1（空心圈）、多章错题、多学科对比。
 */

import { mkdirSync, rmSync, existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const args = process.argv.slice(2)
const argOf = (name, fallback) => {
  const i = args.indexOf(name)
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback
}
const OUT = argOf('--out', join(ROOT, '_tmp/stats-demo/study.db'))
mkdirSync(dirname(OUT), { recursive: true })
if (existsSync(OUT)) rmSync(OUT, { force: true })

const { openStudyDb } = await import(pathToFileURL(join(ROOT, 'lib/db.js')).href)
const { db } = openStudyDb(dirname(OUT))

const NOW = Math.floor(Date.now() / 1000)
const DAY = 86400
const today0 = (() => { const d = new Date(); d.setHours(0, 0, 0, 0); return d.getTime() / 1000 })()

const subjects = [
  ['biochem', '生物化学_上册', 'normal', 'active'],
  ['organic', '有机化学_第七版', 'final', 'active'],
  ['marxism', '马克思主义基本原理', 'midterm', 'active'],
  ['physics', '大学物理学_上册', 'normal', 'active'],
  ['calc', '微积分', 'normal', 'active'],
  ['oldsub', '已结课的旧科', 'normal', 'archived'],
]
const insSub = db.prepare('INSERT INTO subjects (id, name, term, study_phase, status) VALUES (?,?,?,?,?)')
for (const [id, name, phase, status] of subjects) insSub.run(id, name, '2026 秋', phase, status)

const insCard = db.prepare(`
  INSERT INTO cards (id, subj, chap, src, kind, front, back, s, d, due, audit, subject_id, unit_id, reps, lapses, state)
  VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
`)
let n = 0
const cards = []
/** 造一张卡并把 id 记下来，后面要给它写复习日志。 */
function card(subjectId, { s = 0, audit = 'ok', chap = '.', due = NOW - 100, unitId = '' } = {}) {
  n += 1
  const id = `d${String(n).padStart(3, '0')}`
  insCard.run(id, subjectId, chap, 'demo', 'qa', `正面 ${id}`, `背面 ${id}`,
    s, 5, due, audit, subjectId, unitId, s > 0 ? 2 : 0, 0, s > 0 ? 2 : 0)
  cards.push({ id, subjectId })
  return id
}

/* biochem：覆盖五个掌握桶 + 待审 + 拒绝 + 到期压力 */
const b0 = card('biochem', { s: 0, chap: '第9章_糖类', due: NOW - 100 })
const b1 = card('biochem', { s: 0.8, chap: '第9章_糖类', due: NOW - 50 })
const b7 = card('biochem', { s: 4, chap: '第2章_脂类', due: NOW + 99999 })
const b21 = card('biochem', { s: 14, chap: '第2章_脂类', due: NOW + 99999 })
const b99a = card('biochem', { s: 30, chap: '第3章_酶', due: NOW + 99999 })
const b99b = card('biochem', { s: 45, chap: '第3章_酶', due: NOW + 99999 })
card('biochem', { audit: 'pending', chap: '第3章_酶' })
card('biochem', { audit: 'pending', chap: '第10章_核酸' })
card('biochem', { audit: 'rejected', chap: '第10章_核酸' })

/* organic：冲刺阶段，带考纲权重（含 weight=0 的排除项） */
db.prepare(`INSERT INTO resources (id, subject_id, doc_role, title, source_format, vault_rel_dir, status)
            VALUES (?,?,?,?,?,?,?)`).run('rorg', 'organic', 'textbook', '有机化学', 'html', 'organic/rorg', 'canonical')
db.prepare(`INSERT INTO resource_units (id, resource_id, seq, unit_type, title, file_rel_path)
            VALUES (?,?,?,?,?,?)`).run('uo1', 'rorg', 1, 'chapter', '烷烃', 'a.html')
db.prepare(`INSERT INTO resource_units (id, resource_id, seq, unit_type, title, file_rel_path)
            VALUES (?,?,?,?,?,?)`).run('uo2', 'rorg', 2, 'chapter', '芳香烃', 'b.html')
db.prepare(`INSERT INTO topic_weights (id, subject_id, phase, unit_id, topic_name, weight, source_type)
            VALUES (?,?,?,?,?,?,?)`).run('tw1', 'organic', 'final', 'uo1', '烷烃', 3, 'manual')
db.prepare(`INSERT INTO topic_weights (id, subject_id, phase, unit_id, topic_name, weight, source_type)
            VALUES (?,?,?,?,?,?,?)`).run('tw2', 'organic', 'final', 'uo2', '芳香烃', 0, 'manual')

const o1 = card('organic', { s: 25, unitId: 'uo1', chap: '烷烃', due: NOW - 200 })
const o2 = card('organic', { s: 8, unitId: 'uo1', chap: '烷烃', due: NOW - 300 })
const o3 = card('organic', { s: 2, unitId: 'uo1', chap: '烷烃', due: NOW - 400 })
card('organic', { s: 40, unitId: 'uo2', chap: '芳香烃', due: NOW - 500 })
card('organic', { audit: 'pending', unitId: 'uo1', chap: '烷烃' })

/* marxism：期中，大量待审（验证 danger 的另一条路径） */
for (let i = 0; i < 6; i += 1) card('marxism', { audit: 'pending', chap: `第${i + 1}章` })
card('marxism', { s: 22, chap: '第1章', due: NOW - 10 })

/* physics：已通过但全部到期 → 到期压力 100% */
for (let i = 0; i < 5; i += 1) card('physics', { s: 3, chap: `第${i + 1}章`, due: NOW - 20 })

/* calc：空学科（一节课都没有卡） */

/* oldsub：归档，但塞卡验证它不进 aggregate */
card('oldsub', { s: 30 })

/* 复习日志：近 14 天，每天不同量，制造可见的折线与若干 grade=1 */
const insLog = db.prepare(`
  INSERT INTO review_log (card_id, grade, elapsed_ms, before_s, after_s, before_d, after_d, ts, undone)
  VALUES (?,?,?,?,?,?,?,?,?)
`)
const plan = [3, 6, 0, 9, 4, 12, 7, 0, 2, 8, 5, 11, 14, 6] // 索引 0 = 13 天前，13 = 今天
const pool = cards.filter((c) => c.subjectId !== 'oldsub')
let k = 0
plan.forEach((count, dayIdx) => {
  const ts = today0 - (plan.length - 1 - dayIdx) * DAY + 3600
  for (let i = 0; i < count; i += 1) {
    const c = pool[k % pool.length]
    k += 1
    // 约 1/4 是「忘了」，让空心圈出现在不同高度上
    const grade = i % 4 === 0 ? 1 : (i % 3 === 0 ? 4 : 3)
    insLog.run(c.id, grade, 4000, 5, 12, 5, 5, ts + i * 60, 0)
  }
})
// 一条撤销的：不应出现在趋势里
insLog.run(pool[0].id, 4, 1000, 5, 30, 5, 5, today0 + 9000, 1)

/* 错题：多章分布，让章节排行有梯度 */
const insMistake = db.prepare(
  'INSERT INTO mistakes (id, subject_id, chap, stem, err_type, created, updated) VALUES (?,?,?,?,?,?,?)'
)
const mistakePlan = [
  ['biochem', '第9章_糖类', '知识缺口', 5],
  ['biochem', '第9章_糖类', '记忆错误', 2],
  ['biochem', '第3章_酶', '计算失误', 3],
  ['biochem', '第2章_脂类', '知识缺口', 2],
  ['biochem', '第10章_核酸', '审题失误', 1],
  ['organic', '烷烃', '知识缺口', 4],
  ['organic', '芳香烃', '记忆错误', 2],
  ['marxism', '第1章', '审题失误', 3],
  ['physics', '第2章', '计算失误', 2],
]
let mi = 0
for (const [sub, chap, type, count] of mistakePlan) {
  for (let i = 0; i < count; i += 1) {
    mi += 1
    insMistake.run(`mk${mi}`, sub, chap, `题干 ${mi}`, type, NOW, NOW)
  }
}

/* 课时：biochem 6 节完成 4 节；organic 3 节完成 1 节 */
const insCourse = db.prepare(
  'INSERT INTO study_courses (id, subject_id, title, source_type, depth, syllabus_json) VALUES (?,?,?,?,?,?)'
)
const insLesson = db.prepare(
  'INSERT INTO study_lessons (id, course_id, seq, title, status) VALUES (?,?,?,?,?)'
)
insCourse.run('cb', 'biochem', '生化精读', 'topic', 'standard', '[]')
for (let i = 0; i < 6; i += 1) insLesson.run(`lb${i}`, 'cb', i + 1, `第 ${i + 1} 课`, i < 4 ? 'completed' : 'pending')
insCourse.run('co', 'organic', '有机精读', 'topic', 'standard', '[]')
for (let i = 0; i < 3; i += 1) insLesson.run(`lo${i}`, 'co', i + 1, `第 ${i + 1} 课`, i < 1 ? 'completed' : 'pending')

db.close()
console.log(`demo db → ${OUT}`)
console.log(`  ${subjects.length} 学科 / ${n} 卡 / ${mi} 错题 / 近 14 天 ${plan.reduce((s, x) => s + x, 0)} 次复习`)
