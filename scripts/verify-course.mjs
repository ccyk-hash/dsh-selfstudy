#!/usr/bin/env node
/**
 * verify-course.mjs — M2.3 验收：自学闭环（树 → 讲义 → 出卡 → 费曼）
 *
 * 覆盖（对应 dsh_selfstudy_v16.md §M2.3 验收）：
 *   ① 树按阶段权重着色：`weight=0` 标跳过、`weight=3` 标深挖；`archived` 默认隐藏
 *   ② `ensureCourse` 幂等：`weight=0` 的单元不建课节，重复调用不重复建
 *   ③ `teachLesson` 无模型时退回原文摘录讲义（`source:'excerpt'`），有内容时命中缓存
 *   ④ `weight=3` 出卡落在 6–8 张，`weight=1` 落在 1–2 张，全部 `audit='pending'`
 *   ⑤ 越界张数只重试一次，仍越界则如实落库并标 `inBand:false`
 *   ⑥ 出卡重复执行不产生重复行（同 unit + 同正面）
 *   ⑦ A 审核 → 卡片 `audit='ok'` 且 `due<=now`，立刻进入复习队列，首轮评分写 `review_log`
 *   ⑧ 无模型下：手动出卡可用、费曼退化为自评（`mode:'self'`）、讲义仍可读
 *   ⑨ `???` 追讲在无模型时返回失败值而不是抛错
 *   ⑩ `completeLesson` 落 `status='completed'`，树上的课节状态跟着变
 *
 * 用法：node scripts/verify-course.mjs [--quiet]
 * 退出码：0 全绿 / 1 有失败项
 */

import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const QUIET = process.argv.includes('--quiet')

const results = []
const ok = (name, detail = '') => { results.push({ pass: true, name, detail }); if (!QUIET) console.log(`  ✔ ${name}${detail ? ` — ${detail}` : ''}`) }
const bad = (name, detail = '') => { results.push({ pass: false, name, detail }); console.log(`  ✘ ${name}${detail ? ` — ${detail}` : ''}`) }
const section = (title) => { if (!QUIET) console.log(`\n${title}`) }

const course = await import(pathToFileURL(join(ROOT, 'lib/course.js')).href)
const study = await import(pathToFileURL(join(ROOT, 'lib/study.js')).href)
const ai = await import(pathToFileURL(join(ROOT, 'lib/ai.js')).href)
const { openStudyDb } = await import(pathToFileURL(join(ROOT, 'lib/db.js')).href)

/* ───────────────── 临时库 + 假金库 ───────────────── */
const work = mkdtempSync(join(tmpdir(), 'selfstudy-course-'))
const vaultRoot = join(work, 'vault')
mkdirSync(vaultRoot, { recursive: true })
const { db } = openStudyDb(join(work, 'data'))

const SUB = 'chem'
db.prepare('INSERT INTO subjects (id, name, term, study_phase, status) VALUES (?,?,?,?,?)')
  .run(SUB, '有机化学', '2026 秋', 'normal', 'active')

const T = Date.now() / 1000

/** 三个单元：跳过 / 速览 / 深挖，外加一份 archived 资料用来验证默认过滤。 */
function seed() {
  const dir = join(vaultRoot, SUB, 'slides', 'res_slides_1', 'chapters')
  mkdirSync(dir, { recursive: true })
  const units = [
    ['u_skip', 1, '绪论（不考）', '0001_intro.md', '# 绪论\n\n本课程的历史沿革，考试不涉及。\n'],
    ['u_skim', 2, '第一章 烷烃', '0002_alkane.md', [
      '# 第一章 烷烃', '',
      '## 1.1 同分异构', '', '碳骨架异构与构象异构。', '',
      '## 1.2 自由基取代', '', '卤代反应的链引发、链增长、链终止。', '',
    ].join('\n')],
    ['u_deep', 3, '第二章 烯烃', '0003_alkene.md', [
      '# 第二章 烯烃', '',
      '## 2.1 亲电加成', '', '马氏规则与碳正离子稳定性。', '',
      '## 2.2 氧化反应', '', '高锰酸钾氧化与臭氧化。', '',
      '## 2.3 聚合', '', '自由基聚合与配位聚合的差别。', '',
    ].join('\n')],
  ]
  db.prepare(`
    INSERT INTO resources (id, subject_id, doc_role, title, source_format, source_path,
      file_hash, file_size, page_offset, vault_rel_dir, status, version, created, updated)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)
  `).run('res_slides_1', SUB, 'slides', '有机化学课件', 'pdf_mineru', 'C:/fixtures/slides.pdf',
    'hash-slides-1', 1024, 0, 'slides/res_slides_1', 'canonical', 1, T, T)

  for (const [id, seq, title, file, body] of units) {
    writeFileSync(join(dir, file), body, 'utf8')
    db.prepare(`
      INSERT INTO resource_units (id, resource_id, seq, unit_type, title, file_rel_path, page_start, page_end, updated)
      VALUES (?,?,?,?,?,?,?,?,?)
    `).run(id, 'res_slides_1', seq, 'slide_deck', title, `slides/res_slides_1/chapters/${file}`, seq, seq, T)
  }

  // 归档资料：默认不进树
  db.prepare(`
    INSERT INTO resources (id, subject_id, doc_role, title, source_format, source_path,
      file_hash, file_size, page_offset, vault_rel_dir, status, version, created, updated)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)
  `).run('res_old', SUB, 'slides', '旧版课件', 'pdf_mineru', 'C:/fixtures/old.pdf',
    'hash-old', 512, 0, 'slides/res_old', 'archived', 1, T, T)
  db.prepare(`
    INSERT INTO resource_units (id, resource_id, seq, unit_type, title, file_rel_path, page_start, page_end, updated)
    VALUES (?,?,?,?,?,?,?,?,?)
  `).run('u_old', 'res_old', 1, 'slide_deck', '旧章节', 'slides/res_old/chapters/0001.md', 1, 1, T)

  // 阶段权重：final 阶段 —— 绪论 0、烷烃 1、烯烃 3
  ai.upsertTopicWeights(db, {
    subjectId: SUB, phase: 'final', sourceType: 'manual',
    items: [
      { topic: '绪论', weight: 0, unitId: 'u_skip' },
      { topic: '烷烃', weight: 1, unitId: 'u_skim' },
      { topic: '烯烃', weight: 3, unitId: 'u_deep' },
    ],
  })
}

