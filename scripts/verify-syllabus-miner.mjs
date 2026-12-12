#!/usr/bin/env node
/**
 * verify-syllabus-miner.mjs — 阶段 S1.2/S1.3 验收：lib/syllabus-miner.js
 *
 * 覆盖（对应 dsh_selfstudy_syllabus_upgrade_plan.md §S1.2 的 DoD）：
 *   ① 资料先验：exam_sample 置顶、显式考纲源（期末复习提纲）压过普通 textbook、
 *      slides 压过 textbook；
 *   ② 章节键归一：第一章/第12章/Chapter 3/绪论/附录 → chNN·ch00·appendix；
 *   ③ 真题反向映射：样卷 3 道题命中正确章节 unitId，题型/分值/原题摘要齐全，
 *      样卷自身不产生权重行；
 *   ④ 正文信号：重点句进 cues、不考句进 skipCues、h2/h3 进 headings；
 *   ⑤ 证据包序列化逐条 ≤ 450 字符；
 *   ⑥ 启发式权重：「不考且无真题」→ 0 档、「真题 ≥ 2」→ 3 档、纯教材 → 1 档、
 *      课件重点 → 2 档；手动行默认保留；
 *   ⑦ 空 search_index.db 优雅降级（不抛、标 degraded + title_fallback）；
 *   ⑧ 200 单元扫描 < 1.5s，且零 LLM/零网络（静态断言）。
 *
 * 用法：node scripts/verify-syllabus-miner.mjs [--quiet]
 * 退出码：0 全绿 / 1 有失败项
 */

import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync, existsSync, copyFileSync } from 'node:fs'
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
const near = (a, b, tol = 1e-9) => Math.abs(Number(a) - Number(b)) <= tol

const miner = await import(pathToFileURL(join(ROOT, 'lib/syllabus-miner.js')).href)
const { openStudyDb, openSearchDb } = await import(pathToFileURL(join(ROOT, 'lib/db.js')).href)
const { buildIndex } = await import(pathToFileURL(join(ROOT, 'lib/search.js')).href)

const work = mkdtempSync(join(tmpdir(), 'selfstudy-miner-'))
const now = Date.now() / 1000

/* ───────────────────────── 夹具 ───────────────────────── */

function makeEnv(tag) {
  const dir = join(work, tag)
  const dataDir = join(dir, 'data')
  const { db } = openStudyDb(dataDir)
  // 金库根必须与 readUnitBody 的约定一致：<dataDir>/vault
  return { dir, dataDir, vaultDir: join(dataDir, 'vault'), db }
}

function addSubject(env, id, name = '有机化学') {
  env.db
    .prepare('INSERT INTO subjects (id, name, term, study_phase, status) VALUES (?,?,?,?,?)')
    .run(id, name, '2026 秋', 'normal', 'active')
}

function addResource(env, { id, subjectId, docRole, title, status = 'canonical', dir }) {
  const vaultRelDir = dir ?? `${docRole}/${id}`
  env.db
    .prepare(
      `INSERT INTO resources (id, subject_id, doc_role, title, source_format, source_path,
        file_hash, file_size, page_offset, vault_rel_dir, status, version, created, updated)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    )
    .run(
      id, subjectId, docRole, title, 'md', `C:/fixtures/${id}.md`,
      `hash-${id}`, 1024, 0, vaultRelDir, status, 1, now, now,
    )
  return vaultRelDir
}

function addUnit(env, { subjectId, resourceId, vaultRelDir, units }) {
  for (const unit of units) {
    const abs = join(env.vaultDir, subjectId, vaultRelDir, 'chapters', unit.file)
    mkdirSync(dirname(abs), { recursive: true })
    writeFileSync(abs, unit.body, 'utf8')
    env.db
      .prepare(
        `INSERT INTO resource_units (id, resource_id, seq, unit_type, title, file_rel_path,
          page_start, page_end, content_sha256, updated)
         VALUES (?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        unit.id, resourceId, unit.seq, unit.type ?? 'chapter', unit.title,
        `${vaultRelDir}/chapters/${unit.file}`, unit.seq, unit.seq, `sha-${unit.id}`, now,
      )
  }
}

