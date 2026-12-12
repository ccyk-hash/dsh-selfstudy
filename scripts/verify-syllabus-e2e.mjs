#!/usr/bin/env node
/**
 * verify-syllabus-e2e.mjs — 阶段 S4.1 验收：考纲升级的端到端全链路
 *
 * 和 `verify-phase` / `verify-course` / `verify-exam` 的分工：
 *   那三个脚本各自造最小夹具，测单个模块；本脚本只有一个共享临时库，
 *   让 `syllabus-miner → extractTopicWeights → applyWeightDiff` **真实写出**的
 *   `topic_weights` 去驱动 phase / course / exam 三个下游，测的是模块交界处的契约。
 *
 * 覆盖（对应 dsh_selfstudy_syllabus_upgrade_plan.md §S4.1 的 DoD）：
 *   ① 合成语料：72 篇模板生成的 Markdown（10 章教材 + 10 份课件 + 50 条笔记 + 2 份样卷），
 *      合计 4.5 万字符以上，全部写在 mkdtemp 里，零真实 vault、零网络；
 *   ② 离线草案：无 LLM 时 `draftWeightsFromOutline` 能识别真题章（examHits>0 / 2–3 档）
 *      与不考章（0 档）；
 *   ③ Map-Reduce：假模型下 `extractTopicWeights` 拆包 ≥ 6 批且逐批都跑通；
 *   ④ 落库与锁定：`applyWeightDiff` 写入、`locked` 行使重跑变成「保留」；
 *   ⑤ phase：`phasePolicy` 在 final 阶段按 `weight=0` 硬过滤；
 *   ⑥ course：`ensureCourse` 把 weight 3 排成 deep、跳掉 weight 0；
 *   ⑦ exam：`buildBlueprint` 的章节带上真题题型提示；
 *   ⑧ 检索：检索索引能命中合成语料里的核心术语。
 *
 * 用法：node scripts/verify-syllabus-e2e.mjs [--quiet]
 * 退出码：0 全绿 / 1 有失败项
 */

import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const QUIET = process.argv.includes('--quiet')

const results = []
const ok = (name, detail = '') => {
  results.push({ pass: true, name, detail })
  if (!QUIET) console.log(`  ✔ ${name}${detail ? ` — ${detail}` : ''}`)
}
const bad = (name, detail = '') => {
  results.push({ pass: false, name, detail })
  console.log(`  ✘ ${name}${detail ? ` — ${detail}` : ''}`)
}
const section = (title) => {
  if (!QUIET) console.log(`\n${title}`)
}

const started = Date.now()
const miner = await import(pathToFileURL(join(ROOT, 'lib/syllabus-miner.js')).href)
const ai = await import(pathToFileURL(join(ROOT, 'lib/ai.js')).href)
const phaseLib = await import(pathToFileURL(join(ROOT, 'lib/phase.js')).href)
const courseLib = await import(pathToFileURL(join(ROOT, 'lib/course.js')).href)
const examLib = await import(pathToFileURL(join(ROOT, 'lib/exam.js')).href)
const searchLib = await import(pathToFileURL(join(ROOT, 'lib/search.js')).href)
const { openStudyDb, openSearchDb } = await import(pathToFileURL(join(ROOT, 'lib/db.js')).href)

const work = mkdtempSync(join(tmpdir(), 'selfstudy-e2e-'))
const dataDir = join(work, 'data')
const vaultDir = join(dataDir, 'vault')
const now = Date.now() / 1000
const SUB = 'e2e'

/* ───────────────────────── 合成语料（模板生成，绝不复制真实 vault） ───────────────────────── */

const CHAPTERS = [
  ['第1章_缩合反应', '羟醛缩合', '缩合反应'],
  ['第2章_酰胺化学', '酰胺键', '酰胺化'],
  ['第3章_环加成', '狄尔斯-阿尔德反应', '环加成'],
  ['第4章_立体化学', '手性中心', '对映异构'],
  ['第5章_光化学', '激发态', '光化学循环'],
  ['第6章_电化学', '电极电位', '电解'],
  ['第7章_高分子', '聚合度', '加聚反应'],
  ['第8章_天然产物', '萜类', '生物合成'],
  ['第9章_波谱解析', '化学位移', '核磁共振'],
  ['第10章_综合实验', '产率', '柱层析'],
]