/* ───────────────── 假 llm ───────────────── */
/** 回固定文本的 stub；`chunks` 决定 delta 序列。 */
function fakeLlm(chunks, opts = {}) {
  return {
    stream(options) {
      fakeLlm.lastOptions = options
      fakeLlm.calls = (fakeLlm.calls ?? 0) + 1
      return (async function* () {
        for (const chunk of chunks) yield chunk
      })()
    },
    resolveModelInfo: async () => opts.modelInfo ?? { reasoning: { efforts: ['minimal', 'high'] } },
  }
}

/** 顺序回多个答复的 stub：用来验证「越界只重试一次」。 */
function fakeLlmSequence(answers) {
  let i = 0
  return {
    stream(options) {
      fakeLlmSequence.lastOptions = options
      const text = answers[Math.min(i, answers.length - 1)]
      i += 1
      fakeLlmSequence.calls = i
      return (async function* () {
        yield { type: 'text-delta', text }
      })()
    },
    resolveModelInfo: async () => ({ reasoning: { efforts: ['minimal'] } }),
  }
}

const fakeScope = (services) => ({ get: (name) => services[name], ...services })
/** 各节之间传递课节 id（模块命名空间不可写，故用本地对象）。 */
const ids = { deep: '', skim: '' }
const aiScope = (llm) => fakeScope({
  llm,
  agentDefaultModel: { currentSelection: () => ({ provider: 'fake', model: 'stub', reasoningEffort: 'minimal' }) },
})
const OFFLINE = fakeScope({})

/** 造 N 张卡的模型答复。 */
// `tag` 让不同课节的夹具正面互不相同——入库门禁按
// `(subject, front, back)` 全局判重（runbook 4.3 第②条），共用一套正面会被判重。
function cardsAnswer(n, tag = '') {
  const label = tag ? `${tag} ` : ''
  const rows = Array.from({ length: n }, (_, i) => ({
    front: `问题 ${label}${i + 1}：这一节的第 ${i + 1} 个考点是什么？`,
    back: `答案 ${label}${i + 1}：因为 A 所以 B，注意 C。`,
    kind: 'qa',
    difficulty: 2,
  }))
  return JSON.stringify(rows)
}

function promptOf(options) {
  return String(options?.messages?.[0]?.content?.[0]?.text ?? '')
}