function addMistake(env, { id, subjectId, unitId, stem }) {
  env.db
    .prepare(
      `INSERT INTO mistakes (id, subject_id, chap, resource_id, unit_id, stem, wrong_answer,
        correct, err_type, card_id, ai_note, created, updated)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    )
    .run(id, subjectId, 'ch02', null, unitId, stem, 'B', 'A', '知识缺口', null, null, now, now)
}

function addCard(env, { id, subjectId, unitId }) {
  env.db
    .prepare('INSERT INTO cards (id, subject_id, unit_id, front, back) VALUES (?,?,?,?,?)')
    .run(id, subjectId, unitId, '正面', '背面')
}

/* ───────────────────────── 主夹具：4 章教材 + 课件 + 复习提纲 + 样卷 ───────────────────────── */

const env = makeEnv('main')
const SUB = 'chem'
addSubject(env, SUB)

const TEXTBOOK = 'res_textbook'
const tbDir = addResource(env, {
  id: TEXTBOOK, subjectId: SUB, docRole: 'textbook', title: '有机化学（第9版）',
})
addUnit(env, {
  subjectId: SUB, resourceId: TEXTBOOK, vaultRelDir: tbDir,
  units: [
    {
      id: 'u_ch1', seq: 1, title: '第一章 烷烃', file: '0001.md',
      body: [
        '# 第一章 烷烃', '',
        '烷烃的通式是 CnH2n+2，命名遵循 IUPAC 规则。', '',
        '## 1.1 构象分析', '',
        '乙烷的交叉式与重叠式构象可通过纽曼投影式比较。', '',
        '## 1.2 自由基取代', '',
        '卤代反应按链引发、链增长、链终止三步进行，产物选择性由氢的相对活性决定。',
      ].join('\n'),
    },
    {
      id: 'u_ch2', seq: 2, title: '第二章 烯烃', file: '0002.md',
      body: [
        '# 第二章 烯烃', '',
        '烯烃的碳碳双键由 σ 键与 π 键组成。', '',
        '## 2.1 亲电加成', '',
        '亲电加成反应的决速步是碳正离子的生成，区域选择性服从马氏规则。', '',
        '## 2.2 氧化反应', '',
        '高锰酸钾冷溶液氧化生成邻二醇，臭氧化还原水解生成醛或酮。',
      ].join('\n'),
    },
    {
      id: 'u_ch3', seq: 3, title: '第三章 芳香烃', file: '0003.md',
      body: [
        '# 第三章 芳香烃', '',
        '苯的芳香性由休克尔规则判定：平面闭环共轭体系含 4n+2 个 π 电子。', '',
        '## 3.1 亲电取代', '',
        '硝化、卤代、磺化均为亲电取代，取代基的定位效应分邻对位与间位两类。',
      ].join('\n'),
    },
    {
      id: 'u_ch4', seq: 4, title: '第四章 醇酚醚', file: '0004.md',
      body: [
        '# 第四章 醇酚醚', '',
        '醇的酸性弱于酚，酚可与氢氧化钠成盐。', '',
        '## 4.1 氧化反应', '',
        '伯醇氧化成醛，仲醇氧化成酮，叔醇在同样条件下不被氧化。',
      ].join('\n'),
    },
  ],
})

const SLIDES = 'res_slides'
const slDir = addResource(env, {
  id: SLIDES, subjectId: SUB, docRole: 'slides', title: '有机化学课件',
})
addUnit(env, {
  subjectId: SUB, resourceId: SLIDES, vaultRelDir: slDir,
  units: [
    {
      id: 'u_sl1', seq: 1, type: 'slide_deck', title: '第一章 烷烃 · 第1讲', file: 's1.md',
      body: [
        '# 第1讲 烷烃', '',
        '**重点掌握**：自由基取代的链式机理与立体化学。', '',
        '## 1.2 自由基取代', '',
        '常考题型：机理题与排序题。', '',
        '烷烃的构象比较属于易错点，注意重叠式的能量极大值。',
      ].join('\n'),
    },
    {
      id: 'u_sl2', seq: 2, type: 'slide_deck', title: '第三章 芳香烃 · 选学', file: 's2.md',
      body: [
        '# 第2讲 芳香烃（选学）', '',
        '本节不考：分子轨道法的定量推导。', '',
        '## 3.1 亲电取代', '',
        '其余内容为了解。',
      ].join('\n'),
    },
  ],
})

const NOTES = 'res_notes'
const ntDir = addResource(env, {
  id: NOTES, subjectId: SUB, docRole: 'notes', title: '期末复习提纲',
})
addUnit(env, {
  subjectId: SUB, resourceId: NOTES, vaultRelDir: ntDir,
  units: [
    {
      id: 'u_nt1', seq: 1, title: '期末复习提纲 · 必背', file: 'n1.md',
      body: [
        '# 期末复习提纲', '',
        '重点：亲电加成与马氏规则，必考大题。', '',
        '考点覆盖烷烃、烯烃、芳香烃三章。',
      ].join('\n'),
    },
  ],
})

const EXAM = 'res_exam'
const exDir = addResource(env, {
  id: EXAM, subjectId: SUB, docRole: 'exam_sample', title: '有机化学期末样卷（第一套）',
})
addUnit(env, {
  subjectId: SUB, resourceId: EXAM, vaultRelDir: exDir,
  units: [
    {
      id: 'u_ex1', seq: 1, type: 'exam_paper', title: '样卷 · 第一套', file: 'e1.md',
      body: [
        '# 有机化学期末样卷', '',
        '## 选择题', '',
        '1. 下列反应属于自由基取代的是（ ）(2分)', '',
        'A. 甲烷氯代  B. 乙烯加溴  C. 苯硝化  D. 乙醇脱水', '',
        '2. 关于马氏规则的说法正确的是（ ）(2分)', '',
        'A. 亲电加成  B. 亲核取代  C. 消除  D. 重排', '',
        '## 简答题', '',
        '3. 试述烯烃亲电加成的机理，并用马氏规则解释区域选择性。(10分)',
      ].join('\n'),
    },
  ],
})

addMistake(env, { id: 'm1', subjectId: SUB, unitId: 'u_ch2', stem: '马氏规则判断错误' })
addMistake(env, { id: 'm2', subjectId: SUB, unitId: 'u_ch2', stem: '碳正离子稳定性排序错误' })
addCard(env, { id: 'c1', subjectId: SUB, unitId: 'u_ch2' })

/* ───────────────────────── ① 资料先验 ───────────────────────── */

section('① discoverAnchorResources 先验排序')
const anchors = miner.discoverAnchorResources(env.db, SUB)
const byId = new Map(anchors.map((a) => [a.id, a]))

if (anchors[0]?.id === EXAM) ok('样卷（exam_sample）排在最前')
else bad('样卷（exam_sample）排在最前', `实际首位=${anchors[0]?.id}`)

if ((byId.get(NOTES)?.priorityScore ?? 0) > (byId.get(TEXTBOOK)?.priorityScore ?? 0)) {
  ok('显式考纲源（期末复习提纲）压过普通教材',
    `${byId.get(NOTES)?.priorityScore} > ${byId.get(TEXTBOOK)?.priorityScore}`)
} else bad('显式考纲源（期末复习提纲）压过普通教材')

if ((byId.get(SLIDES)?.priorityScore ?? 0) > (byId.get(TEXTBOOK)?.priorityScore ?? 0)) {
  ok('课件（slides）优先于教材', `${byId.get(SLIDES)?.priorityScore} > ${byId.get(TEXTBOOK)?.priorityScore}`)
} else bad('课件（slides）优先于教材')

if (byId.get(NOTES)?.isExplicitOutline === true) ok('期末复习提纲被识别为显式考纲源')
else bad('期末复习提纲被识别为显式考纲源')

if (anchors.every((a) => a.unitCount > 0)) ok('每条资料都带 unitCount')
else bad('每条资料都带 unitCount')

/* ───────────────────────── ② 章节键归一 ───────────────────────── */

section('② extractChapterKey / cnToInt 归一')
const keyCases = [
  ['第一章 烷烃', 'ch01'],
  ['第12章 脂质和生物膜 · 第12章_批次1', 'ch12'],
  ['Chapter 3 芳香烃', 'ch03'],
  ['1.2 自由基取代', 'ch01'],
  ['03_烯烃', 'ch03'],
  ['绪论', 'ch00'],
  ['附录A', 'appendix'],
  ['', 'misc'],
]
let keyOk = true
for (const [input, expected] of keyCases) {
  const got = miner.extractChapterKey(input)
  if (got !== expected) {
    keyOk = false
    bad(`extractChapterKey(${JSON.stringify(input)})`, `期望 ${expected}，得到 ${got}`)
  }
}
if (keyOk) ok(`chapterKey 归一 ${keyCases.length} 例全部正确`)

/* ── ②-b resolveChapterKey 五级兜底（Q1 剩余项） ── */

section('②-b resolveChapterKey 五级兜底与裸数字防护')
const resolveCases = [
  {
    name: '单元标题带章 → unit_title',
    unit: { title: '第3章 烯烃', file_rel_path: 'slides/x/0001_第3章.md' },
    anchor: { title: '某课件', vaultRelDir: 'slides/x' },
    expect: { chapterKey: 'ch03', chapterSource: 'unit_title' },
  },
  {
    name: '节序号标题 → 退到单元路径的父目录',
    unit: { title: '1、概念', file_rel_path: '生物化学/课件/第2章_氨基酸/0001_1、概念.md' },
    anchor: { title: '氨基酸课件', vaultRelDir: '生物化学/课件/第2章_氨基酸' },
    expect: { chapterKey: 'ch02', chapterSource: 'unit_path' },
  },
  {
    name: '标题与路径都无章 → 资源标题兜底',
    unit: { title: '(一) 酶的活力', file_rel_path: 'slides/酶课件/chapters/0003_x.md' },
    anchor: { title: '第9章_酶课件', vaultRelDir: 'slides/酶课件' },
    expect: { chapterKey: 'ch09', chapterSource: 'resource_title' },
  },
  {
    name: '资源目录兜底（末两级目录）',
    unit: { title: '(二) 反应速率', file_rel_path: 'slides/deck/0004_y.md' },
    anchor: { title: '课件', vaultRelDir: '生物化学_上册/第5章_糖代谢' },
    expect: { chapterKey: 'ch05', chapterSource: 'resource_dir' },
  },
  {
    name: '裸数字/年份不抢章 → misc + fallback',
    unit: { title: '1、绪论概览', file_rel_path: '2025/第1部分/0001_1、绪论概览.md' },
    anchor: { title: '2024 综合材料', vaultRelDir: '2025/第1部分' },
    expect: { chapterKey: 'misc', chapterSource: 'fallback' },
  },
  {
    name: '显式章标记在路径里也算（Chapter 12）',
    unit: { title: '小结', file_rel_path: 'deck/Chapter 12/unit10.md' },
    anchor: { title: 'deck' },
    expect: { chapterKey: 'ch12', chapterSource: 'unit_path' },
  },
]
let resolveOk = true
for (const c of resolveCases) {
  const got = miner.resolveChapterKey(c.unit, c.anchor)
  if (got.chapterKey !== c.expect.chapterKey || got.chapterSource !== c.expect.chapterSource) {
    resolveOk = false
    bad(`resolveChapterKey ${c.name}`,
      `期望 ${c.expect.chapterKey}/${c.expect.chapterSource}，得到 ${got.chapterKey}/${got.chapterSource}`)
  }
}
if (resolveOk) ok(`五级兜底 ${resolveCases.length} 例全部正确（含裸数字防护）`)

// 「1、概念」在单元标题层不得被当成第 1 章（顿号是节序号，不是章号）。
if (miner.extractChapterKey('1、概念') !== 'ch01') ok('「1、概念」不再被误判为 ch01')
else bad('「1、概念」不再被误判为 ch01', '仍返回 ch01')

// 严格版不认裸数字，只认显式章标记。
if (miner.extractChapterKeyStrict('2025_生物化学') === 'misc' &&
    miner.extractChapterKeyStrict('第2章_氨基酸') === 'ch02') {
  ok('extractChapterKeyStrict 只认显式章标记')
} else bad('extractChapterKeyStrict 只认显式章标记')

if (miner.cnToInt('十二') === 12 && miner.cnToInt('二十一') === 21 && miner.cnToInt('10') === 10 &&
    miner.cnToInt('十') === 10) ok('cnToInt 覆盖 10/十二/二十一')
else bad('cnToInt 覆盖 10/十二/二十一')

/* ───────────────────────── ③ 建索引 + 真题反向映射 ───────────────────────── */

section('③ mapExamSamplesToUnits 真题反向映射')
const { db: searchDb } = openSearchDb(env.dataDir)
const stats = buildIndex(env.db, searchDb, { dataDir: env.dataDir })
if (stats.docs >= 8) ok('索引建成', `docs=${stats.docs}`)
else bad('索引建成', `docs=${stats.docs}`)

const examMap = miner.mapExamSamplesToUnits(env.db, searchDb, {
  subjectId: SUB, dataDir: env.dataDir,
})
if (examMap instanceof Map) ok('返回 Map<unitId, signals>')
else bad('返回 Map<unitId, signals>')

const h1 = examMap.get('u_ch1')
const h2 = examMap.get('u_ch2')
if (h2 && h2.examHits >= 2) ok('马氏规则两道题都落到 u_ch2', `examHits=${h2.examHits}`)
else bad('马氏规则两道题都落到 u_ch2', `examHits=${h2?.examHits}`)

if (h1 && h1.examHits >= 1) ok('自由基取代题落到 u_ch1', `examHits=${h1.examHits}`)
else bad('自由基取代题落到 u_ch1', `examHits=${h1?.examHits}`)

if (h2?.examTypes.has('简答题')) ok('题型追踪到「简答题」', [...(h2?.examTypes ?? [])].join('/'))
else bad('题型追踪到「简答题」', [...(h2?.examTypes ?? [])].join('/'))

if ((h2?.examScoreSum ?? 0) >= 12) ok('分值累计（2 + 10 分）', `examScoreSum=${h2?.examScoreSum}`)
else bad('分值累计（2 + 10 分）', `examScoreSum=${h2?.examScoreSum}`)

if ((h2?.examSamples.length ?? 0) >= 1 && h2.examSamples.length <= 2) {
  ok('保留原题摘要（≤2 条）', h2.examSamples[0]?.slice(0, 32))
} else bad('保留原题摘要（≤2 条）')

if (!examMap.has('u_ex1')) ok('样卷自身不产生命中行')
else bad('样卷自身不产生命中行')

if (examMap.meta?.engine === 'bm25' && examMap.meta?.degraded === false) {
  ok('有索引时走 BM25', `questions=${examMap.meta.questions}`)
} else bad('有索引时走 BM25', JSON.stringify(examMap.meta))

/* ───────────────────────── ④⑤ 信号扫描与预算 ───────────────────────── */

section('④ mineUnitSignals 正文信号')
const mined = miner.mineUnitSignals(env.db, searchDb, { subjectId: SUB, dataDir: env.dataDir })
const bundleById = new Map(mined.bundles.map((b) => [b.unitId, b]))

if (mined.bundles.length === 7) ok('7 个教材/课件/提纲单元全部产出证据包', `scanned=${mined.bundles.length}`)
else bad('7 个教材/课件/提纲单元全部产出证据包', `scanned=${mined.bundles.length}`)

if (!mined.bundles.some((b) => b.unitId === 'u_ex1' || b.docRole === 'exam_sample')) {
  ok('样卷单元不出现在证据包里')
} else bad('样卷单元不出现在证据包里')

if ((bundleById.get('u_sl1')?.cues ?? []).some((c) => /重点/.test(c))) {
  ok('课件「重点掌握」句进入 cues', bundleById.get('u_sl1').cues[0]?.slice(0, 30))
} else bad('课件「重点掌握」句进入 cues')

if ((bundleById.get('u_sl2')?.skipCues ?? []).some((c) => /不考/.test(c))) {
  ok('「本节不考」进入 skipCues', bundleById.get('u_sl2').skipCues[0]?.slice(0, 24))
} else bad('「本节不考」进入 skipCues')

if ((bundleById.get('u_ch2')?.headings ?? []).length >= 2) {
  ok('headings 抓到小节标题', bundleById.get('u_ch2').headings.join(' | ').slice(0, 60))
} else bad('headings 抓到小节标题')

if (bundleById.get('u_ch2')?.mistakeCount === 2) ok('错题数聚合（u_ch2 = 2）')
else bad('错题数聚合（u_ch2 = 2）', `mistakeCount=${bundleById.get('u_ch2')?.mistakeCount}`)

if (bundleById.get('u_ch2')?.cardCount === 1) ok('卡片数聚合（u_ch2 = 1）')
else bad('卡片数聚合（u_ch2 = 1）', `cardCount=${bundleById.get('u_ch2')?.cardCount}`)

section('⑤ EvidenceBundle ≤ 450 字符')
let over = null
for (const bundle of mined.bundles) {
  const len = JSON.stringify(bundle).length
  if (len > miner.EVIDENCE_BUDGET) over = { unitId: bundle.unitId, len }
}
if (!over) ok('全部证据包序列化 ≤ 450', `max=${Math.max(...mined.bundles.map((b) => JSON.stringify(b).length))}`)
else bad('全部证据包序列化 ≤ 450', `${over.unitId}=${over.len}`)

const longBundle = miner.fitEvidenceBundleBudget({
  unitId: 'u_long', resourceId: 'r', docRole: 'textbook', unitType: 'chapter',
  chapterKey: 'ch01', title: '长'.repeat(80), charCount: 99999,
  headings: Array.from({ length: 8 }, (_, i) => `## 小节标题很长很长很长很长第${i}条`),
  cues: Array.from({ length: 3 }, () => '重点'.repeat(70)),
  skipCues: Array.from({ length: 2 }, () => '不考'.repeat(60)),
  examHits: 3, examTypes: ['机理题', '选择题', '简答题', '计算题'],
  examSamples: ['(10分) ' + '写出下列反应的主产物及机理'.repeat(6)],
  mistakeCount: 3, cardCount: 9, suggestedWeight: 3, confidence: 0.9,
})
if (JSON.stringify(longBundle).length <= miner.EVIDENCE_BUDGET) {
  ok('超长证据包被逐级裁剪到 450 以内', `len=${JSON.stringify(longBundle).length}`)
} else bad('超长证据包被逐级裁剪到 450 以内', `len=${JSON.stringify(longBundle).length}`)
if (longBundle.suggestedWeight === 3 && longBundle.confidence === 0.9) {
  ok('裁剪不丢结论字段（weight/confidence）')
} else bad('裁剪不丢结论字段（weight/confidence）')

