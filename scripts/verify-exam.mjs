#!/usr/bin/env node
/**
 * verify-exam.mjs — M3.3 验收：按阶段权重 + 错题加权的考前出卷、A4 打印与错题回流
 *
 * 覆盖（对应 dsh_selfstudy_v16.md §M3.3 验收）：
 *   ① 高权重且错题多的章节在蓝图里占比更高（`权重 × (1 + 错题系数)`）
 *   ② 题量守恒：各段题数之和正好等于总题量（最大余数法，不丢不溢）
 *   ③ 权重 0 的章节永不出题；没有卡片的章节不被排进蓝图
 *   ④ 有样卷（`exam_sample`）与无样卷都能成功出卷，样卷只影响题型提示
 *   ⑤ 卷子落库：`study_exams` 一行，`scope_json` / `blueprint_json` 可解析
 *   ⑥ 打印页数据：题号连续、题干/答案/章节/题型齐全，答案与卷面同序
 *   ⑦ 导出：`.tex` 含 ctexart + mhchem 且公式原样、`.md` 带来源脚注
 *   ⑧ 答案页点错题 → 写入 `mistakes`（章节/题干/正解正确），重复点生成两条
 *   ⑨ 蓝图是快照：出卷后加错题不改已出卷子的 `blueprint_json`
 *   ⑩ 越界与非法输入被拒：别人的样卷、非 `exam_sample` 资料、不存在的题号
 *
 * 用法：node scripts/verify-exam.mjs [--quiet]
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

const examLib = await import(pathToFileURL(join(ROOT, 'lib/exam.js')).href)
const minerLib = await import(pathToFileURL(join(ROOT, 'lib/syllabus-miner.js')).href)
const mistakesLib = await import(pathToFileURL(join(ROOT, 'lib/mistakes.js')).href)
const { openStudyDb } = await import(pathToFileURL(join(ROOT, 'lib/db.js')).href)

/* ───────────────── 临时库 ───────────────── */
const work = mkdtempSync(join(tmpdir(), 'selfstudy-exam-'))
const dataDir = join(work, 'data')
mkdirSync(dataDir, { recursive: true })
const { db } = openStudyDb(dataDir)

const SUB = 'chem'
const T = Math.floor(Date.now() / 1000)
db.prepare('INSERT INTO subjects (id, name, term, study_phase, status) VALUES (?,?,?,?,?)')
  .run(SUB, '有机化学', '2026 秋', 'normal', 'active')
db.prepare('INSERT INTO subjects (id, name, term, study_phase, status) VALUES (?,?,?,?,?)')
  .run('other', '别的学科', '2026 秋', 'normal', 'active')