/* ───────────────── ① 树 ───────────────── */
section('① 自学树按权重着色')
{
  seed()
  const tree = course.buildStudyTree(db, { subjectId: SUB, phase: 'final' })
  if (tree.ok === true && tree.weighted === true) ok('final 阶段带权重', `${tree.resources.length} 份资料`)
  else bad('final 阶段带权重', JSON.stringify({ ok: tree.ok, weighted: tree.weighted }))

  if (tree.resources.length === 1 && tree.resources[0].id === 'res_slides_1') ok('archived 资料默认隐藏')
  else bad('archived 资料默认隐藏', tree.resources.map((r) => r.id).join(','))

  const withArchived = course.buildStudyTree(db, { subjectId: SUB, phase: 'final', includeArchived: true })
  if (withArchived.resources.length === 2) ok('includeArchived 时可见归档')
  else bad('includeArchived 时可见归档', `${withArchived.resources.length}`)

  const units = tree.resources[0].units
  const skip = units.find((u) => u.id === 'u_skip')
  const skim = units.find((u) => u.id === 'u_skim')
  const deep = units.find((u) => u.id === 'u_deep')
  if (skip?.weight === 0 && skip.depth === null) ok('绪论 0 档且无深度', '跳过')
  else bad('绪论 0 档且无深度', JSON.stringify({ w: skip?.weight, d: skip?.depth }))
  if (skim?.weight === 1 && skim.depth === 'skim') ok('烷烃 1 档 → 速览')
  else bad('烷烃 1 档 → 速览', JSON.stringify({ w: skim?.weight, d: skim?.depth }))
  if (deep?.weight === 3 && deep.depth === 'deep') ok('烯烃 3 档 → 深挖')
  else bad('烯烃 3 档 → 深挖', JSON.stringify({ w: deep?.weight, d: deep?.depth }))
  if (tree.totals.skipped === 1 && tree.totals.deep === 1) ok('汇总计数正确', JSON.stringify(tree.totals))
  else bad('汇总计数正确', JSON.stringify(tree.totals))

  const normal = course.buildStudyTree(db, { subjectId: SUB, phase: 'normal' })
  if (normal.weighted === false && normal.resources[0].units.every((u) => u.weight === 2)) {
    ok('非考试阶段全部按 2 档')
  } else bad('非考试阶段全部按 2 档', JSON.stringify(normal.resources[0]?.units?.map((u) => u.weight)))
}

/* ───────────────── ② 建课幂等 ───────────────── */
section('② ensureCourse 幂等且跳过 0 档')
{
  const first = course.ensureCourse(db, { subjectId: SUB, phase: 'final' })
  if (first.ok === true && first.lessons === 2 && first.skipped.length === 1) {
    ok('建课 2 节、跳过 1 个 0 档单元', `course=${first.courseId}`)
  } else bad('建课 2 节、跳过 1 个 0 档单元', JSON.stringify(first))

  const second = course.ensureCourse(db, { subjectId: SUB, phase: 'final' })
  if (second.ok === true && second.courseId === first.courseId && second.lessons === 2) {
    ok('重复建课复用同一课程，不重复建节')
  } else bad('重复建课复用同一课程，不重复建节', JSON.stringify(second))

  const rows = db.prepare('SELECT COUNT(*) AS n FROM study_lessons WHERE course_id = ?').get(first.courseId)
  if (Number(rows.n) === 2) ok('库里确实只有 2 条课节')
  else bad('库里确实只有 2 条课节', `${rows.n}`)

  const noSubject = course.ensureCourse(db, { subjectId: 'nope', phase: 'final' })
  if (noSubject.ok === false && noSubject.code === 'NO_SUBJECT') ok('学科不存在时返回失败值而非抛错', noSubject.reason)
  else bad('学科不存在时返回失败值而非抛错', JSON.stringify(noSubject))

  db.prepare('INSERT INTO subjects (id, name, term, study_phase, status) VALUES (?,?,?,?,?)')
    .run('empty', '空学科', '2026 秋', 'final', 'active')
  const noUnits = course.ensureCourse(db, { subjectId: 'empty', phase: 'final' })
  if (noUnits.ok === false && noUnits.code === 'NO_UNITS') ok('无资料时返回 NO_UNITS 值而非抛错', noUnits.reason)
  else bad('无资料时返回 NO_UNITS 值而非抛错', JSON.stringify(noUnits))

  const list = course.listCourse(db, { subjectId: SUB, phase: 'final' })
  if (list.ok === true && list.lessons.length === 2 && list.lessons.every((l) => l.hasContent === false)) {
    ok('课程列表带课节，初始无讲义')
  } else bad('课程列表带课节，初始无讲义', JSON.stringify(list.lessons?.map((l) => l.hasContent)))

  const deepLesson = list.lessons.find((l) => l.unitId === 'u_deep')
  const skimLesson = list.lessons.find((l) => l.unitId === 'u_skim')
  ids.deep = deepLesson?.id ?? ''
  ids.skim = skimLesson?.id ?? ''
}

/* ───────────────── ③ 无模型讲义 ───────────────── */
section('③ 无模型退回原文摘录')
{
  const excerpt = await course.teachLesson(db, OFFLINE, { lessonId: ids.deep, vaultRoot })
  if (excerpt.ok === true && excerpt.source === 'excerpt' && excerpt.lesson.content.includes('马氏规则')) {
    ok('无模型写原文摘录讲义', `${excerpt.lesson.content.length} 字`)
  } else bad('无模型写原文摘录讲义', JSON.stringify({ ok: excerpt.ok, source: excerpt.source }))

  const cached = await course.teachLesson(db, OFFLINE, { lessonId: ids.deep, vaultRoot })
  if (cached.ok === true && cached.source === 'cache') ok('已有讲义时命中缓存，不重复生成')
  else bad('已有讲义时命中缓存，不重复生成', JSON.stringify(cached))

  const noText = await course.teachLesson(db, OFFLINE, { lessonId: ids.skim, vaultRoot: join(work, 'nowhere') })
  if (noText.ok === false && noText.code === 'AI_UNAVAILABLE') ok('无模型且读不到原文时返回失败值', noText.reason)
  else bad('无模型且读不到原文时返回失败值', JSON.stringify(noText))
}