if (mined.bundles.every((b) => b.confidence >= 0.1 && b.confidence <= 0.98)) {
  ok('confidence 落在 0.10–0.98')
} else bad('confidence 落在 0.10–0.98')

/* ───────────────────────── ⑥ 启发式权重 ───────────────────────── */

section('⑥ draftWeightsFromSignals 启发式权重')
const rows = miner.draftWeightsFromSignals(mined.bundles, null, { phase: 'final' })
const rowById = new Map(rows.map((r) => [r.unitId, r]))

if (rows.length === mined.bundles.length) ok('每个证据包对应一行草稿', `rows=${rows.length}`)
else bad('每个证据包对应一行草稿', `rows=${rows.length}`)

if (rowById.get('u_sl2')?.weight === 0) ok('「不考」且无真题 → 0 档')
else bad('「不考」且无真题 → 0 档', `weight=${rowById.get('u_sl2')?.weight}`)

if (rowById.get('u_ch2')?.weight === 3) ok('真题 ≥ 2 且有重点句 → 3 档')
else bad('真题 ≥ 2 且有重点句 → 3 档', `weight=${rowById.get('u_ch2')?.weight}`)

if (rowById.get('u_ch4')?.weight === 1) ok('纯教材无考纲线索 → 1 档')
else bad('纯教材无考纲线索 → 1 档', `weight=${rowById.get('u_ch4')?.weight}`)