/* 一份课件资源 + 五个章节单元：ch_high 权重 3、ch_mid 权重 2、ch_low 权重 1、ch_skip 权重 0、ch_empty 权重 3 但无卡 */
db.prepare(`INSERT INTO resources (id, subject_id, doc_role, title, source_format, source_path,
  file_hash, file_size, page_offset, vault_rel_dir, status, version, created, updated)
  VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
  .run('res_notes', SUB, 'notes', '全章整理', 'html', 'C:/fixtures/n.html', 'hn', 100, 0, 'notes/res_notes', 'canonical', 1, T, T)

const chapters = [
  ['u_high', '第9章_糖类 · 第9章_批次1', 3],
  ['u_mid', '第3章_蛋白质 · 第3章_批次1', 2],
  ['u_low', '第4章_功能 · 第4章_批次1', 1],
  ['u_skip', '第1章_绪论 · 第1章_批次1', 0],
  ['u_empty', '第7章_酶 · 第7章_批次1', 3],
]
let seq = 1
for (const [id, title] of chapters) {
  db.prepare(`INSERT INTO resource_units (id, resource_id, seq, unit_type, title, file_rel_path,
    page_start, page_end, updated) VALUES (?,?,?,?,?,?,?,?,?)`)
    .run(id, 'res_notes', seq, 'chapter', title, `notes/res_notes/${id}.html`, null, null, T)
  seq += 1
}

const weightRows = [
  ['u_high', '第9章_糖类', 3],
  ['u_mid', '第3章_蛋白质', 2],
  ['u_low', '第4章_功能', 1],
  ['u_skip', '第1章_绪论', 0],
  ['u_empty', '第7章_酶', 3],
]
for (const [unitId, topic, weight] of weightRows) {
  db.prepare(`INSERT INTO topic_weights (id, subject_id, phase, unit_id, topic_name, weight,
    source_type, updated) VALUES (?,?,?,?,?,?,?,?)`)
    .run(`tw_${unitId}`, SUB, 'final', unitId, topic, weight, 'manual', T)
}

/* S3.1：给 `u_high` 挂上真题证据——「机理题」×2、「计算题」×1，exam_score 8。
   蓝图必须把这份题型画像带到章节说明里。 */
db.prepare(`UPDATE topic_weights SET evidence_json = ?, exam_score = ? WHERE id = ?`).run(
  JSON.stringify({
    reason: '真题命中 2 道机理、1 道计算',
    questionTypes: ['机理题', '机理题', '计算题'],
    examHits: 3,
    confidence: 0.9,
  }),
  8,
  'tw_u_high',
)

/* 卡片：每章若干张，覆盖三种 kind */
const CARD_CHAPTERS = {
  '第9章_糖类': { n: 12, kinds: ['def', 'def', 'term', 'fact'] },
  '第3章_蛋白质': { n: 10, kinds: ['def', 'fact', 'qa'] },
  '第4章_功能': { n: 8, kinds: ['fact', 'note'] },
  '第1章_绪论': { n: 6, kinds: ['def'] },
}
let cardSeq = 0
for (const [chap, spec] of Object.entries(CARD_CHAPTERS)) {
  for (let i = 0; i < spec.n; i += 1) {
    cardSeq += 1
    const kind = spec.kinds[i % spec.kinds.length]
    db.prepare(`INSERT INTO cards (id, subj, chap, src, kind, front, back, tag, extra,
      s, d, reps, lapses, state, last, due, last_grade, subject_id, resource_id, unit_id,
      difficulty, tags, audit) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(
        `card_${cardSeq}`, '有机化学', chap, 'fixture', kind,
        `${chap} 第 ${i + 1} 问：这是什么？`,
        `${chap} 第 ${i + 1} 答：结论 + 关键理由，$\\ce{H2O}$。`,
        '', '', 0, 0, 0, 0, 0, 0, T, 0,
        SUB, 'res_notes', '', '2', '', 'ok',
      )
  }
}