/* ───────────────── ③b HTML 单元先落成纯文本 ───────────────── */
section('③b HTML 单元摘录不含标签与 CSS')
{
  // 真实库里绝大多数单元是 HTML；若直接把源码当讲义，学生看到的是
  // `<!DOCTYPE html>` 与整段 CSS。这里用同一份 HTML 造一个新单元来钉住行为。
  const html = [
    '<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8">',
    '<title>第二章 烯烃</title>',
    '<style>body{font-family:"宋体",serif;line-height:1.78;color:#1a1a1a}</style>',
    '</head><body>',
    '<h1>第二章 烯烃</h1>',
    '<p>马氏规则：亲电加成时氢加在含氢较多的碳上。</p>',
    '<script>console.log("不该出现在讲义里")</script>',
    '<p>碳正离子越稳定，反应越容易发生。</p>',
    '</body></html>',
  ].join('\n')
  const HTML_SUB = 'chem-html'
  db.prepare('INSERT INTO subjects (id, name, term, study_phase, status) VALUES (?,?,?,?,?)')
    .run(HTML_SUB, '烯烃笔记学科', '2026 秋', 'final', 'active')
  const dir = join(vaultRoot, HTML_SUB, 'notes', 'res_html_1', 'chapters')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, '0001_alkene.html'), html, 'utf8')
  db.prepare(`
    INSERT INTO resources (id, subject_id, doc_role, title, source_format, source_path,
      file_hash, file_size, page_offset, vault_rel_dir, status, version, created, updated)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)
  `).run('res_html_1', HTML_SUB, 'notes', '烯烃笔记（HTML）', 'html', 'C:/fixtures/alkene.html',
    'hash-html-1', 2048, 0, 'notes/res_html_1', 'canonical', 1, T, T)
  db.prepare(`
    INSERT INTO resource_units (id, resource_id, seq, unit_type, title, file_rel_path, page_start, page_end, updated)
    VALUES (?,?,?,?,?,?,?,?,?)
  `).run('u_html', 'res_html_1', 1, 'section', '第二章 烯烃（HTML）',
    'notes/res_html_1/chapters/0001_alkene.html', 1, 1, T)
  ai.upsertTopicWeights(db, {
    subjectId: HTML_SUB, phase: 'final', sourceType: 'manual',
    items: [{ topic: '第二章 烯烃（HTML）', weight: 3, unitId: 'u_html' }],
  })

  const course2 = course.ensureCourse(db, { subjectId: HTML_SUB, phase: 'final' })
  const list = course.listCourse(db, { subjectId: HTML_SUB, phase: 'final' })
  const htmlLesson = list.lessons.find((l) => l.unitId === 'u_html')
  if (course2.ok === true && htmlLesson) ok('HTML 单元建课成功', htmlLesson.id)
  else bad('HTML 单元建课成功', JSON.stringify(course2))

  const got = await course.teachLesson(db, OFFLINE, { lessonId: htmlLesson?.id ?? '', vaultRoot })
  const body = got.ok === true ? got.lesson.content : ''
  if (got.source === 'excerpt' && body.includes('马氏规则')) ok('摘录保留了正文')
  else bad('摘录保留了正文', JSON.stringify({ source: got.source, len: body.length }))

  const dirty = ['<!DOCTYPE', '<style', '<script', 'font-family', 'line-height', 'console.log']
    .filter((needle) => body.includes(needle))
  if (dirty.length === 0) ok('摘录不含标签/CSS/脚本')
  else bad('摘录不含标签/CSS/脚本', dirty.join(','))
}