/** 一段 600–1000 字符的合成正文；`cues` / `skip` 决定埋哪些线索句。 */
function bodyFor({ head, term, extra, cues = [], skip = [], filler }) {
  const parts = [`# ${head}`, '']
  parts.push(`本章讨论 ${term} 的${extra}。`)
  parts.push('')
  for (const cue of cues) {
    parts.push(`**重点掌握**：${cue}。`, '')
  }
  if (skip.length > 0) {
    for (const s of skip) parts.push(`本章不考：${s}。`, '')
  }
  parts.push(`## 概念`, '', `${term} 的定义与判据。${filler}。`, '')
  parts.push(`## 过程`, '', `${term} 的反应过程包含引发、增长与终止三步，${filler}。`, '')
  parts.push(`## 应用`, '', `${term} 在合成中的用法，${filler}。`, '')
  parts.push(`## 易混淆`, '', `把 ${term} 与相邻概念混淆是最常见的失分点，${filler}。`, '')
  // 补足到 600 字符以上，保证 72 篇总量压过旧的 12,000 字符截断线。
  let text = parts.join('\n')
  const pad = '本节给出一个完整例子：设反应物为 A，产物为 B，平衡常数由自由能差决定。'
  while (text.length < 700) {
    text += `\n\n${pad}${filler}`
  }
  return text
}

const FILLER = '这一段的编排只是为了把篇幅补足到教材真实的密度，不承载额外语义'