// 决策树：只有重点句、没有真题命中 → 2 档（用合成证据包直接验，避免被夹具里的真题命中干扰）
const cueOnlyBundle = {
  unitId: 'u_cue_only', resourceId: 'r', docRole: 'textbook', unitType: 'chapter',
  chapterKey: 'ch09', title: '第九章 羧酸', charCount: 600, headings: ['## 9.1 酸性'],
  cues: ['重点：羧酸的酸性比较'], skipCues: [], examHits: 0, examTypes: [],
  examSamples: [], mistakeCount: 0, cardCount: 0,
}
const cueOnlyWeight = miner.computeSuggestedWeight(cueOnlyBundle)
cueOnlyBundle.suggestedWeight = cueOnlyWeight.weight
cueOnlyBundle.conflict = cueOnlyWeight.conflict
const cueOnlyRows = miner.draftWeightsFromSignals([cueOnlyBundle], null, { phase: 'final' })
if (cueOnlyRows[0]?.weight === 2) ok('只有重点句、无真题 → 2 档')
else bad('只有重点句、无真题 → 2 档', `weight=${cueOnlyRows[0]?.weight}`)

if (rows.every((r) => r.sourceType === 'multi_extracted' && r.phase === 'final')) {
  ok('草稿行 sourceType=multi_extracted 且带 phase')
} else bad('草稿行 sourceType=multi_extracted 且带 phase')