/* 样卷资源：一个属于本学科，一个属于别的学科，一个是 notes 冒充 */
db.prepare(`INSERT INTO resources (id, subject_id, doc_role, title, source_format, source_path,
  file_hash, file_size, page_offset, vault_rel_dir, status, version, created, updated)
  VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
  .run('res_sample', SUB, 'exam_sample', '期中题型专练', 'html', 'C:/fixtures/s.html', 'hs', 100, 0, 'exam_sample/res_sample', 'canonical', 1, T, T)
db.prepare(`INSERT INTO resources (id, subject_id, doc_role, title, source_format, source_path,
  file_hash, file_size, page_offset, vault_rel_dir, status, version, created, updated)
  VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
  .run('res_foreign', 'other', 'exam_sample', '别人的样卷', 'html', 'C:/fixtures/o.html', 'ho', 100, 0, 'exam_sample/res_foreign', 'canonical', 1, T, T)
db.prepare(`INSERT INTO resources (id, subject_id, doc_role, title, source_format, source_path,
  file_hash, file_size, page_offset, vault_rel_dir, status, version, created, updated)
  VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
  .run('res_fake', SUB, 'notes', '不是样卷', 'html', 'C:/fixtures/f.html', 'hf', 100, 0, 'notes/res_fake', 'canonical', 1, T, T)

const SAMPLE_HTML = `<html><body>
<h1>有机化学 期中题型专练</h1>
<h2>一、题型结构与考点分布</h2>
<h2>二、单项选择（10 题）</h2>
<h2>三、名词解释（5 题）</h2>
<h2>四、计算题（1 题）</h2>
<h2>五、易错点与考前提醒</h2>
</body></html>`

/* ───────────────── ① 加权 ───────────────── */
section('① 权重 × 错题系数')
{
  // ch_high 权重 3、0 错题 → score 3；给 ch_mid 记 3 道错题 → score 2×2 = 4，反超。
  for (let i = 0; i < 3; i += 1) {
    mistakesLib.createMistake(db, {
      subjectId: SUB, chap: '第3章_蛋白质', stem: `错题 ${i}`, errType: '知识缺口',
    })
  }
  const bp = examLib.buildBlueprint(db, { subjectId: SUB, phase: 'final', total: 20 })
  const byChap = Object.fromEntries(bp.sections.map((s) => [s.chapter, s]))
  const high = byChap['第9章_糖类']
  const mid = byChap['第3章_蛋白质']
  const low = byChap['第4章_功能']

  if (high && mid && high.weight === 3 && mid.weight === 2) ok('章节权重取自单元权重', `high=3 mid=2`)
  else bad('章节权重取自单元权重', JSON.stringify({ high: high?.weight, mid: mid?.weight }))

  if (mid && mid.mistakes === 3 && Math.abs(mid.mistakeFactor - 2) < 1e-6) ok('错题系数：3 道错题 → ×2', `factor=${mid.mistakeFactor}`)
  else bad('错题系数：3 道错题 → ×2', `mistakes=${mid?.mistakes} factor=${mid?.mistakeFactor}`)

  if (mid && high && mid.score > high.score) ok('错题多的低权重章节反超高权重章节', `mid=${mid.score} > high=${high.score}`)
  else bad('错题多的低权重章节反超高权重章节', `mid=${mid?.score} high=${high?.score}`)

  if (mid && high && low && mid.share > low.share && high.share > low.share) {
    ok('占比随 score 单调', `mid=${mid.share} high=${high.share} low=${low.share}`)
  } else bad('占比随 score 单调', JSON.stringify(bp.sections.map((s) => [s.chapter, s.share])))

  if (mid && high && mid.count >= high.count && high.count >= low.count) {
    ok('蓝图题数随 score 单调', `mid=${mid.count} high=${high.count} low=${low.count}`)
  } else bad('蓝图题数随 score 单调', `mid=${mid?.count} high=${high?.count} low=${low?.count}`)

  if (mid && mid.count > 0 && high.count > 0 && low.count > 0) ok('每个可考章节至少 1 题')
  else bad('每个可考章节至少 1 题', `mid=${mid?.count} high=${high?.count} low=${low?.count}`)
}

/* ───────────────── ② 题量守恒 ───────────────── */
section('② 题量守恒')
{
  for (const total of [7, 20, 30]) {
    const bp = examLib.buildBlueprint(db, { subjectId: SUB, phase: 'final', total })
    const placed = bp.sections.reduce((s, x) => s + x.count, 0)
    if (placed === total) ok(`total=${total} 时各段之和正好 ${total}`, `placed=${placed}`)
    else bad(`total=${total} 时各段之和正好 ${total}`, `placed=${placed}`)
  }
  // 题量超过库存卡数时按卡数封顶，并如实报缺口，而不是让卷面出现空题。
  {
    const bp = examLib.buildBlueprint(db, { subjectId: SUB, phase: 'final', total: 40 })
    const placed = bp.sections.reduce((s, x) => s + x.count, 0)
    const stock = Object.values(CARD_CHAPTERS).reduce((s, c) => s + c.n, 0) - CARD_CHAPTERS['第1章_绪论'].n
    if (placed === stock && bp.notice.includes('题量不足')) ok('题量超过库存时按卡数封顶并提示缺口', `${placed}/${bp.total}`)
    else bad('题量超过库存时按卡数封顶并提示缺口', `placed=${placed} stock=${stock} notice=${bp.notice}`)
  }
  // 直接验最大余数法：不整除时也不丢题。
  const rows = [{ share: 0.5, eligible: true }, { share: 0.3, eligible: true }, { share: 0.2, eligible: true }]
  const got = examLib.allocateCounts(rows, 10)
  if (got.reduce((a, b) => a + b, 0) === 10 && got[0] >= got[1] && got[1] >= got[2]) {
    ok('allocateCounts 最大余数法不丢不溢', JSON.stringify(got))
  } else bad('allocateCounts 最大余数法不丢不溢', JSON.stringify(got))
}

/* ───────────────── ③ 权重 0 / 无卡 ───────────────── */
section('③ 权重 0 与无卡章节')
{
  const bp = examLib.buildBlueprint(db, { subjectId: SUB, phase: 'final', total: 20 })
  const byChap = Object.fromEntries(bp.sections.map((s) => [s.chapter, s]))
  const skip = byChap['第1章_绪论']
  const empty = byChap['第7章_酶']
  if (skip && skip.count === 0 && skip.eligible === false) ok('权重 0 的章节不出题', `count=${skip.count}`)
  else bad('权重 0 的章节不出题', JSON.stringify(skip))
  if (empty && empty.count === 0 && empty.eligible === false) ok('没有卡片的章节不出题', `cards=${empty?.cards}`)
  else bad('没有卡片的章节不出题', JSON.stringify(empty))
}

/* ───────────────── ④ 有/无样卷 ───────────────── */
section('④ 有样卷与无样卷')
{
  const noSample = examLib.createExam(db, { subjectId: SUB, phase: 'final', total: 15 })
  if (noSample.ok === true && noSample.exam.paper.includes('模拟卷')) ok('无样卷出卷成功', `题目 ${noSample.blueprint.placed}`)
  else bad('无样卷出卷成功', JSON.stringify(noSample).slice(0, 200))

  const withSample = examLib.createExam(db, {
    subjectId: SUB, phase: 'final', total: 15, sampleResourceId: 'res_sample', sampleHtml: SAMPLE_HTML,
  })
  if (withSample.ok === true) ok('有样卷出卷成功', `题目 ${withSample.blueprint.placed}`)
  else bad('有样卷出卷成功', JSON.stringify(withSample).slice(0, 200))

  const types = withSample.ok ? withSample.blueprint.sampleTypes.map((t) => t.type) : []
  if (types.includes('名词解释') && types.includes('计算')) ok('样卷题型从 <h2> 读出', types.join('/'))
  else bad('样卷题型从 <h2> 读出', JSON.stringify(withSample.blueprint?.sampleTypes))

  const outline = examLib.sampleOutline(SAMPLE_HTML)
  const num = outline.find((t) => t.type === '名词解释')?.count
  if (num === 5) ok('样卷题量从标题括号读出', `名词解释=${num}`)
  else bad('样卷题量从标题括号读出', JSON.stringify(outline))

  if (examLib.sampleOutline('<p>没有标题</p>').length === 0) ok('坏样卷退化为空骨架，不抛错')
  else bad('坏样卷退化为空骨架，不抛错')
}

/* ───────────────── ⑤ 落库 ───────────────── */
section('⑤ 卷子落库')
{
  const list = examLib.listExams(db, { subjectId: SUB })
  if (list.ok && list.exams.length === 2) ok('listExams 返回两份卷子', `n=${list.exams.length}`)
  else bad('listExams 返回两份卷子', `n=${list.exams?.length}`)

  const one = list.exams[0]
  const got = examLib.getExam(db, one.id)
  if (got.ok && got.exam.paper.length > 100 && got.exam.answer.length > 50) ok('getExam 取回正文与答案')
  else bad('getExam 取回正文与答案', `${got.exam?.paper?.length}/${got.exam?.answer?.length}`)

  let parsed = null
  try { parsed = JSON.parse(JSON.stringify(got.exam.blueprint)) } catch { parsed = null }
  if (parsed && Array.isArray(parsed.sections) && Array.isArray(parsed.questions)) ok('blueprint_json 可解析且含 sections/questions')
  else bad('blueprint_json 可解析且含 sections/questions')

  const row = db.prepare('SELECT scope_json, sample_resource_id FROM study_exams WHERE id = ?').get(one.id)
  let scope = null
  try { scope = JSON.parse(row.scope_json) } catch { scope = null }
  if (scope && scope.phase === 'final' && scope.placed === scope.total) ok('scope_json 记录阶段与题量', JSON.stringify(scope).slice(0, 80))
  else bad('scope_json 记录阶段与题量', row.scope_json?.slice(0, 120))
}

/* ───────────────── ⑥ 打印页数据 ───────────────── */
section('⑥ 打印页数据')
{
  const list = examLib.listExams(db, { subjectId: SUB })
  const target = list.exams[0].id
  const printed = examLib.examForPrint(db, target)
  if (printed.ok === true) ok('examForPrint 返回 ok')
  else bad('examForPrint 返回 ok', JSON.stringify(printed).slice(0, 200))

  const qs = printed.questions ?? []
  const nos = qs.map((q) => q.no)
  const contiguous = nos.every((n, i) => n === i + 1)
  if (qs.length > 0 && contiguous) ok('题号连续且从 1 开始', `n=${qs.length}`)
  else bad('题号连续且从 1 开始', JSON.stringify(nos))

  const complete = qs.every((q) => q.stem !== '' && q.answer !== '' && q.chapter !== '' && q.type !== '')
  if (complete) ok('每题都有题干/答案/章节/题型')
  else bad('每题都有题干/答案/章节/题型', JSON.stringify(qs.find((q) => !q.stem || !q.answer || !q.chapter || !q.type)))

  const sectionsSum = (printed.sections ?? []).reduce((s, x) => s + x.count, 0)
  if (sectionsSum >= qs.length) ok('分节题量覆盖卷面题数', `sections=${sectionsSum} questions=${qs.length}`)
  else bad('分节题量覆盖卷面题数', `sections=${sectionsSum} questions=${qs.length}`)

  if (qs.length > 0 && printed.exam.total === qs.length) ok('exam.total 等于题数', `total=${printed.exam.total}`)
  else bad('exam.total 等于题数', `total=${printed.exam?.total} n=${qs.length}`)
}

/* ───────────────── ⑦ 导出 ───────────────── */
section('⑦ .tex / .md 导出')
{
  const list = examLib.listExams(db, { subjectId: SUB })
  const got = examLib.getExam(db, list.exams[0].id)
  const tex = examLib.toLatex(got.exam, 'paper')
  if (tex.includes('\\documentclass') && tex.includes('ctexart') && tex.includes('mhchem')) {
    ok('.tex 头含 ctexart + mhchem')
  } else bad('.tex 头含 ctexart + mhchem', tex.slice(0, 120))

  const ansTex0 = examLib.toLatex(got.exam, 'answer')
  if (ansTex0.includes('\\ce{H2O}')) ok('.tex 保留公式原样（\\ce 未被转义）')
  else bad('.tex 保留公式原样（\\ce 未被转义）', ansTex0.match(/\\ce\{[^}]*\}/)?.[0] ?? '无 \\ce')

  if (tex.includes('\\begin{document}') && tex.includes('\\end{document}')) ok('.tex 有 document 环境')
  else bad('.tex 有 document 环境')

  const ansTex = examLib.toLatex(got.exam, 'answer')
  if (ansTex.includes('答案与解析')) ok('.tex 可导出答案页')
  else bad('.tex 可导出答案页')

  const md = examLib.toMarkdown(got.exam, 'paper')
  if (md.includes('# ') && md.includes('由 dsh-selfstudy 生成')) ok('.md 带来源脚注')
  else bad('.md 带来源脚注', md.slice(-80))

  const escaped = examLib.toLatex({ paper: '100% 的 #1 题 & $x^2$', answer: '', created: 0 }, 'paper')
  if (escaped.includes('100\\%') && escaped.includes('\\#1') && escaped.includes('\\&') && escaped.includes('$x^2$')) {
    ok('.tex 转义普通文本但不动公式')
  } else bad('.tex 转义普通文本但不动公式', escaped.split('\n').filter((l) => l.includes('100')).join('|'))
}

/* ───────────────── ⑧ 错题回流 ───────────────── */
section('⑧ 答案页 → 错题本')
{
  const list = examLib.listExams(db, { subjectId: SUB })
  const examId = list.exams[0].id
  const printed = examLib.examForPrint(db, examId)
  const q = printed.questions[0]
  const before = db.prepare('SELECT COUNT(*) AS n FROM mistakes WHERE subject_id = ?').get(SUB).n

  const res = examLib.addExamMistake(db, { examId, no: q.no, wrongAnswer: '我选了 B', errType: '审题失误' })
  if (res.ok === true && res.id) ok('点错题写入 mistakes', `id=${res.id}`)
  else bad('点错题写入 mistakes', JSON.stringify(res).slice(0, 200))

  const after = db.prepare('SELECT COUNT(*) AS n FROM mistakes WHERE subject_id = ?').get(SUB).n
  if (after === before + 1) ok('错题数 +1', `${before} → ${after}`)
  else bad('错题数 +1', `${before} → ${after}`)

  const row = db.prepare('SELECT * FROM mistakes WHERE id = ?').get(res.id)
  if (row && row.chap === q.chapter && row.err_type === '审题失误') ok('错题章节与错因正确', `${row.chap} / ${row.err_type}`)
  else bad('错题章节与错因正确', JSON.stringify({ chap: row?.chap, err: row?.err_type, want: q.chapter }))

  if (row && row.stem === q.stem && row.correct === q.answer) ok('错题题干/正解取自卡片原文')
  else bad('错题题干/正解取自卡片原文', JSON.stringify({ stem: row?.stem?.slice(0, 30), want: q.stem.slice(0, 30) }))

  const again = examLib.addExamMistake(db, { examId, no: q.no })
  if (again.ok && again.id !== res.id) ok('同一题重复点生成第二条（记「又错一次」）')
  else bad('同一题重复点生成第二条（记「又错一次」）', `${again.id} vs ${res.id}`)

  let threw = false
  try { examLib.addExamMistake(db, { examId, no: 999 }) } catch { threw = true }
  if (threw) ok('不存在的题号被拒')
  else bad('不存在的题号被拒')
}

/* ───────────────── ⑨ 蓝图是快照 ───────────────── */
section('⑨ 蓝图快照')
{
  const list = examLib.listExams(db, { subjectId: SUB })
  const examId = list.exams[list.exams.length - 1].id
  const before = examLib.getExam(db, examId).exam.blueprint
  const beforeMid = before.sections.find((s) => s.chapter === '第3章_蛋白质')

  // 再记 6 道错题，蓝图重算会明显变大，但已出的卷子不该变。
  for (let i = 0; i < 6; i += 1) {
    mistakesLib.createMistake(db, { subjectId: SUB, chap: '第3章_蛋白质', stem: `追加 ${i}`, errType: '记忆错误' })
  }
  const after = examLib.getExam(db, examId).exam.blueprint
  const afterMid = after.sections.find((s) => s.chapter === '第3章_蛋白质')
  if (afterMid && beforeMid && afterMid.mistakes === beforeMid.mistakes && afterMid.count === beforeMid.count) {
    ok('出卷后加错题不改已出卷子', `mistakes ${beforeMid.mistakes} → ${afterMid.mistakes}`)
  } else bad('出卷后加错题不改已出卷子', `${beforeMid?.mistakes} → ${afterMid?.mistakes}`)

  const fresh = examLib.buildBlueprint(db, { subjectId: SUB, phase: 'final', total: before.total })
  const freshMid = fresh.sections.find((s) => s.chapter === '第3章_蛋白质')
  if (freshMid && freshMid.mistakes > beforeMid.mistakes) ok('重新出卷才吃到新错题', `${beforeMid.mistakes} → ${freshMid.mistakes}`)
  else bad('重新出卷才吃到新错题', `${beforeMid?.mistakes} → ${freshMid?.mistakes}`)
}

/* ───────────────── ⑩ 非法输入 ───────────────── */
section('⑩ 非法输入')
{
  const cases = [
    ['别人的样卷被拒', () => examLib.buildBlueprint(db, { subjectId: SUB, phase: 'final', sampleResourceId: 'res_foreign' })],
    ['notes 冒充样卷被拒', () => examLib.buildBlueprint(db, { subjectId: SUB, phase: 'final', sampleResourceId: 'res_fake' })],
    ['不存在的学科被拒', () => examLib.buildBlueprint(db, { subjectId: 'nope', phase: 'final' })],
    ['缺 subjectId 被拒', () => examLib.buildBlueprint(db, { phase: 'final' })],
  ]
  for (const [name, fn] of cases) {
    let threw = false
    try { fn() } catch { threw = true }
    if (threw) ok(name)
    else bad(name)
  }

  const missing = examLib.getExam(db, 'exam/none')
  if (missing.ok === false && missing.code === 'NOT_FOUND') ok('取不存在的卷子返回 NOT_FOUND')
  else bad('取不存在的卷子返回 NOT_FOUND', JSON.stringify(missing))

  // 权重全 0 的学科：蓝图排不出题，createExam 明确失败而不是落一份空卷。
  db.prepare('INSERT INTO subjects (id, name, term, study_phase, status) VALUES (?,?,?,?,?)')
    .run('zero', '全零学科', '2026 秋', 'normal', 'active')
  const emptyExam = examLib.createExam(db, { subjectId: 'zero', phase: 'final', total: 10 })
  if (emptyExam.ok === false && emptyExam.code === 'EMPTY_BLUEPRINT') ok('排不出题时不落空卷', emptyExam.code)
  else bad('排不出题时不落空卷', JSON.stringify(emptyExam).slice(0, 160))

  const n = db.prepare("SELECT COUNT(*) AS n FROM study_exams WHERE subject_id = 'zero'").get().n
  if (n === 0) ok('失败路径没有写库')
  else bad('失败路径没有写库', `n=${n}`)
}

/* ───────────────── ⑪ 真题题型倾斜（S3.1） ───────────────── */
section('⑪ 真题题型倾斜')
{
  const bp = examLib.buildBlueprint(db, { subjectId: SUB, phase: 'final', total: 20 })
  const high = bp.sections.find((s) => s.chapter === '第9章_糖类')
  const mid = bp.sections.find((s) => s.chapter === '第3章_蛋白质')

  if (high && high.examScore === 8 && high.evidences === 1) ok('章节聚合 exam_score 与证据条数', `examScore=${high?.examScore}`)
  else bad('章节聚合 exam_score 与证据条数', JSON.stringify({ examScore: high?.examScore, evidences: high?.evidences }))

  const types = (high?.questionTypes ?? []).map((t) => `${t.type}×${t.count}`)
  if (types.join(',') === '机理题×2,计算题×1') ok('题型频次降序聚合', types.join(','))
  else bad('题型频次降序聚合', types.join(','))

  if (String(high?.promptHint ?? '').includes('机理题') && String(high?.promptHint ?? '').includes('计算题')) {
    ok('章节说明带出高频题型', high.promptHint)
  } else {
    bad('章节说明带出高频题型', String(high?.promptHint))
  }

  const hint = (bp.examHints ?? []).find((h) => h.chapter === '第9章_糖类')
  if (hint && hint.examScore === 8) ok('蓝图汇总 examHints 含该章')
  else bad('蓝图汇总 examHints 含该章', JSON.stringify(bp.examHints))

  // 没有证据的章节不能凭空长题型。
  if ((mid?.questionTypes ?? []).length === 0 && String(mid?.promptHint ?? '') === '' && mid?.examScore === 0) {
    ok('无证据章节不带题型提示')
  } else {
    bad('无证据章节不带题型提示', JSON.stringify({ types: mid?.questionTypes, hint: mid?.promptHint, s: mid?.examScore }))
  }

  // 老公式不动：score 仍然只由权重 × 错题系数决定。
  if (high && Math.abs(high.score - high.weight * high.mistakeFactor) < 1e-9) ok('score 公式未被证据改写')
  else bad('score 公式未被证据改写', String(high?.score))
}

/* ───────────────── 收尾 ───────────────── */
/* ─────────────── ⑫ chapter_hint：课件并入教材章桶 ─────────────── */

section('⑫ chapter_hint 让课件进入蓝图章桶')
{
  db.prepare(`INSERT INTO resources (id, subject_id, doc_role, title, source_format, source_path,
    file_hash, file_size, page_offset, vault_rel_dir, status, version, created, updated)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run('res_deck', SUB, 'slides', '糖类课件', 'md', 'C:/fixtures/deck.md', 'hd', 100, 0, 'slides/res_deck', 'canonical', 1, T, T)
  db.prepare(`INSERT INTO resource_units (id, resource_id, seq, unit_type, title, char_count,
    file_rel_path, page_start, page_end, content_sha256, updated)
    VALUES (?,?,?,?,?,?,?,?,?,?,?)`)
    .run('unit_deck1', 'res_deck', 1, 'chapter', '1、手性', 400, 'slides/res_deck/0001_1、手性.md', 1, 1, 'sha_d1', T)

  const before = examLib.buildBlueprint(db, { subjectId: SUB, phase: 'final', total: 20 })
  const deckBefore = before.sections.find((sec) => sec.units.some((u) => u.id === 'unit_deck1'))
  if (deckBefore && deckBefore.chapter !== '第9章_糖类') {
    ok('未配 hint 时课件不进教材章桶', `落在 ${JSON.stringify(deckBefore.chapter)}`)
  } else bad('未配 hint 时课件不进教材章桶', JSON.stringify(deckBefore?.chapter))

  minerLib.setResourceChapterHint(db, { resourceId: 'res_deck', chapterHint: 'ch09' })
  const after = examLib.buildBlueprint(db, { subjectId: SUB, phase: 'final', total: 20 })
  const deckAfter = after.sections.find((sec) => sec.units.some((u) => u.id === 'unit_deck1'))
  if (deckAfter && deckAfter.chapter === '第9章_糖类') {
    ok('配 hint=ch09 后课件并入「第9章_糖类」桶', `units=${deckAfter.units.length}`)
  } else bad('配 hint=ch09 后课件并入「第9章_糖类」桶', JSON.stringify(deckAfter?.chapter))

  // 章名沿用教材原有后缀：可见行为（章名）不因这次接入而漂移。
  if (examLib.chapterOf('第9章_糖类 · 绪论') === '第9章_糖类') ok('chapterOf 口径未变')
  else bad('chapterOf 口径未变')
}

// Windows 上未关闭的 sqlite 句柄会让临时目录删不掉（EPERM），先关库再清理。
try { db.close() } catch { /* 已关闭 */ }
rmSync(work, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })
console.log('')
const failed = results.filter((r) => !r.pass)
if (failed.length === 0) {
  console.log(`✔ verify-exam：${results.length} 项全部通过`)
  process.exit(0)
}
console.log(`✘ verify-exam：${failed.length} / ${results.length} 项失败`)
for (const f of failed) console.log(`   · ${f.name}${f.detail ? ` — ${f.detail}` : ''}`)
process.exit(1)