/* ───────────────── ③c 原文直出卡（T3） ───────────────── */
section('③c 原文直出卡与来源选择')
{
  const ORIGIN_SUB = 'chem-origin'
  const originDir = join(vaultRoot, ORIGIN_SUB, 'notes', 'res_origin_1', 'chapters')
  mkdirSync(originDir, { recursive: true })
  const originText = [
    '# 第三章 亲核取代反应', '',
    '教材原文独有标记：亲核试剂从离去基团背面进攻，生成构型翻转的产物。', '',
  ].join('\n')
  writeFileSync(join(originDir, '0001_origin.md'), originText, 'utf8')
  db.prepare('INSERT INTO subjects (id, name, term, study_phase, status) VALUES (?,?,?,?,?)')
    .run(ORIGIN_SUB, '原文出卡验证', '2026 秋', 'final', 'active')
  db.prepare(`
    INSERT INTO resources (id, subject_id, doc_role, title, source_format, source_path,
      file_hash, file_size, page_offset, vault_rel_dir, status, version, created, updated)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)
  `).run('res_origin_1', ORIGIN_SUB, 'notes', '亲核取代原文', 'md', 'C:/fixtures/origin.md',
    'hash-origin-1', 2048, 0, 'notes/res_origin_1', 'canonical', 1, T, T)
  db.prepare(`
    INSERT INTO resource_units (id, resource_id, seq, unit_type, title, file_rel_path, page_start, page_end, updated)
    VALUES (?,?,?,?,?,?,?,?,?)
  `).run('u_origin', 'res_origin_1', 1, 'section', '第三章 亲核取代反应',
    'notes/res_origin_1/chapters/0001_origin.md', 1, 1, T)
  ai.upsertTopicWeights(db, {
    subjectId: ORIGIN_SUB, phase: 'final', sourceType: 'manual',
    items: [{ topic: '第三章 亲核取代反应', weight: 1, unitId: 'u_origin' }],
  })
  const built = course.ensureCourse(db, { subjectId: ORIGIN_SUB, phase: 'final' })
  const originLesson = course.listCourse(db, { subjectId: ORIGIN_SUB, phase: 'final' })
    .lessons.find((l) => l.unitId === 'u_origin')
  if (built.ok === true && originLesson) ok('原文夹具建课成功且初始无讲义', originLesson.id)
  else bad('原文夹具建课成功且初始无讲义', JSON.stringify(built))
  const originLessonId = originLesson?.id ?? ''

  // auto：无讲义时直接读 vaultRoot 下的单元 .md 出卡，返回值明确标 origin。
  const autoLlm = fakeLlmSequence([cardsAnswer(2, '原文自动')])
  const auto = await course.extractLessonCards(db, aiScope(autoLlm), {
    lessonId: originLessonId, vaultRoot, source: 'auto',
  })
  if (auto.ok === true && auto.source === 'origin' && auto.written > 0) {
    ok('无讲义时 auto 直接按原文出卡成功', `source=${auto.source}, written=${auto.written}`)
  } else bad('无讲义时 auto 直接按原文出卡成功', JSON.stringify(auto))
  const autoPrompt = promptOf(fakeLlmSequence.lastOptions)
  if (autoPrompt.includes('教材/课件原文拆成记忆卡片') && autoPrompt.includes('原文：') &&
      autoPrompt.includes('亲核试剂从离去基团背面进攻')) {
    ok('原文出卡使用原文专用提示词并包含单元 .md 内容')
  } else bad('原文出卡使用原文专用提示词并包含单元 .md 内容', autoPrompt.slice(0, 180))
  const stillEmpty = course.getLesson(db, originLessonId)
  if (stillEmpty.ok === true && stillEmpty.lesson.content === '') ok('原文直出卡不回写讲义内容')
  else bad('原文直出卡不回写讲义内容', JSON.stringify(stillEmpty.lesson?.content))

  // 原文可读、无模型：仍如实返回 AI_UNAVAILABLE，而不是误报为无内容。
  const noModel = await course.extractLessonCards(db, OFFLINE, {
    lessonId: originLessonId, vaultRoot, source: 'auto',
  })
  if (noModel.ok === false && noModel.code === 'AI_UNAVAILABLE') ok('有原文但无模型时返回 AI_UNAVAILABLE')
  else bad('有原文但无模型时返回 AI_UNAVAILABLE', JSON.stringify(noModel))

  // 兼容门禁：无讲义且没有 vaultRoot 时，auto 仍返回 NO_CONTENT；显式 lesson 同理。
  const noVault = await course.extractLessonCards(db, aiScope(fakeLlmSequence([cardsAnswer(2, '不应写入')])), {
    lessonId: originLessonId, source: 'auto',
  })
  if (noVault.ok === false && noVault.code === 'NO_CONTENT') {
    ok('无讲义且未传 vaultRoot 时 auto 保持 NO_CONTENT', noVault.reason)
  } else bad('无讲义且未传 vaultRoot 时 auto 保持 NO_CONTENT', JSON.stringify(noVault))
  const onlyLesson = await course.extractLessonCards(db, aiScope(fakeLlmSequence([cardsAnswer(2, '不应写入')])), {
    lessonId: originLessonId, vaultRoot, source: 'lesson',
  })
  if (onlyLesson.ok === false && onlyLesson.code === 'NO_CONTENT' && onlyLesson.reason.includes('还没有讲义')) {
    ok('显式 source=lesson 且无讲义时返回 NO_CONTENT', onlyLesson.reason)
  } else bad('显式 source=lesson 且无讲义时返回 NO_CONTENT', JSON.stringify(onlyLesson))

  // 给同一课节写入一份专属讲义，验证显式 origin 会忽略讲义、仍读 .md 原文。
  const lectureText = '## 专属讲义\n\n讲义独有标记：这是已经生成的课堂摘要。'
  db.prepare('UPDATE study_lessons SET content_md = ? WHERE id = ?').run(lectureText, originLessonId)
  const explicitLlm = fakeLlmSequence([cardsAnswer(2, '原文显式')])
  const explicit = await course.extractLessonCards(db, aiScope(explicitLlm), {
    lessonId: originLessonId, vaultRoot, source: 'origin',
  })
  if (explicit.ok === true && explicit.source === 'origin' && explicit.written > 0) {
    ok('已有讲义时显式 source=origin 仍按原文出卡成功', `source=${explicit.source}, written=${explicit.written}`)
  } else bad('已有讲义时显式 source=origin 仍按原文出卡成功', JSON.stringify(explicit))
  const explicitPrompt = promptOf(fakeLlmSequence.lastOptions)
  if (explicitPrompt.includes('亲核试剂从离去基团背面进攻') && !explicitPrompt.includes('讲义独有标记')) {
    ok('显式 origin 的提示词包含原文且不含已生成讲义')
  } else bad('显式 origin 的提示词包含原文且不含已生成讲义')

  // auto 遇到非空讲义时回到 lesson；dryRun 也返回 source，且不写库。
  const dryLlm = fakeLlmSequence([cardsAnswer(2, '讲义自动')])
  const lectureDry = await course.extractLessonCards(db, aiScope(dryLlm), {
    lessonId: originLessonId, vaultRoot, source: 'auto', dryRun: true,
  })
  const dryPrompt = promptOf(fakeLlmSequence.lastOptions)
  if (lectureDry.ok === true && lectureDry.source === 'lesson' && lectureDry.dryRun === true) {
    ok('有讲义时 auto 选择 lesson 且 dryRun 返回 source', `source=${lectureDry.source}`)
  } else bad('有讲义时 auto 选择 lesson 且 dryRun 返回 source', JSON.stringify(lectureDry))
  if (dryPrompt.includes('自学讲义拆成记忆卡片') && dryPrompt.includes('讲义：') &&
      dryPrompt.includes('讲义独有标记') && !dryPrompt.includes('亲核试剂从离去基团背面进攻')) {
    ok('auto 命中讲义时使用讲义提示词且不混入原文')
  } else bad('auto 命中讲义时使用讲义提示词且不混入原文')
  const originCards = db.prepare("SELECT COUNT(*) AS n FROM cards WHERE unit_id = 'u_origin' AND audit = 'pending'").get()
  if (Number(originCards.n) === 4) ok('原文出卡写入待审队列且 dryRun 未落库', `${originCards.n} 张`)
  else bad('原文出卡写入待审队列且 dryRun 未落库', `${originCards.n} 张`)
}