const ev = rowById.get('u_ch2')?.evidence
if (ev && ev.examHits >= 2 && Array.isArray(ev.questionTypes) && typeof ev.confidence === 'number') {
  ok('evidence_json 含 reason/questionTypes/examHits/confidence', ev.reason.slice(0, 40))
} else bad('evidence_json 含 reason/questionTypes/examHits/confidence')

const manualRows = miner.draftWeightsFromSignals(
  mined.bundles,
  [{ unitId: 'u_ch4', weight: 3, source_type: 'manual', locked: 1, confidence: 0.99 }],
  { phase: 'final' },
)
const manualRow = manualRows.find((r) => r.unitId === 'u_ch4')
if (manualRow?.weight === 3 && manualRow?.preserved === true) ok('手动/锁定行默认原样保留')
else bad('手动/锁定行默认原样保留', `weight=${manualRow?.weight} preserved=${manualRow?.preserved}`)

const overrideRows = miner.draftWeightsFromSignals(
  mined.bundles,
  [{ unitId: 'u_ch4', weight: 3, source_type: 'manual', locked: 0 }],
  { phase: 'final', allowOverrideManual: true },
)
if (overrideRows.find((r) => r.unitId === 'u_ch4')?.weight === 1) ok('allowOverrideManual 可覆盖手动行')
else bad('allowOverrideManual 可覆盖手动行')