const db = openStudyDb(dataDir).db
const insertResource = db.prepare(
  `INSERT INTO resources (id, subject_id, doc_role, title, source_format, source_path,
    file_hash, file_size, page_offset, vault_rel_dir, status, version, created, updated)
   VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
)
const insertUnit = db.prepare(
  `INSERT INTO resource_units (id, resource_id, seq, unit_type, title, file_rel_path,
    page_start, page_end, content_sha256, updated)
   VALUES (?,?,?,?,?,?,?,?,?,?)`,
)

function addResource({ id, docRole, title }) {
  const dir = `${docRole}/${id}`
  insertResource.run(
    id, SUB, docRole, title, 'md', `C:/e2e/${id}.md`,
    `hash-${id}`, 1024, 0, dir, 'canonical', 1, now, now,
  )
  return dir
}

function addUnit({ id, resourceId, dir, seq, title, body, type = 'chapter' }) {
  const rel = `${dir}/chapters/${id}.md`
  const abs = join(vaultDir, SUB, rel)
  mkdirSync(dirname(abs), { recursive: true })
  writeFileSync(abs, body, 'utf8')
  insertUnit.run(id, resourceId, seq, type, title, rel, seq, seq, `sha-${id}`, now)
}

db.prepare('INSERT INTO subjects (id, name, term, study_phase, status) VALUES (?,?,?,?,?)')
  .run(SUB, '合成化学（E2E）', '2026 秋', 'final', 'active')

let totalChars = 0
const docCount = { textbook: 0, slides: 0, notes: 0, exam_sample: 0 }
const chapterUnit = new Map()

// 1) 教材：10 章，一章一个 unit。第 9 章整章声明「不考」。
{
  const id = 'res_e2e_book'
  const dir = addResource({ id, docRole: 'textbook', title: '合成化学（第 1 版）' })
  CHAPTERS.forEach(([head, term, extra], i) => {
    const ch = i + 1
    const skip = ch === 9 ? ['波谱解析的量子力学推导', '二维谱的相位校正'] : []
    const cues = ch === 3 ? ['环加成的轨道对称性'] : []
    const body = bodyFor({ head, term, extra, cues, skip, filler: FILLER })
    totalChars += body.length
    docCount.textbook += 1
    addUnit({ id: `u_b${ch}`, resourceId: id, dir, seq: ch, title: head, body })
    chapterUnit.set(`ch${String(ch).padStart(2, '0')}`, `u_b${ch}`)
  })
}

// 2) 课件：10 份，每份一个 unit，标题与教材同章（章节键能对齐）。
CHAPTERS.forEach(([head, term, extra], i) => {
  const ch = i + 1
  const id = `res_e2e_sl_${ch}`
  const dir = addResource({ id, docRole: 'slides', title: `${head} 课件` })
  const body = bodyFor({
    head: `${head} 课件`,
    term,
    extra,
    cues: ch === 3 ? ['环加成是本章核心考点'] : ch === 6 ? ['能斯特方程的推导'] : [],
    skip: ch === 9 ? ['二维谱'] : [],
    filler: FILLER,
  })
  totalChars += body.length
  docCount.slides += 1
  addUnit({
    id: `u_s${ch}`, resourceId: id, dir, seq: 1, type: 'slide_deck',
    title: `${head} · 课件要点`, body,
  })
})

// 3) 笔记：50 条，按章轮转。
for (let k = 1; k <= 50; k += 1) {
  const ch = ((k - 1) % 10) + 1
  const [head, term, extra] = CHAPTERS[ch - 1]
  const id = `res_e2e_nt_${String(k).padStart(2, '0')}`
  const dir = addResource({ id, docRole: 'notes', title: `${head} 笔记 ${k}` })
  const body = bodyFor({
    head: `${head} 笔记 ${k}`, term, extra,
    cues: k % 7 === 0 ? [`${term} 是必考大题`] : [],
    skip: ch === 9 && k % 5 === 0 ? ['二维谱'] : [],
    filler: FILLER,
  })
  totalChars += body.length
  docCount.notes += 1
  addUnit({
    id: `u_n${String(k).padStart(2, '0')}`, resourceId: id, dir, seq: 1,
    title: `${head} · 笔记 ${k}`, body,
  })
}

// 4) 样卷：2 份，题面点名第 3 章 / 第 5 章的课件单元，制造真题命中。
const EXAM_SPECS = [
  {
    id: 'res_e2e_ex_1',
    title: '期中样卷（第一套）',
    questions: [
      ['简答题', 10, '试述第3章_环加成 课件要点中的轨道对称性判据'],
      ['机理题', 12, '写出第3章_环加成 课件要点里狄尔斯-阿尔德反应的机理'],
      ['计算题', 8, '用第5章_光化学 课件要点说明激发态的寿命估算'],
    ],
  },
  {
    id: 'res_e2e_ex_2',
    title: '期中样卷（第二套）',
    questions: [
      ['选择题', 4, '下列属于第1章_缩合反应 课件要点的是（ ）'],
      ['简答题', 10, '比较第8章_天然产物 课件要点中萜类的生物合成路径'],
    ],
  },
]
EXAM_SPECS.forEach((spec) => {
  const dir = addResource({ id: spec.id, docRole: 'exam_sample', title: spec.title })
  const lines = [`# ${spec.title}`, '']
  for (const [type, score, text] of spec.questions) {
    lines.push(`## ${type}`, '', `1. ${text}（${score}分）`, '')
  }
  const body = lines.join('\n')
  totalChars += body.length
  docCount.exam_sample += 1
  addUnit({
    id: `u_${spec.id}`, resourceId: spec.id, dir, seq: 1, type: 'exam_paper',
    title: `${spec.title} · 第一套`, body,
  })
})