/* ───────────────── ④ 出卡张数 ───────────────── */
section('④ 出卡张数按权重区间')
{
  const llm = fakeLlmSequence([cardsAnswer(7, 'deep'), cardsAnswer(7, 'deep'), cardsAnswer(2, 'skim')])
  const scope = aiScope(llm)

  // 3 档：先给 7 张（合规），一次命中
  const deep = await course.extractLessonCards(db, scope, { lessonId: ids.deep })
  if (deep.ok === true && deep.inBand === true && deep.written === 7) {
    ok('3 档出 7 张，落在 6–8 区间', `band=${deep.band}`)
  } else bad('3 档出 7 张，落在 6–8 区间', JSON.stringify(deep))

  const pending = db.prepare("SELECT COUNT(*) AS n FROM cards WHERE unit_id = 'u_deep' AND audit = 'pending'").get()
  if (Number(pending.n) === 7) ok('新卡全部 audit=pending')
  else bad('新卡全部 audit=pending', `${pending.n}`)

  // 同一节课再出一次：正面完全一样 → 全部判重
  const again = await course.extractLessonCards(db, scope, { lessonId: ids.deep })
  if (again.ok === true && again.written === 0 && again.duplicates === 7) {
    ok('重复出卡不产生重复行', `duplicates=${again.duplicates}`)
  } else bad('重复出卡不产生重复行', JSON.stringify({ written: again.written, duplicates: again.duplicates }))

  // 1 档：给 2 张（合规）——先补一份讲义，出卡要求讲义非空
  await course.teachLesson(db, OFFLINE, { lessonId: ids.skim, vaultRoot })
  const skim = await course.extractLessonCards(db, scope, { lessonId: ids.skim })
  if (skim.ok === true && skim.inBand === true && skim.written === 2) {
    ok('1 档出 2 张，落在 1–2 区间', `band=${skim.band}`)
  } else bad('1 档出 2 张，落在 1–2 区间', JSON.stringify(skim))
}