/* ───────────────────────── ⑦ 空索引降级 ───────────────────────── */

section('⑦ 空 search_index.db 优雅降级')
const emptyEnv = makeEnv('empty')
addSubject(emptyEnv, 'bio', '生物化学')
const ebDir = addResource(emptyEnv, {
  id: 'res_tb2', subjectId: 'bio', docRole: 'textbook', title: '生物化学教材',
})
addUnit(emptyEnv, {
  subjectId: 'bio', resourceId: 'res_tb2', vaultRelDir: ebDir,
  units: [{
    id: 'u_bio1', seq: 1, title: '第一章 糖类化学', file: 'b1.md',
    body: '# 第一章 糖类化学\n\n葡萄糖的结构与变旋现象。\n\n## 1.1 单糖\n\n醛糖与酮糖。',
  }],
})
const eeDir = addResource(emptyEnv, {
  id: 'res_ex2', subjectId: 'bio', docRole: 'exam_sample', title: '生化样卷',
})
addUnit(emptyEnv, {
  subjectId: 'bio', resourceId: 'res_ex2', vaultRelDir: eeDir,
  units: [{
    id: 'u_bio2', seq: 1, type: 'exam_paper', title: '样卷', file: 'e.md',
    body: '# 样卷\n\n## 简答题\n\n1. 简述糖类化学中葡萄糖的变旋现象与单糖结构。(8分)',
  }],
})
const { db: emptySearch } = openSearchDb(emptyEnv.dataDir)

let degradeThrew = null
let degradeMap = null
try {
  degradeMap = miner.mapExamSamplesToUnits(emptyEnv.db, emptySearch, {
    subjectId: 'bio', dataDir: emptyEnv.dataDir,
  })
} catch (error) {
  degradeThrew = error
}
if (!degradeThrew) ok('空索引下不抛')
else bad('空索引下不抛', degradeThrew.message)

if (degradeMap?.meta?.degraded === true && degradeMap?.meta?.engine === 'title_fallback') {
  ok('降级标记为 title_fallback', degradeMap.meta.reason.slice(0, 40))
} else bad('降级标记为 title_fallback', JSON.stringify(degradeMap?.meta))

if (degradeMap?.get('u_bio1')?.examHits >= 1) ok('标题兜底仍能命中「糖类化学」章节')
else bad('标题兜底仍能命中「糖类化学」章节', `hits=${degradeMap?.get('u_bio1')?.examHits}`)

let emptyMineThrew = null
let emptyMined = null
try {
  emptyMined = miner.mineUnitSignals(emptyEnv.db, emptySearch, {
    subjectId: 'bio', dataDir: emptyEnv.dataDir,
  })
} catch (error) {
  emptyMineThrew = error
}
if (!emptyMineThrew && emptyMined?.bundles?.length === 1) ok('空索引下 mineUnitSignals 正常出包')
else bad('空索引下 mineUnitSignals 正常出包', emptyMineThrew?.message ?? `bundles=${emptyMined?.bundles?.length}`)

/* ───────────────────────── 异常契约 ───────────────────────── */

section('⑨ 入参契约')
let noDataDir = null
try {
  miner.mineUnitSignals(env.db, searchDb, { subjectId: SUB })
} catch (error) {
  noDataDir = error
}
if (noDataDir instanceof TypeError) ok('缺 dataDir 时抛 TypeError')
else bad('缺 dataDir 时抛 TypeError', noDataDir?.constructor?.name)

/* ───────────────────────── ⑧ 200 单元性能 + 零网络 ───────────────────────── */