// 5) 抽样错题（exam 蓝图会用到错题系数）。
const insertMistake = db.prepare(
  `INSERT INTO mistakes (id, subject_id, chap, resource_id, unit_id, stem, wrong_answer,
    correct, err_type, card_id, ai_note, created, updated)
   VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
)
for (let i = 0; i < 5; i += 1) {
  insertMistake.run(
    `m_e2e_${i}`, SUB, '第3章_环加成', 'res_e2e_sl_3', 'u_s3',
    `环加成第 ${i} 题判断错误`, 'B', 'A', '知识缺口', null, null, now, now,
  )
}

// 索引先建：真实应用里检索索引本来就常驻，`mineUnitSignals` 靠它做真题反向映射。
const { db: searchDb } = openSearchDb(dataDir)
const indexStats = searchLib.buildIndex(db, searchDb, { dataDir, force: true })

const unitTotal = docCount.textbook + docCount.slides + docCount.notes + docCount.exam_sample
const draftable = unitTotal - docCount.exam_sample // 样卷自己不产生权重行
section('① 合成语料')
if (unitTotal === 72) ok('72 篇合成 Markdown', `教材 ${docCount.textbook} + 课件 ${docCount.slides} + 笔记 ${docCount.notes} + 样卷 ${docCount.exam_sample}`)
else bad('72 篇合成 Markdown', `实际 ${unitTotal}`)
if (totalChars >= 45000) ok('总字符数越过 12,000 截断线', `${totalChars} 字符`)
else bad('总字符数越过 12,000 截断线', `${totalChars} 字符`)
if (dataDir.startsWith(tmpdir())) ok('语料全部落在 mkdtemp', dataDir)
else bad('语料全部落在 mkdtemp', dataDir)

// 章归属：合成语料的资料标题都带「第N章」，所以每一条都必须解析出章，
// 一条 misc 都不该有——这条同时兜住 `chapterSource` 被中间层丢掉的回归。
{
  const mined = miner.mineUnitSignals(db, searchDb, { subjectId: SUB, dataDir })
  const mixed = mined.bundles.filter((b) => b.chapterKey === 'misc' || !b.chapterSource)
  if (mixed.length === 0) ok('72 条 bundle 全部解析出章且带 chapterSource')
  else bad('72 条 bundle 全部解析出章且带 chapterSource', `misc/无来源 ${mixed.length} 条`)

  const examB = mined.bundles.find((b) => b.unitId === 'u_s3')
  if (examB && /^ch\d{2}$/.test(examB.chapterKey) && examB.chapterSource) {
    ok('真题章单元带着可追溯的章来源', `u_s3 → ${examB.chapterKey}/${examB.chapterSource}`)
  } else bad('真题章单元带着可追溯的章来源', JSON.stringify(examB ?? {}).slice(0, 160))
}

/* ───────────────────────── ② 离线草案（无 LLM） ───────────────────────── */

section('② 离线草案：无 LLM 也能分档')
const status = ai.aiStatus({})
if (status.available === false) ok('无 LLM 时 aiStatus 报不可用', status.reason ?? '')
else bad('无 LLM 时 aiStatus 报不可用', JSON.stringify(status))

const offlineExtract = await ai.extractTopicWeights(db, {}, { subjectId: SUB, phase: 'final' })
if (offlineExtract.ok === false && offlineExtract.code === 'AI_UNAVAILABLE') ok('无 LLM 时 extract 直接降级')
else bad('无 LLM 时 extract 直接降级', JSON.stringify(offlineExtract).slice(0, 200))

const drafted = await ai.draftWeightsFromOutline(db, {
  subjectId: SUB, phase: 'final', dataDir, dryRun: true,
})
const draftItems = Array.isArray(drafted?.items) ? drafted.items : []
const byUnit = new Map()
for (const item of draftItems) if (item.unitId) byUnit.set(item.unitId, item)

if (drafted.ok === true && draftItems.length === draftable) ok('离线草案覆盖全部可起草单元', `${draftItems.length} 条（样卷 2 篇除外）`)
else bad('离线草案覆盖全部可起草单元', `ok=${drafted.ok} items=${draftItems.length} 期望=${draftable} reason=${drafted.reason ?? ''}`)

const skipItem = byUnit.get('u_b9')
if (skipItem?.weight === 0) ok('不考章判 0 档', `u_b9 weight=0`)
else bad('不考章判 0 档', JSON.stringify(skipItem ?? null).slice(0, 160))

const examItem = byUnit.get('u_s3')
const examHits = Number(examItem?.evidence?.examHits ?? 0)
if (examHits > 0 && examItem.weight >= 2) ok('真题章带真题证据且 ≥2 档', `u_s3 hits=${examHits} w=${examItem.weight}`)
else bad('真题章带真题证据且 ≥2 档', `u_s3 hits=${examHits} w=${examItem?.weight}`)

const examTypes = examItem?.evidence?.questionTypes ?? []
if (Array.isArray(examTypes) && examTypes.length > 0) ok('真题题型进 evidence', examTypes.join('/'))
else bad('真题题型进 evidence', JSON.stringify(examTypes))

// 第 1 章有配套课件，教材单元按第 6 条规则（课件核心章节）落 2 档。
const plain = byUnit.get('u_b1')
if (plain?.weight === 2) ok('有课件配套的教材单元判 2 档', 'u_b1 weight=2')
else bad('有课件配套的教材单元判 2 档', `u_b1 weight=${plain?.weight}`)

// 第 7 条规则（只有教材、无任何线索）用一个纯函数用例单测，夹具里没有这种单元。
const bareWeight = miner.computeSuggestedWeight({ title: '第X章 孤立章节', cues: [], skipCues: [], examHits: 0 })
if (bareWeight.weight === 1) ok('无线索教材单元判 1 档（规则 7）', 'weight=1')
else bad('无线索教材单元判 1 档（规则 7）', `weight=${bareWeight.weight}`)

const dist = {}
for (const item of draftItems) dist[item.weight] = (dist[item.weight] ?? 0) + 1
if (Object.keys(dist).length >= 3) ok('三档都有分布', JSON.stringify(dist))
else bad('三档都有分布', JSON.stringify(dist))

/* ───────────────────────── ③ Map-Reduce 拆包 ───────────────────────── */

section('③ 假模型下的 Map-Reduce')
const mapPrompts = []
function mapLlm(items) {
  return {
    stream(options) {
      mapPrompts.push(String(options.prompt))
      return (async function* () {
        yield { type: 'text-delta', text: JSON.stringify(items) }
        yield { type: 'finish', reason: 'stop' }
      })()
    },
    resolveModelInfo: async () => ({ reasoning: { efforts: ['minimal', 'high'] } }),
  }
}
const fakeScope = (services) => ({ get: (name) => services[name], ...services })
const llm = mapLlm([
  { topic: '环加成的轨道对称性', weight: 3 },
  { topic: '光化学循环', weight: 2 },
])
const scope = fakeScope({ llm, agentDefaultModel: { currentSelection: () => ({ provider: 'local', model: 'e2e' }) } })

const extracted = await ai.extractTopicWeights(db, scope, {
  subjectId: SUB, phase: 'final', dataDir, dryRun: true,
})
if (extracted.ok === true) ok('extract 跑通', `mode=${extracted.mode}`)
else bad('extract 跑通', JSON.stringify(extracted).slice(0, 200))

if (extracted?.mode === 'signals') ok('走信号模式（不是大纲模式）', extracted.mode)
else bad('走信号模式（不是大纲模式）', String(extracted?.mode))

if (Number(extracted?.batchesTotal) >= 6) ok('拆包 ≥ 6 批', `total=${extracted.batchesTotal}`)
else bad('拆包 ≥ 6 批', `total=${extracted?.batchesTotal}`)
if (Number(extracted?.batchesRun) === Number(extracted?.batchesTotal) && Number(extracted?.batchesTotal) > 0) {
  ok('每批都跑完', `${extracted.batchesRun}/${extracted.batchesTotal}`)
} else bad('每批都跑完', `${extracted?.batchesRun}/${extracted?.batchesTotal}`)
if (extracted?.items?.length === 2 && extracted.written === 0) ok('dryRun 不写库', `items=${extracted.items.length}`)
else bad('dryRun 不写库', `items=${extracted?.items?.length} written=${extracted?.written}`)

const rowsAfterDry = ai.listTopicWeights(db, { subjectId: SUB, phase: 'final' })
if (rowsAfterDry.length === 0) ok('dryRun 后库里仍是 0 行')
else bad('dryRun 后库里仍是 0 行', `${rowsAfterDry.length} 行`)

/* ───────────────────────── ④ 落库 / 锁定 ───────────────────────── */

section('④ 落库与锁定')
const written = await ai.draftWeightsFromOutline(db, { subjectId: SUB, phase: 'final', dataDir })
if (written.ok === true && written.written === draftable) ok('离线草案落库', `写入 ${written.written} 条`)
else bad('离线草案落库', JSON.stringify(written).slice(0, 200))

const rows = ai.listTopicWeights(db, { subjectId: SUB, phase: 'final' })
if (rows.length === draftable) ok('落库后行数正确', `${rows.length} 行`)
else bad('落库后行数正确', `${rows.length} 行`)

const locked = ai.lockTopicWeight(db, { id: rows.find((r) => r.unitId === 'u_s3').id, locked: true })
if (locked.ok === true) ok('锁定一条权重')
else bad('锁定一条权重', JSON.stringify(locked).slice(0, 160))

const lockedBefore = ai.listTopicWeights(db, { subjectId: SUB, phase: 'final' })
  .find((r) => r.unitId === 'u_s3')
await ai.draftWeightsFromOutline(db, { subjectId: SUB, phase: 'final', dataDir, allowOverrideManual: false })
const lockedAfter = ai.listTopicWeights(db, { subjectId: SUB, phase: 'final' })
  .find((r) => r.unitId === 'u_s3')
if (Boolean(lockedAfter?.locked) === true && lockedAfter.weight === lockedBefore.weight) {
  ok('重跑不动锁定行', `u_s3 仍 locked=1、weight=${lockedAfter.weight}`)
} else bad('重跑不动锁定行', JSON.stringify(lockedAfter ?? null).slice(0, 200))

const diff = ai.computeWeightDiff(db, {
  subjectId: SUB, phase: 'final',
  items: [{ topic: '环加成的轨道对称性', weight: 3, unitId: 'u_s3' }],
  allowOverrideManual: false,
})
const keptLocked = (diff.rows ?? []).filter((r) => r.action === 'keptManual' || r.status === 'locked' || r.locked === true)
if (keptLocked.length === 1) ok('diff 把锁定行标成保留', JSON.stringify(keptLocked[0]).slice(0, 120))
else bad('diff 把锁定行标成保留', JSON.stringify(diff.rows ?? []).slice(0, 200))

/* ───────────────────────── ⑤ phase 联动 ───────────────────────── */

section('⑤ phase：weight=0 不进复习队列')
const phase = phaseLib.readPhase(db, SUB)
if (phase === 'final') ok('学科阶段读成 final', phase)
else bad('学科阶段读成 final', phase)

const policy = phaseLib.phasePolicy(db, SUB)
if (policy.weighted === true && policy.weightRows === draftable) ok('final 阶段启用加权', `weightRows=${policy.weightRows}`)
else bad('final 阶段启用加权', `weighted=${policy.weighted} rows=${policy.weightRows}`)

const zeroCard = { unitId: 'u_b9' }
const threeCard = { unitId: 'u_s3' }
if (phaseLib.inScope(policy, zeroCard) === false) ok('weight=0 的卡片被硬过滤')
else bad('weight=0 的卡片被硬过滤')
if (phaseLib.inScope(policy, threeCard) === true && policy.weightOfCard(threeCard) === 3) ok('weight=3 的卡片进入队列', 'weight=3')
else bad('weight=3 的卡片进入队列', String(policy.weightOfCard(threeCard)))

const sorted = phaseLib.sortForPhase(policy, [{ unitId: 'u_s3' }, { unitId: 'u_b1' }])
if (sorted[0]?.unitId === 'u_s3') ok('排序把高权重排前面', sorted.map((c) => c.unitId).join(','))
else bad('排序把高权重排前面', sorted.map((c) => c.unitId).join(','))

/* ───────────────────────── ⑥ course 联动 ───────────────────────── */

section('⑥ course：重点深挖、不考跳过')
const course = courseLib.ensureCourse(db, { subjectId: SUB, phase: 'final' })
if (course.ok === true) ok('建课成功', `lessons=${course.lessons}`)
else bad('建课成功', JSON.stringify(course).slice(0, 200))

// 教材第 9 章与课件第 9 章都声明了「本章不考」→ 两章 0 档，课节数 = 72 - 2。
if (course.lessons === unitTotal - 2) ok('不考单元没进课节', `${course.lessons} = ${unitTotal} - 2`)
else bad('不考单元没进课节', `${course.lessons} vs ${unitTotal - 2}`)

if ((course.skipped ?? []).some((s) => s.unitId === 'u_b9')) ok('skipped 里含不考单元')
else bad('skipped 里含不考单元', JSON.stringify(course.skipped ?? []).slice(0, 160))

const deep = (course.units ?? []).find((u) => u.unitId === 'u_s3')
if (deep?.depth === 'deep') ok('weight=3 排成 deep', deep.depth)
else bad('weight=3 排成 deep', JSON.stringify(deep ?? null).slice(0, 160))

// 深度映射必须与 course.js 的 DEPTH_BY_WEIGHT 完全一致，否则「星数」和「深度」会打架。
const depthMismatch = (course.units ?? []).filter(
  (u) => u.depth !== courseLib.DEPTH_BY_WEIGHT[u.weight],
)
if (depthMismatch.length === 0) ok('课节深度与权重档位一致', `${course.units.length} 节`)
else bad('课节深度与权重档位一致', JSON.stringify(depthMismatch.slice(0, 2)))

/* ───────────────────────── ⑦ exam 联动 ───────────────────────── */

section('⑦ exam：真题题型进蓝图')
const blueprint = examLib.buildBlueprint(db, { subjectId: SUB, phase: 'final', total: 35 })
if (Array.isArray(blueprint?.sections) && blueprint.sections.length > 0) ok('蓝图出了章节', `${blueprint.sections.length} 章`)
else bad('蓝图出了章节', JSON.stringify(blueprint).slice(0, 200))

const hint = (blueprint.examHints ?? []).find((h) => String(h.chapter).startsWith('第3章'))
if (hint && String(hint.hint ?? '').length > 0) ok('真题章带出卷提示', String(hint.hint).slice(0, 60))
else bad('真题章带出卷提示', JSON.stringify(blueprint.examHints ?? []).slice(0, 200))

const sec03 = (blueprint.sections ?? []).find((s) => String(s.chapter ?? '').startsWith('第3章'))
const sec03Types = (sec03?.questionTypes ?? []).map((t) => String(t?.type ?? t))
if (sec03Types.length > 0) ok('章节带真题题型', sec03Types.join('/'))
else bad('章节带真题题型', JSON.stringify(sec03 ?? null).slice(0, 200))

// 不考章的 weight=0 单元不该被当成主力章节拉满题量。
const zeroSection = (blueprint.sections ?? []).find((s) => String(s.chapter ?? '').startsWith('第9章'))
const zeroCount = Number(zeroSection?.count ?? 0)
if (zeroSection === undefined || zeroCount === 0) ok('不考章不出题', zeroSection ? `count=${zeroCount}` : '未成章')
else bad('不考章不出题', `count=${zeroCount}`)

/* ───────────────────────── ⑧ 检索 ───────────────────────── */

section('⑧ 检索索引命中合成术语')
if (indexStats.docs === unitTotal) ok('索引覆盖全部单元', `docs=${indexStats.docs}`)
else bad('索引覆盖全部单元', `docs=${indexStats.docs}`)

const found = searchLib.searchDocs(searchDb, { query: '缩合反应', limit: 20 })
const hit = (found.hits ?? []).find((h) => h.unitId === 'u_b1' || h.unitId === 'u_s1')
if (hit) ok('核心术语可检索', `${hit.unitId} ${String(hit.title).slice(0, 20)}`)
else bad('核心术语可检索', JSON.stringify(found).slice(0, 200))

const examFound = searchLib.searchDocs(searchDb, { query: '狄尔斯-阿尔德反应', limit: 50 })
if ((examFound.hits ?? []).some((h) => h.unitId === 'u_s3')) ok('真题相关术语可检索', 'u_s3 命中')
else bad('真题相关术语可检索', JSON.stringify(examFound).slice(0, 200))

/* ───────────────────────── 汇总 ───────────────────────── */

const elapsed = Date.now() - started
const failed = results.filter((r) => r.pass === false)
try { searchDb.close() } catch { /* 关不掉不影响结论 */ }
try { db.close() } catch { /* 同上 */ }
rmSync(work, { recursive: true, force: true })

if (failed.length === 0) {
  console.log(`\n✔ verify-syllabus-e2e：${results.length} 项全部通过（${elapsed} ms）`)
  process.exit(0)
}
console.log(`\n✘ verify-syllabus-e2e：${failed.length}/${results.length} 项失败（${elapsed} ms）`)
for (const f of failed) console.log(`   · ${f.name} — ${f.detail}`)
process.exit(1)