/* ───────────────── ⑤ 越界只重试一次 ───────────────── */
section('⑤ 越界张数只重试一次')
{
  // final 阶段的 1 档课（区间 1–2），模型两次都给 5 张 → 应只调两次并标 inBand:false
  const llm = fakeLlmSequence([cardsAnswer(5), cardsAnswer(5)])
  const res = await course.extractLessonCards(db, aiScope(llm), { lessonId: ids.skim, dryRun: true })
  const calls = fakeLlmSequence.calls
  if (calls === 2) ok('越界只重试一次（共 2 次调用）', `${calls} 次`)
  else bad('越界只重试一次（共 2 次调用）', `${calls} 次`)
  if (res.ok === true && res.inBand === false && res.cards.length === 5) {
    ok('仍越界时如实返回并标 inBand:false', `${res.cards.length} 张 / band=${res.band}`)
  } else bad('仍越界时如实返回并标 inBand:false', JSON.stringify(res))

  const normal = course.ensureCourse(db, { subjectId: SUB, phase: 'normal' })
  if (normal.ok === true && normal.lessons === 3) ok('normal 阶段也能建课（含 0 档单元）', `${normal.lessons} 节`)
  else bad('normal 阶段也能建课（含 0 档单元）', JSON.stringify(normal))
}

/* ───────────────── ⑥ 审核 → 首轮复习 ───────────────── */
section('⑥ A 审核后立刻进入首轮复习')
{
  const pendingIds = db.prepare("SELECT id FROM cards WHERE unit_id = 'u_deep' AND audit = 'pending'").all().map((r) => r.id)
  const audited = study.applyAudit(db, { action: 'approve', ids: pendingIds })
  if (audited.updated === pendingIds.length) ok('批量 A 审核通过', `${audited.updated} 张`)
  else bad('批量 A 审核通过', JSON.stringify(audited))

  const queue = study.reviewQueue(db, SUB, 50)
  const mine = queue.filter((c) => c.id.startsWith('selfstudy/'))
  if (mine.length === pendingIds.length) ok('通过后立刻出现在复习队列', `${mine.length} 张`)
  else bad('通过后立刻出现在复习队列', `${mine.length}/${pendingIds.length}`)

  const first = mine[0]
  const graded = study.gradeCard(db, { cardId: first.id, grade: 3 })
  if (graded?.after?.reps === 1 && graded.after.state === 1) ok('首轮评分写入，reps=1 且进入 learning')
  else bad('首轮评分写入，reps=1 且进入 learning', JSON.stringify(graded?.after))

  const logged = db.prepare('SELECT COUNT(*) AS n FROM review_log WHERE card_id = ?').get(first.id)
  if (Number(logged.n) >= 1) ok('review_log 有记录')
  else bad('review_log 有记录', `${logged.n}`)

  const after = study.reviewQueue(db, SUB, 50).filter((c) => c.id === first.id)
  if (after.length === 0) ok('评过的卡当天不再出现在队列')
  else bad('评过的卡当天不再出现在队列', `${after.length}`)
}

/* ───────────────── ⑦ 离线通道 ───────────────── */
section('⑦ 无模型：手动出卡 + 费曼自评 + 追讲失败值')
{
  const manual = course.addManualCard(db, {
    subjectId: SUB, unitId: 'u_skim', lessonId: ids.skim,
    front: '手动卡：烷烃的通式是什么？', back: 'CnH2n+2。',
  })
  if (manual.ok === true && manual.id.startsWith('manual/')) ok('手动出卡可用', manual.id)
  else bad('手动出卡可用', JSON.stringify(manual))

  const row = db.prepare('SELECT audit, unit_id FROM cards WHERE id = ?').get(manual.id)
  if (row.audit === 'pending' && row.unit_id === 'u_skim') ok('手动卡进审核队列并挂到单元')
  else bad('手动卡进审核队列并挂到单元', JSON.stringify(row))

  const feyn = await course.gradeFeynman(db, OFFLINE, {
    lessonId: ids.skim, note: '烷烃只有单键，通式 CnH2n+2，可以发生自由基取代。', selfLevel: 3,
  })
  if (feyn.ok === true && feyn.mode === 'self' && feyn.level === 3) ok('无模型费曼退化为自评', `level=${feyn.level}`)
  else bad('无模型费曼退化为自评', JSON.stringify(feyn))

  const stored = course.getLesson(db, ids.skim)
  if (stored.lesson.mastery === 3 && stored.lesson.feynman.includes('自评')) ok('自评写入 mastery 与 feynman_note')
  else bad('自评写入 mastery 与 feynman_note', JSON.stringify({ m: stored.lesson.mastery }))

  const explain = await course.explainFurther(db, OFFLINE, {
    lessonId: ids.skim, question: '???',
  })
  if (explain.ok === false) ok('无模型追讲返回失败值而非抛错', explain.reason)
  else bad('无模型追讲返回失败值而非抛错', JSON.stringify(explain))

  const readStill = course.getLesson(db, ids.deep)
  if (readStill.ok === true && readStill.lesson.content.length > 50) ok('无模型讲义仍可读', `${readStill.lesson.content.length} 字`)
  else bad('无模型讲义仍可读', JSON.stringify(readStill.ok))
}