section('⑧ 200 单元扫描性能与零依赖')
const perfEnv = makeEnv('perf')
addSubject(perfEnv, 'perf', '性能学科')
const perfDir = addResource(perfEnv, {
  id: 'res_perf', subjectId: 'perf', docRole: 'textbook', title: '性能教材',
})
const perfUnits = []
for (let i = 0; i < 200; i += 1) {
  perfUnits.push({
    id: `u_perf_${i}`, seq: i + 1, title: `第${i + 1}章 单元${i + 1}`, file: `p${i}.md`,
    body: [
      `# 第${i + 1}章 单元${i + 1}`, '',
      `这是第 ${i + 1} 个单元正文，用于性能验证。`, '',
      '## 小节一', '',
      '本节重点掌握的内容包括机理推导与反应条件比较。', '',
      '## 小节二', '',
      '常规叙述段落，用于填充正文长度，确保达到实质内容的阈值。',
    ].join('\n'),
  })
}
addUnit(perfEnv, {
  subjectId: 'perf', resourceId: 'res_perf', vaultRelDir: perfDir, units: perfUnits,
})
const perfStart = Date.now()
const perfMined = miner.mineUnitSignals(perfEnv.db, null, { subjectId: 'perf', dataDir: perfEnv.dataDir })
const perfMs = Date.now() - perfStart
if (perfMined.bundles.length === 200) ok('200 个单元全部出包')
else bad('200 个单元全部出包', `bundles=${perfMined.bundles.length}`)
if (perfMs < 1500) ok('扫描耗时 < 1.5s', `${perfMs}ms`)
else bad('扫描耗时 < 1.5s', `${perfMs}ms`)

const source = readFileSync(join(ROOT, 'lib/syllabus-miner.js'), 'utf8')
if (!/\bfetch\s*\(/.test(source) && !/from '\.\/ai\.js'/.test(source) && !/https?:\/\//.test(source)) {
  ok('源码零网络/零 LLM 依赖')
} else bad('源码零网络/零 LLM 依赖')

/* ─────────────────── ②-c chapter_hint：真源 / 自动匹配 / multi ─────────────────── */

section('②-c chapter_hint 六级兜底与自动匹配')
{
  const env = makeEnv('hint')
  addSubject(env, 'sub_h', '生物化学')

  // 教材：带显式章名的单元（用来建「标准章名」表）
  const tbDir = addResource(env, { id: 'r_tb', subjectId: 'sub_h', docRole: 'textbook', title: '生物化学教材' })
  addUnit(env, {
    subjectId: 'sub_h', resourceId: 'r_tb', vaultRelDir: tbDir,
    units: [
      { id: 'u_tb9', seq: 1, title: '第9章_糖类', file: '0001_第9章_糖类.md', body: '# 糖类\n' + '糖类结构与性质。'.repeat(30) },
      { id: 'u_tb5', seq: 2, title: '第5章_糖代谢', file: '0002_第5章_糖代谢.md', body: '# 糖代谢\n' + '糖代谢通路。'.repeat(30) },
    ],
  })

  // 课件：标题不带章，单元名也是「1、概念」这类节序号
  const slDir = addResource(env, { id: 'r_sl', subjectId: 'sub_h', docRole: 'slides', title: '糖类课件' })
  addUnit(env, {
    subjectId: 'sub_h', resourceId: 'r_sl', vaultRelDir: slDir,
    units: [{ id: 'u_sl1', seq: 1, title: '1、手性', file: '0002_1._手性.md', body: '# 手性\n' + '手性碳与旋光。'.repeat(30) }],
  })

  const anchorOf = (resourceId) =>
    env.db.prepare('SELECT id, title, vault_rel_dir, chapter_hint, chapter_hint_source FROM resources WHERE id = ?').get(resourceId)

  // ① 显式 hint 覆盖 misc
  miner.setResourceChapterHint(env.db, { resourceId: 'r_sl', chapterHint: '第9章' })
  const slAnchor = anchorOf('r_sl')
  // 写入后重取：`setResourceChapterHint` 会同时改 hint 与 source。
  const unitSl = env.db.prepare('SELECT * FROM resource_units WHERE id = ?').get('u_sl1')
  const r1 = miner.resolveChapterKey(unitSl, {
    title: slAnchor.title, vaultRelDir: slAnchor.vault_rel_dir, chapterHint: slAnchor.chapter_hint,
  })
  if (r1.chapterKey === 'ch09' && r1.chapterSource === 'resource_hint') ok('显式 chapter_hint 覆盖 misc', JSON.stringify(r1))
  else bad('显式 chapter_hint 覆盖 misc', JSON.stringify(r1))
  if (slAnchor.chapter_hint_source === 'manual') ok('人工写入标 manual')
  else bad('人工写入标 manual', slAnchor.chapter_hint_source)

  // ② multi 不参与；unit.title 仍最高优
  miner.setResourceChapterHint(env.db, { resourceId: 'r_tb', chapterHint: 'multi' })
  const tbAnchor = anchorOf('r_tb')
  const unitTb5 = env.db.prepare('SELECT * FROM resource_units WHERE id = ?').get('u_tb5')
  const r2 = miner.resolveChapterKey(unitTb5, {
    title: tbAnchor.title, vaultRelDir: tbAnchor.vault_rel_dir, chapterHint: tbAnchor.chapter_hint,
  })
  if (r2.chapterKey === 'ch05' && r2.chapterSource === 'unit_title') ok('multi 资源内 unit.title 仍最高优', JSON.stringify(r2))
  else bad('multi 资源内 unit.title 仍最高优', JSON.stringify(r2))

  const r3 = miner.resolveChapterKey({ title: '1、概念', file_rel_path: 'x/0001_1、概念.md' }, {
    title: tbAnchor.title, chapterHint: 'multi',
  })
  if (r3.chapterKey === 'misc') ok('multi 不被当成某章', JSON.stringify(r3))
  else bad('multi 不被当成某章', JSON.stringify(r3))

  // ③ 自动匹配：离线本地标题匹配 → auto；manual 永不被覆盖
  miner.setResourceChapterHint(env.db, { resourceId: 'r_sl', chapterHint: '' })
  env.db.prepare('UPDATE resources SET chapter_hint = ?, chapter_hint_source = ? WHERE id = ?').run('', '', 'r_sl')
  const sug = miner.suggestResourceChapterHints(env.db, { subjectId: 'sub_h' })
  const slRow = anchorOf('r_sl')
  if (sug.updated.some((u) => u.resourceId === 'r_sl' && u.chapterHint === 'ch09') &&
      slRow.chapter_hint === 'ch09' && slRow.chapter_hint_source === 'auto') {
    ok('离线自动匹配「糖类课件 → ch09」并标 auto')
  } else bad('离线自动匹配「糖类课件 → ch09」并标 auto', JSON.stringify({ sug, hint: slRow.chapter_hint }))

  miner.setResourceChapterHint(env.db, { resourceId: 'r_sl', chapterHint: 'ch05' })
  miner.suggestResourceChapterHints(env.db, { subjectId: 'sub_h' })
  const slRow2 = anchorOf('r_sl')
  if (slRow2.chapter_hint === 'ch05' && slRow2.chapter_hint_source === 'manual') {
    ok('manual 真源不被自动匹配覆盖')
  } else bad('manual 真源不被自动匹配覆盖', JSON.stringify(slRow2))

  if (sug.dryRun === false && sug.llmUsed === false) ok('自动匹配默认离线、非 dryRun')
  else bad('自动匹配默认离线、非 dryRun', JSON.stringify({ dryRun: sug.dryRun, llmUsed: sug.llmUsed }))
  env.db.close()
}

/* ───────────────────────── ⑨ 真库抽检（--real，可选） ───────────────────────── */

if (process.argv.includes('--real')) {
  section('⑨ 真库抽检：章归属覆盖率（--real）')
  const REAL_DIR = process.env.DSH_STUDY_DATA_DIR || 'D:/dsh/selfstudy/data'
  const realStudy = join(REAL_DIR, 'study.db')
  if (!existsSync(realStudy)) {
    ok('真库不存在，跳过抽检', REAL_DIR)
  } else {
    const realWork = mkdtempSync(join(tmpdir(), 'miner-real-'))
    copyFileSync(realStudy, join(realWork, 'study.db'))
    const realIndex = join(REAL_DIR, 'search_index.db')
    if (existsSync(realIndex)) copyFileSync(realIndex, join(realWork, 'search_index.db'))
    const { db: realDb } = openStudyDb(realWork)
    let realSearch = null
    try {
      realSearch = existsSync(realIndex) ? openSearchDb(realWork).db : null
    } catch { realSearch = null }

    const subjectRow = realDb
      .prepare(`SELECT subject_id, COUNT(*) n FROM resources GROUP BY subject_id ORDER BY n DESC LIMIT 1`)
      .get()
    const realSub = String(subjectRow?.subject_id ?? '')
    const mined = miner.mineUnitSignals(realDb, realSearch, { subjectId: realSub, dataDir: REAL_DIR })
    const bundles = mined.bundles
    const slides = bundles.filter((b) => b.docRole === 'slides')
    const sourced = bundles.filter((b) => b.chapterKey !== 'misc' && b.chapterSource && b.chapterSource !== 'fallback')
    const slidesOk = slides.filter((b) => b.chapterKey !== 'misc')
    const ratio = slides.length === 0 ? 0 : slidesOk.length / slides.length
    if (slidesOk.length >= 60 && ratio >= 0.1) {
      ok('课件章归属覆盖达标', `slides ${slides.length}，非 misc ${slidesOk.length}（${(ratio * 100).toFixed(1)}%）`)
    } else {
      bad('课件章归属覆盖达标', `slides ${slides.length}，非 misc ${slidesOk.length}（${(ratio * 100).toFixed(1)}%）`)
    }
    if (sourced.length === bundles.filter((b) => b.chapterKey !== 'misc').length) {
      ok('所有出章单元都带可追溯来源', `${sourced.length} 条`)
    } else bad('所有出章单元都带可追溯来源', '存在 chapterSource 缺失/fallback 的出章单元')

    const sourceKinds = new Set(bundles.map((b) => b.chapterSource).filter(Boolean))
    if (sourceKinds.size >= 2) ok('至少两种章来源被真实使用', [...sourceKinds].join('/'))
    else bad('至少两种章来源被真实使用', [...sourceKinds].join('/'))

    try { realDb.close(); realSearch?.close() } catch { /* ignore */ }
    rmSync(realWork, { recursive: true, force: true })
  }
}

/* ───────────────────────── 收尾 ───────────────────────── */

const passed = results.filter((r) => r.pass).length
const failed = results.length - passed
if (!QUIET) {
  console.log(`\n${failed === 0 ? 'PASS' : 'FAIL'} ${passed} passed, ${failed} failed`)
} else if (failed > 0) {
  for (const r of results.filter((x) => !x.pass)) console.log(`  ✘ ${r.name} ${r.detail}`)
}

try {
  env.db.close()
  searchDb.close()
  emptyEnv.db.close()
  emptySearch.close()
  perfEnv.db.close()
  rmSync(work, { recursive: true, force: true })
} catch {
  /* 清理失败不影响结论 */
}

process.exit(failed === 0 ? 0 : 1)