/* ───────────────── ⑧ 有模型：讲义 / 追讲 / 费曼评分 ───────────────── */
section('⑧ 有模型时的三条链路')
{
  const list = course.listCourse(db, { subjectId: SUB, phase: 'normal' })
  const target = list.lessons.find((l) => l.unitId === 'u_deep')
  const llm = fakeLlm([{ type: 'text-delta', text: '## 亲电加成\n\n碳正离子越稳定，加成越快。' }])
  const taught = await course.teachLesson(db, aiScope(llm), { lessonId: target.id, vaultRoot, force: true })
  if (taught.ok === true && taught.source === 'ai' && taught.lesson.content.includes('碳正离子')) {
    ok('有模型时生成讲义并落库', taught.model)
  } else bad('有模型时生成讲义并落库', JSON.stringify({ ok: taught.ok, source: taught.source }))
  if (String(fakeLlm.lastOptions?.system ?? '').includes('\\ce{')) ok('讲义请求带化学约定 system')
  else bad('讲义请求带化学约定 system')

  const deepLlm = fakeLlm([{ type: 'text-delta', text: '接着讲：因为溴鎓离子中间体决定了反式加成。' }])
  const ex = await course.explainFurther(db, aiScope(deepLlm), {
    lessonId: target.id, question: '???',
  })
  if (ex.ok === true && ex.content.includes('追讲') && ex.content.includes('溴鎓离子')) {
    ok('??? 追讲追加到讲义末尾')
  } else bad('??? 追讲追加到讲义末尾', JSON.stringify({ ok: ex.ok }))

  const feynLlm = fakeLlm([{ type: 'text-delta', text: '{"level":4,"verdict":"因果清楚","gaps":["没说位阻"],"next":"补位阻效应"}' }])
  const feyn = await course.gradeFeynman(db, aiScope(feynLlm), {
    lessonId: target.id, note: '烯烃双键富电子，亲电试剂先加成，碳正离子越稳越容易。', selfLevel: 1,
  })
  if (feyn.ok === true && feyn.mode === 'ai' && feyn.level === 4 && feyn.gaps.length === 1) {
    ok('有模型时费曼按 JSON 评分', `level=${feyn.level}`)
  } else bad('有模型时费曼按 JSON 评分', JSON.stringify(feyn))
}

/* ───────────────── ⑨ 学完 + 解析容错 ───────────────── */
section('⑨ 完成标记与 JSON 容错')
{
  const done = course.completeLesson(db, ids.deep)
  if (done.ok === true) ok('标记学完成功')
  else bad('标记学完成功', JSON.stringify(done))

  const tree = course.buildStudyTree(db, { subjectId: SUB, phase: 'final' })
  const deepUnit = tree.resources[0].units.find((u) => u.id === 'u_deep')
  if (deepUnit?.lesson?.status === 'completed') ok('树上课节状态变为 completed')
  else bad('树上课节状态变为 completed', JSON.stringify(deepUnit?.lesson))

  const missing = course.completeLesson(db, 'lesson_nope')
  if (missing.ok === false) ok('标记不存在的课节返回失败值', missing.reason)
  else bad('标记不存在的课节返回失败值', JSON.stringify(missing))

  const cases = [
    ['代码围栏', '```json\n[{"front":"a","back":"b"}]\n```', 1],
    ['前置废话', '好的：\n[{"front":"c","back":"d"}]\n完。', 1],
    ['单对象', '{"front":"e","back":"f"}', 1],
    ['尾逗号', '[{"front":"g","back":"h"},]', 1],
  ]
  for (const [label, text, want] of cases) {
    const parsed = course.parseCardJson(text)
    if (Array.isArray(parsed) && parsed.length === want) ok(`卡片解析：${label}`)
    else bad(`卡片解析：${label}`, JSON.stringify(parsed))
  }
  if (course.parseCardJson('完全不是 JSON') === null) ok('卡片解析：垃圾输入返回 null')
  else bad('卡片解析：垃圾输入返回 null')

  const norm = course.normaliseCards([
    { front: '  同一张  ', back: '答', kind: 'unknown-kind' },
    { front: '同一张', back: '重复', kind: 'qa' },
    { front: '', back: '没有正面' },
  ])
  if (norm.length === 1 && norm[0].kind === 'qa') ok('归一化：去空、去重、纠正非法 kind')
  else bad('归一化：去空、去重、纠正非法 kind', JSON.stringify(norm))
}

/* ───────────────── 汇总 ───────────────── */
db.close()
try { rmSync(work, { recursive: true, force: true }) } catch { /* temp dir */ }

const failed = results.filter((r) => !r.pass)
console.log('')
if (failed.length === 0) {
  console.log(`✔ verify-course：${results.length} 项全部通过`)
  process.exit(0)
}
console.log(`✘ verify-course：${failed.length} / ${results.length} 项失败`)
for (const f of failed) console.log(`   · ${f.name}${f.detail ? ` — ${f.detail}` : ''}`)
process.exit(1)
