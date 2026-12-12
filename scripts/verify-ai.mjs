#!/usr/bin/env node
/**
 * verify-ai.mjs — M2.2 验收：AI 流式代理 + 化学约定 + 考纲权重
 *
 * 覆盖（对应 dsh_selfstudy_v16.md §M2.2 验收）：
 *   ① 无模型时 `aiStatus` 返回 available:false 且带中文原因（不抛）
 *   ② 无模型时 `extractTopicWeights` 返回 `AI_UNAVAILABLE` 值（不抛）
 *   ③ 假 llm stub：`streamText` 正确 relay text / reasoning / finish
 *   ④ 假 llm stub：`extractTopicWeights` 从课件提取并落库 `ppt_extracted`
 *   ⑤ 手动打星：`upsertTopicWeights` 落库 `manual`，重复 upsert 不产生重复行
 *   ⑥ `midterm` / `final` 两阶段互不覆盖
 *   ⑦ `deleteTopicWeights` 单删与整阶段清空
 *   ⑧ 无 PPT 时 `draftWeightsFromOutline` 用单元标题起草（离线可用）
 *   ⑨ `parseWeightJson` 容忍代码围栏 / 前置废话 / 单对象
 *
 * 用法：node scripts/verify-ai.mjs [--quiet]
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

const ai = await import(pathToFileURL(join(ROOT, 'lib/ai.js')).href)
const { openStudyDb } = await import(pathToFileURL(join(ROOT, 'lib/db.js')).href)

/* ───────────────── 临时库 ───────────────── */
const work = mkdtempSync(join(tmpdir(), 'selfstudy-ai-'))
const vaultRoot = join(work, 'vault')
mkdirSync(vaultRoot, { recursive: true })
const { db } = openStudyDb(join(work, 'data'))

const SUB = 'chem'
db.prepare("INSERT INTO subjects (id, name, term, study_phase, status) VALUES (?,?,?,?,?)")
  .run(SUB, '有机化学', '2026 秋', 'normal', 'active')

/** 造一份课件资源 + 两个单元，正文带标题与图片（图片必须被 outline 丢弃）。 */
function seedSlides() {
  const dir = join(vaultRoot, SUB, 'slides', 'res_slides_1', 'chapters')
  mkdirSync(dir, { recursive: true })
  const units = [
    ['u1', 1, '第一章 烷烃', '0001_ch1.md', [
      '# 第一章 烷烃', '',
      '烷烃的通式与命名。', '',
      '## 1.1 同分异构', '',
      '碳骨架异构与构象异构。', '',
      '![p1](images/p0001.png)', '',
      '## 1.2 自由基取代', '',
      '卤代反应的链引发、链增长、链终止。', '',
    ].join('\n')],
    ['u2', 2, '第二章 烯烃', '0002_ch2.md', [
      '# 第二章 烯烃', '',
      '## 2.1 亲电加成', '',
      '马氏规则与碳正离子稳定性。', '',
      '## 2.2 氧化反应', '',
      '高锰酸钾氧化与臭氧化。', '',
    ].join('\n')],
  ]
  db.prepare(`
    INSERT INTO resources (id, subject_id, doc_role, title, source_format, source_path,
      file_hash, file_size, page_offset, vault_rel_dir, status, version, created, updated)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)
  `).run('res_slides_1', SUB, 'slides', '有机化学课件', 'pdf_mineru', 'C:/fixtures/slides.pdf',
    'hash-slides-1', 1024, 0, 'slides/res_slides_1', 'canonical', 1, Date.now() / 1000, Date.now() / 1000)

  for (const [id, seq, title, file, body] of units) {
    writeFileSync(join(dir, file), body, 'utf8')
    db.prepare(`
      INSERT INTO resource_units (id, resource_id, seq, unit_type, title, file_rel_path, page_start, page_end, updated)
      VALUES (?,?,?,?,?,?,?,?,?)
    `).run(id, 'res_slides_1', seq, 'slide_deck', title, `slides/res_slides_1/chapters/${file}`, seq, seq, Date.now() / 1000)
  }
}

/* ───────────────── 假 llm ───────────────── */
/** 一个只回一段固定文本的 stub；`chunks` 决定 delta 序列。 */
function fakeLlm(chunks, opts = {}) {
  return {
    stream(options) {
      fakeLlm.lastOptions = options
      return (async function* () {
        for (const chunk of chunks) yield chunk
      })()
    },
    resolveModelInfo: async () => opts.modelInfo ?? { reasoning: { efforts: ['minimal', 'high'] } },
  }
}

/** 组合出一个 scope，模拟 cordis 的 `ctx.get(name)`。 */
function fakeScope(services) {
  return {
    get(name) { return services[name] },
    ...services,
  }
}

/* ───────────────── ① 无模型 ───────────────── */
section('① 无模型降级')
{
  const scope = fakeScope({})
  const status = ai.aiStatus(scope)
  if (status.available === false && status.reason !== '') ok('aiStatus 报不可用并给原因', status.reason)
  else bad('aiStatus 报不可用并给原因', JSON.stringify(status))

  const scope2 = fakeScope({ llm: { stream() {} }, agentDefaultModel: { currentSelection: () => ({}) } })
  const status2 = ai.aiStatus(scope2)
  if (status2.available === false && /默认模型/.test(status2.reason)) ok('有 llm 无默认模型也报不可用', status2.reason)
  else bad('有 llm 无默认模型也报不可用', JSON.stringify(status2))
}

/* ───────────────── ② 无模型提取 ───────────────── */
section('② 无模型时提取返回失败值')
{
  seedSlides()
  const result = await ai.extractTopicWeights(db, fakeScope({}), {
    subjectId: SUB, phase: 'final', vaultRoot,
  })
  if (result.ok === false && result.code === 'AI_UNAVAILABLE') ok('extract 返回 AI_UNAVAILABLE 而非抛错', result.reason)
  else bad('extract 返回 AI_UNAVAILABLE 而非抛错', JSON.stringify(result))

  const rows = ai.listTopicWeights(db, { subjectId: SUB, phase: 'final' })
  if (rows.length === 0) ok('失败时没有写入任何权重')
  else bad('失败时没有写入任何权重', `${rows.length} 行`)
}

/* ───────────────── ③ streamText relay ───────────────── */
section('③ streamText 流式转发')
{
  const llm = fakeLlm([
    { type: 'reasoning-delta', text: '先想一下' },
    { type: 'text-delta', text: '乙酸是' },
    { type: 'text-delta', text: '$\\ce{CH3COOH}$' },
    { type: 'finish', reason: 'stop' },
  ])
  const scope = fakeScope({
    llm,
    agentDefaultModel: { currentSelection: () => ({ provider: 'p', model: 'm', reasoningEffort: 'high' }) },
  })
  const seen = []
  for await (const delta of ai.streamText(scope, { prompt: '什么是乙酸？' })) seen.push(delta)
  const text = seen.filter((d) => d.type === 'text').map((d) => d.text).join('')
  const reasoning = seen.filter((d) => d.type === 'reasoning').map((d) => d.text).join('')
  if (text === '乙酸是$\\ce{CH3COOH}$') ok('text delta 拼接正确', text)
  else bad('text delta 拼接正确', text)
  if (reasoning === '先想一下') ok('reasoning delta 单独分流')
  else bad('reasoning delta 单独分流', reasoning)
  if (seen.at(-1)?.type === 'done' && seen.at(-1).finish === 'stop') ok('finish 事件透出')
  else bad('finish 事件透出', JSON.stringify(seen.at(-1)))
  if (fakeLlm.lastOptions.reasoningEffort === 'minimal') ok('reasoningEffort 取模型声明的最低档', 'minimal')
  else bad('reasoningEffort 取模型声明的最低档', String(fakeLlm.lastOptions.reasoningEffort))
  if (String(fakeLlm.lastOptions.system).includes('\\ce{')) ok('system prompt 带化学约定')
  else bad('system prompt 带化学约定')
}

/* ───────────────── ⑨ JSON 解析容错 ───────────────── */
section('⑨ parseWeightJson 容错')
{
  const cases = [
    ['纯数组', '[{"topic":"烷烃","weight":2}]', 1],
    ['代码围栏', '```json\n[{"topic":"烯烃","weight":3}]\n```', 1],
    ['前置废话', '好的，这是结果：\n[{"topic":"醇","weight":1}]\n希望有帮助。', 1],
    ['单对象', '{"topic":"醛","weight":0}', 1],
    ['尾逗号', '[{"topic":"酮","weight":2},]', 1],
  ]
  for (const [label, text, want] of cases) {
    const parsed = ai.parseWeightJson(text)
    if (Array.isArray(parsed) && parsed.length === want) ok(`解析：${label}`)
    else bad(`解析：${label}`, JSON.stringify(parsed))
  }
  if (ai.parseWeightJson('完全不是 JSON') === null) ok('解析：垃圾输入返回 null')
  else bad('解析：垃圾输入返回 null')
}

/* ───────────────── ④ 假模型提取 ───────────────── */
section('④ 假模型提取并落库')
{
  const llm = fakeLlm([
    { type: 'text-delta', text: '```json\n' },
    { type: 'text-delta', text: '[{"topic":"自由基取代","weight":3},{"topic":"同分异构","weight":1},' },
    { type: 'text-delta', text: '{"topic":"臭氧化","weight":2}]' },
    { type: 'text-delta', text: '\n```' },
    { type: 'finish', reason: 'stop' },
  ])
  const scope = fakeScope({
    llm,
    agentDefaultModel: { currentSelection: () => ({ provider: 'deepseek', model: 'chat' }) },
  })
  const result = await ai.extractTopicWeights(db, scope, { subjectId: SUB, phase: 'final', vaultRoot })
  if (result.ok === true && result.written === 3) ok('extract 写入 3 条', `model=${result.model}`)
  else bad('extract 写入 3 条', JSON.stringify(result))

  const rows = ai.listTopicWeights(db, { subjectId: SUB, phase: 'final' })
  const byTopic = Object.fromEntries(rows.map((r) => [r.topic, r]))
  if (byTopic['自由基取代']?.weight === 3) ok('权重落库正确', '自由基取代=3')
  else bad('权重落库正确', JSON.stringify(byTopic['自由基取代']))
  if (rows.every((r) => r.sourceType === 'ppt_extracted')) ok('来源标为 ppt_extracted')
  else bad('来源标为 ppt_extracted', rows.map((r) => r.sourceType).join(','))
  if (byTopic['自由基取代']?.unitId === 'u1') ok('按单元标题锚定 unit_id', 'u1')
  else bad('按单元标题锚定 unit_id', JSON.stringify(byTopic['自由基取代']?.unitId))
  if (rows[0].topic === '自由基取代') ok('列表按权重降序', rows.map((r) => r.weight).join(','))
  else bad('列表按权重降序', rows.map((r) => `${r.topic}:${r.weight}`).join(','))

  // 同一批再跑一次：必须覆盖而不是翻倍。
  await ai.extractTopicWeights(db, scope, { subjectId: SUB, phase: 'final', vaultRoot })
  const again = ai.listTopicWeights(db, { subjectId: SUB, phase: 'final' })
  if (again.length === 3) ok('重复提取不产生重复行')
  else bad('重复提取不产生重复行', `${again.length} 行`)
}

/* ───────────────── ⑤ 手动打星 ───────────────── */
section('⑤ 手动打星')
{
  const r1 = ai.upsertTopicWeights(db, {
    subjectId: SUB, phase: 'midterm', sourceType: 'manual',
    items: [{ topic: '烷烃命名', weight: 3 }, { topic: '构象分析', weight: 2 }, { topic: '超纲内容', weight: 0 }],
  })
  if (r1.written === 3) ok('手动写入 3 条')
  else bad('手动写入 3 条', JSON.stringify(r1))

  const r2 = ai.upsertTopicWeights(db, {
    subjectId: SUB, phase: 'midterm', sourceType: 'manual',
    items: [{ topic: '烷烃命名', weight: 1 }],
  })
  const mid = ai.listTopicWeights(db, { subjectId: SUB, phase: 'midterm' })
  const named = mid.find((r) => r.topic === '烷烃命名')
  if (mid.length === 3 && named?.weight === 1) ok('同名 upsert 覆盖权重，不新增行', `共 ${mid.length} 行`)
  else bad('同名 upsert 覆盖权重，不新增行', JSON.stringify({ n: mid.length, w: named?.weight }))
  if (mid.every((r) => r.sourceType === 'manual')) ok('来源标为 manual')
  else bad('来源标为 manual', mid.map((r) => r.sourceType).join(','))

  // 越界与空名必须被丢弃而不是入库。
  const r3 = ai.upsertTopicWeights(db, {
    subjectId: SUB, phase: 'midterm', sourceType: 'manual',
    items: [{ topic: '越界', weight: 9 }, { topic: '', weight: 2 }, { topic: '  ', weight: 1 }],
  })
  if (r3.written === 0 && r3.skipped === 3) ok('越界/空知识点被丢弃', `skipped=${r3.skipped}`)
  else bad('越界/空知识点被丢弃', JSON.stringify(r3))
}

/* ───────────────── ⑥ 阶段隔离 ───────────────── */
section('⑥ midterm / final 隔离')
{
  const mid = ai.listTopicWeights(db, { subjectId: SUB, phase: 'midterm' })
  const fin = ai.listTopicWeights(db, { subjectId: SUB, phase: 'final' })
  if (mid.length === 3 && fin.length === 3 && !mid.some((m) => fin.some((f) => f.topic === m.topic))) {
    ok('两阶段各自独立', `midterm=${mid.length} final=${fin.length}`)
  } else {
    bad('两阶段各自独立', JSON.stringify({ mid: mid.map((r) => r.topic), fin: fin.map((r) => r.topic) }))
  }
  const all = ai.listTopicWeights(db, { subjectId: SUB })
  if (all.length === 6) ok('不传 phase 返回全部')
  else bad('不传 phase 返回全部', `${all.length} 行`)
}

/* ───────────────── ⑦ 删除 ───────────────── */
section('⑦ 删除')
{
  const mid = ai.listTopicWeights(db, { subjectId: SUB, phase: 'midterm' })
  const target = mid.find((r) => r.topic === '构象分析')
  const d1 = ai.deleteTopicWeights(db, { id: target.id })
  if (d1.deleted === 1 && ai.listTopicWeights(db, { subjectId: SUB, phase: 'midterm' }).length === 2) ok('单条删除')
  else bad('单条删除', JSON.stringify(d1))
  const d2 = ai.deleteTopicWeights(db, { subjectId: SUB, phase: 'midterm', all: true })
  if (d2.deleted === 2 && ai.listTopicWeights(db, { subjectId: SUB, phase: 'midterm' }).length === 0) ok('整阶段清空')
  else bad('整阶段清空', JSON.stringify(d2))
  if (ai.listTopicWeights(db, { subjectId: SUB, phase: 'final' }).length === 3) ok('清空不影响其它阶段')
  else bad('清空不影响其它阶段')
}

/* ───────────────── ⑧ 离线起草 ───────────────── */
section('⑧ 无 PPT / 无模型时的离线起草')
{
  const draft = await ai.draftWeightsFromOutline(db, { subjectId: SUB, phase: 'midterm', vaultRoot })
  if (draft.ok === true && draft.written > 0) ok('按课件标题起草', `${draft.written} 条`)
  else bad('按课件标题起草', JSON.stringify(draft))

  const rows = ai.listTopicWeights(db, { subjectId: SUB, phase: 'midterm' })
  if (rows.every((r) => r.sourceType === 'manual')) ok('起草结果标为 manual（不冒充 AI）')
  else bad('起草结果标为 manual（不冒充 AI）', rows.map((r) => r.sourceType).join(','))
  if (rows.every((r) => r.weight === 2)) ok('起草默认权重为 2')
  else bad('起草默认权重为 2', rows.map((r) => r.weight).join(','))
  const hasSection = rows.some((r) => /同分异构|自由基取代|亲电加成|氧化反应/.test(r.topic))
  if (hasSection) ok('起草包含小节级知识点')
  else bad('起草包含小节级知识点', rows.map((r) => r.topic).join(' | '))

  // 没有任何 slides 的学科必须给明确原因。
  db.prepare("INSERT INTO subjects (id, name, term, study_phase, status) VALUES (?,?,?,?,?)")
    .run('empty', '空学科', '', 'normal', 'active')
  const none = await ai.draftWeightsFromOutline(db, { subjectId: 'empty', phase: 'final', vaultRoot })
  if (none.ok === false && none.code === 'NO_SLIDES') ok('无课件时给出 NO_SLIDES 原因', none.reason)
  else bad('无课件时给出 NO_SLIDES 原因', JSON.stringify(none))
}

/* ───────────────── ⑨ 无 PPT 时的文本考纲 ───────────────── */
section('⑨ 无 PPT 时的文本考纲（notes / textbook 回退）')
{
  // 另一门学科：只有 HTML 笔记，没有任何课件。
  const NOTE_SUB = 'notesonly'
  db.prepare("INSERT INTO subjects (id, name, term, study_phase, status) VALUES (?,?,?,?,?)")
    .run(NOTE_SUB, '只有笔记的学科', '', 'normal', 'active')

  const notesDir = join(vaultRoot, NOTE_SUB, 'notes', '第一章_绪论')
  mkdirSync(notesDir, { recursive: true })
  writeFileSync(join(notesDir, 'ch1.html'), [
    '<!DOCTYPE html><html><head><title>绪论</title><style>h1{color:red}</style></head><body>',
    '<h1>第一章 绪论</h1>',
    '<p>本章介绍基本概念。</p>',
    '<h2>1.1 有机化合物的定义</h2>',
    '<p>含碳化合物，但 CO、CO2 等除外。</p>',
    '<h2>1.2 共价键的形成</h2>',
    '<p>杂化轨道理论。</p>',
    '<h2>1.2 共价键的形成</h2>', // 重复标题：必须被去重
    '<p>重复小节。</p>',
    '</body></html>',
  ].join('\n'), 'utf8')

  db.prepare(`
    INSERT INTO resources (id, subject_id, doc_role, title, source_format, source_path,
      file_hash, file_size, page_offset, vault_rel_dir, status, version, created, updated)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)
  `).run('res_notes_1', NOTE_SUB, 'notes', '绪论笔记', 'html', 'C:/fixtures/ch1.html',
    'hash-notes-1', 2048, 0, 'notes/第一章_绪论', 'canonical', 1, Date.now() / 1000, Date.now() / 1000)
  db.prepare(`
    INSERT INTO resource_units (id, resource_id, seq, unit_type, title, file_rel_path, page_start, page_end, updated)
    VALUES (?,?,?,?,?,?,?,?,?)
  `).run('nu1', 'res_notes_1', 1, 'chapter', '第一章_绪论', 'notes/第一章_绪论/ch1.html', 1, 1, Date.now() / 1000)

  const textOutline = await ai.buildSyllabusOutline(db, { subjectId: NOTE_SUB, vaultRoot })
  if (textOutline.source === 'text') ok('无课件时回退到文本考纲')
  else bad('无课件时回退到文本考纲', `source=${textOutline.source}`)
  if (textOutline.outline.includes('## 1.1 有机化合物的定义')) ok('HTML 标题转成大纲标题')
  else bad('HTML 标题转成大纲标题', textOutline.outline.slice(0, 240))
  if (!/<h[1-6]|<\/?(p|div|body)>/i.test(textOutline.outline)) ok('大纲不含 HTML 标签')
  else bad('大纲不含 HTML 标签', textOutline.outline.slice(0, 240))
  const dup = textOutline.sections.filter((s) => s.title === '1.2 共价键的形成').length
  if (dup === 1) ok('重复标题被去重')
  else bad('重复标题被去重', `${dup} 次`)

  const textDraft = await ai.draftWeightsFromOutline(db, { subjectId: NOTE_SUB, phase: 'midterm', vaultRoot })
  if (textDraft.ok === true && textDraft.written > 0) ok('文本考纲可离线起草', `${textDraft.written} 条`)
  else bad('文本考纲可离线起草', JSON.stringify(textDraft))

  // 有课件时仍然优先用课件（顺序不能反过来）。
  const slidesFirst = await ai.buildSyllabusOutline(db, { subjectId: SUB, vaultRoot })
  if (slidesFirst.source === 'slides') ok('有课件时课件优先')
  else bad('有课件时课件优先', `source=${slidesFirst.source}`)
}

/* ───────────────── ⑩ outline 内容卫生 ───────────────── */
section('⑩ outline 内容卫生')
{
  const built = await ai.buildSlidesOutline(db, { subjectId: SUB, vaultRoot })
  if (!built.outline.includes('![')) ok('outline 丢弃图片引用')
  else bad('outline 丢弃图片引用', built.outline.slice(0, 200))
  if (built.outline.includes('## 1.1 同分异构')) ok('outline 保留小节标题')
  else bad('outline 保留小节标题', built.outline.slice(0, 300))
  if (built.units.length === 2) ok('outline 覆盖两个单元')
  else bad('outline 覆盖两个单元', `${built.units.length}`)
}

/* ───────────────── ⑪ 证据包切批（S2.1） ───────────────── */
section('⑪ 证据包切批')
{
  const mk = (i, chapter, extra = '') => ({
    unitId: `p${i}`,
    title: `第${i}节 主题 ${i}`,
    chapterKey: chapter,
    examHits: i % 3 === 0 ? 2 : 0,
    examTypes: i % 3 === 0 ? ['简答题'] : [],
    cues: [`重点句 ${i}`, extra].filter(Boolean),
    skipCues: i % 4 === 0 ? ['了解即可'] : [],
    mistakeCount: i % 5,
    cardCount: i % 2,
    headings: [`${i}.1 小节甲`, `${i}.2 小节乙`],
  })

  const same = [1, 2, 3].map((i) => mk(i, 'ch01'))
  const batches = ai.packEvidenceBatches(same)
  if (batches.length === 1) ok('同章小规模合成 1 批')
  else bad('同章小规模合成 1 批', `${batches.length} 批`)
  const ids = batches.flatMap((b) => b.unitIds)
  if (ids.join(',') === 'p1,p2,p3') ok('批内 unitId 顺序保持', ids.join(','))
  else bad('批内 unitId 顺序保持', ids.join(','))
  if (batches.every((b) => b.entries.every((e) => e.text.startsWith('[p')))) ok('每条证据以 [unitId] 开头')
  else bad('每条证据以 [unitId] 开头')
  if (batches.every((b) => b.promptChars <= ai.MAP_PROMPT_BUDGET)) ok('批 prompt 不超预算', `max=${Math.max(...batches.map((b) => b.promptChars))}`)
  else bad('批 prompt 不超预算', batches.map((b) => b.promptChars).join(','))

  // 章节切换必须切批：两章不能混进同一个 prompt，否则 key 互相稀释。
  const twoChapters = [...[1, 2].map((i) => mk(i, 'ch01')), ...[3, 4].map((i) => mk(i, 'ch02'))]
  const splitBatches = ai.packEvidenceBatches(twoChapters)
  if (splitBatches.length === 2 && splitBatches[0].chapterKey === 'ch01' && splitBatches[1].chapterKey === 'ch02') {
    ok('跨章自动切批', splitBatches.map((b) => b.chapterKey).join('→'))
  } else {
    bad('跨章自动切批', splitBatches.map((b) => `${b.chapterKey}:${b.unitIds.length}`).join(','))
  }

  // 30 个单元 + 收紧预算：必须拆成多批，且一个 unit 都不能丢。
  const many = Array.from({ length: 30 }, (_, k) => mk(k + 1, `ch${String(Math.floor(k / 8) + 1).padStart(2, '0')}`, '长重点句'.repeat(8)))
  const tight = ai.packEvidenceBatches(many, { maxChars: 1200 })
  if (tight.length >= 3) ok('收紧预算后拆成 ≥3 批', `${tight.length} 批`)
  else bad('收紧预算后拆成 ≥3 批', `${tight.length} 批`)
  if (tight.every((b) => b.promptChars <= 1200)) ok('每批仍守 1200 字符上限')
  else bad('每批仍守 1200 字符上限', tight.map((b) => b.promptChars).join(','))
  const tightIds = tight.flatMap((b) => b.unitIds)
  if (tightIds.length === 30 && new Set(tightIds).size === 30) ok('30 个单元一个都没丢', `${tightIds.length}`)
  else bad('30 个单元一个都没丢', `${tightIds.length} 个 / 去重 ${new Set(tightIds).size}`)

  // DoD 原文场景：30 个单元、总长 > 25,000 字符、**默认** 8,000 预算 → ≥3 批、零丢失。
  const fat = Array.from({ length: 30 }, (_, k) => mk(k + 1, 'ch01', '重点'.repeat(450)))
  const fatTotal = fat.reduce((n, b) => n + JSON.stringify(b).length, 0)
  const fatBatches = ai.packEvidenceBatches(fat)
  if (fatTotal > 25_000 && fatBatches.length >= 3) ok('DoD：30 单元 >25,000 字符拆成 ≥3 批', `总长 ${fatTotal} / ${fatBatches.length} 批`)
  else bad('DoD：30 单元 >25,000 字符拆成 ≥3 批', `总长 ${fatTotal} / ${fatBatches.length} 批`)
  if (fatBatches.every((b) => b.promptChars <= ai.MAP_PROMPT_BUDGET)) ok('DoD：每批 prompt ≤ 8,000', `max=${Math.max(...fatBatches.map((b) => b.promptChars))}`)
  else bad('DoD：每批 prompt ≤ 8,000', fatBatches.map((b) => b.promptChars).join(','))
  {
    const all = fatBatches.flatMap((b) => b.unitIds)
    if (all.length === 30 && new Set(all).size === 30) ok('DoD：30 个单元零静默丢失', `${new Set(all).size}`)
    else bad('DoD：30 个单元零静默丢失', `${all.length} / ${new Set(all).size}`)
  }

  // 单条就超预算：只截断正文，unitId 必须活着。
  const huge = [{ ...mk(1, 'ch01'), cues: ['超'.repeat(800)] }]
  const tiny = ai.packEvidenceBatches(huge, { maxChars: 700 })
  const survives = tiny.length === 1 && tiny[0].unitIds[0] === 'p1' && tiny[0].promptChars <= 700
  if (survives) ok('超长单条只截断、unitId 保留', `promptChars=${tiny[0].promptChars}`)
  else bad('超长单条只截断、unitId 保留', JSON.stringify(tiny.map((b) => ({ ids: b.unitIds, chars: b.promptChars }))))

  // userHint 必须出现在 prompt 的最高优先级一行里。
  const hinted = ai.buildMapPrompt(batches[0], { phaseLabel: '期末考试', userHint: '第三章不考' })
  if (hinted.includes('最高优先级') && hinted.includes('第三章不考')) ok('userHint 进入最高优先级行')
  else bad('userHint 进入最高优先级行', hinted.slice(0, 200))
  if (hinted.includes('期末考试')) ok('phaseLabel 进入 prompt')
  else bad('phaseLabel 进入 prompt', hinted.slice(0, 120))
}

/* ───────────────── ⑫ Reduce 校准与幻觉回退 ───────────────── */
section('⑫ Reduce 校准与幻觉回退')
{
  const units = [
    { id: 'u1', title: '第一章 烷烃' },
    { id: 'u1s1', title: '1.2 自由基取代' },
    { id: 'u2', title: '第二章 烯烃' },
  ]
  const examHits = new Map([['u1s1', 2]])
  const rows = [
    { unitId: 'u1s1', topic: '自由基取代机理', weight: 0, reason: '没考过' },
    { unitId: 'u_ghost', topic: '自由基取代', weight: 3 },
    { unitId: 'u2', topic: '亲电加成', weight: 2, questionTypes: ['机理题'] },
    { unitId: 'u2', topic: '亲电加成', weight: 3, questionTypes: ['合成题'] },
    { topic: '   ', weight: 9 },
    { unitId: 'u2', topic: '乱权重', weight: 99 },
  ]
  const reduced = ai.reduceAndCalibrate(rows, { units, examHits, userHint: '' })
  const byTopic = Object.fromEntries(reduced.items.map((i) => [i.topic, i]))
  if (byTopic['自由基取代机理']?.weight === 2) ok('真题命中把 0 档抬到 2 档', '0→2')
  else bad('真题命中把 0 档抬到 2 档', JSON.stringify(byTopic['自由基取代机理']))
  if (reduced.calibrated === 1) ok('校准计数正确')
  else bad('校准计数正确', `${reduced.calibrated}`)
  if (byTopic['自由基取代']?.unitId === 'u1s1') ok('幻觉 unitId 回退到标题锚点', byTopic['自由基取代'].unitId)
  else bad('幻觉 unitId 回退到标题锚点', JSON.stringify(byTopic['自由基取代']))
  if (byTopic['亲电加成']?.weight === 3 && byTopic['亲电加成'].questionTypes.length === 2) ok('跨批重复合并并取高权重')
  else bad('跨批重复合并并取高权重', JSON.stringify(byTopic['亲电加成']))
  if (reduced.skipped === 2) ok('空主题/越界权重被丢弃', `skipped=${reduced.skipped}`)
  else bad('空主题/越界权重被丢弃', `skipped=${reduced.skipped}`)
}

/* ───────────────── ⑬ Diff 与 locked 保护 ───────────────── */
section('⑬ Diff 与 locked 保护')
{
  const DSUB = 'chem_diff'
  db.prepare("INSERT INTO subjects (id, name, term, study_phase, status) VALUES (?,?,?,?,?)")
    .run(DSUB, '差异测试', '2026 秋', 'normal', 'active')
  const now = Date.now() / 1000
  const ins = db.prepare(`
    INSERT INTO topic_weights
      (id, subject_id, phase, unit_id, topic_name, weight, source_type, updated, evidence_json, exam_score, locked)
    VALUES (?,?,?,?,?,?,?,?,?,?,?)
  `)
  ins.run('dw_locked', DSUB, 'final', 'u1', '锁定知识点', 3, 'manual', now, '{}', 0, 1)
  ins.run('dw_manual', DSUB, 'final', 'u2', '手动知识点', 1, 'manual', now, '{}', 0, 0)
  ins.run('dw_ppt', DSUB, 'final', 'u3', '旧权重', 1, 'ppt_extracted', now, '{}', 0, 0)

  const items = [
    { unitId: 'u1', topic: '锁定知识点', weight: 0 },
    { unitId: 'u2', topic: '手动知识点', weight: 3 },
    { unitId: 'u3', topic: '旧权重', weight: 3, evidence: { examHits: 2, reason: '真题两次' } },
    { unitId: 'u4', topic: '新知识点', weight: 2 },
    { unitId: 'u5', topic: '建议跳过', weight: 0 },
  ]
  const diff = ai.computeWeightDiff(db, { subjectId: DSUB, phase: 'final', items })
  const status = Object.fromEntries(diff.rows.map((r) => [r.topic, r.status]))
  if (status['锁定知识点'] === 'keptManual' && status['手动知识点'] === 'keptManual') ok('locked 与手动行进入 keptManual')
  else bad('locked 与手动行进入 keptManual', JSON.stringify(status))
  if (status['旧权重'] === 'upgraded' && status['新知识点'] === 'added' && status['建议跳过'] === 'suggestSkip') {
    ok('Diff 状态分类正确', JSON.stringify(diff.summary))
  } else {
    bad('Diff 状态分类正确', JSON.stringify(status))
  }
  if (diff.summary.keptManual === 2 && diff.summary.added === 1 && diff.summary.upgraded === 1 && diff.summary.suggestSkip === 1) {
    ok('Diff 汇总计数正确')
  } else {
    bad('Diff 汇总计数正确', JSON.stringify(diff.summary))
  }

  const applied = ai.applyWeightDiff(db, { subjectId: DSUB, phase: 'final', items })
  const lockedRow = db.prepare('SELECT weight FROM topic_weights WHERE id = ?').get('dw_locked')
  const manualRow = db.prepare('SELECT weight FROM topic_weights WHERE id = ?').get('dw_manual')
  const pptRow = db.prepare('SELECT weight, source_type, evidence_json, exam_score FROM topic_weights WHERE id = ?').get('dw_ppt')
  if (Number(lockedRow.weight) === 3 && Number(manualRow.weight) === 1) ok('默认不覆盖锁定与手动行（写后仍是原值）')
  else bad('默认不覆盖锁定与手动行（写后仍是原值）', `locked=${lockedRow.weight} manual=${manualRow.weight}`)
  if (Number(pptRow.weight) === 3 && pptRow.source_type === 'exam_mapped') ok('真题证据落到 exam_mapped', `score=${pptRow.exam_score}`)
  else bad('真题证据落到 exam_mapped', JSON.stringify(pptRow))
  if (Number(pptRow.exam_score) === 2) ok('exam_score 写入证据命中数')
  else bad('exam_score 写入证据命中数', `${pptRow.exam_score}`)
  if (applied.written === 3 && applied.skipped === 2) ok('写入 3 条 / 跳过 2 条', `${applied.written}/${applied.skipped}`)
  else bad('写入 3 条 / 跳过 2 条', `${applied.written}/${applied.skipped}`)

  // allowOverrideManual=true 只放开手动行，锁定行仍然不动。
  const forced = ai.applyWeightDiff(db, { subjectId: DSUB, phase: 'final', items, allowOverrideManual: true })
  const lockedAfter = db.prepare('SELECT weight FROM topic_weights WHERE id = ?').get('dw_locked').weight
  const manualAfter = db.prepare('SELECT weight FROM topic_weights WHERE id = ?').get('dw_manual').weight
  if (Number(lockedAfter) === 3 && Number(manualAfter) === 3) ok('allowOverrideManual 只放开手动行', `locked=${lockedAfter} manual=${manualAfter}`)
  else bad('allowOverrideManual 只放开手动行', `locked=${lockedAfter} manual=${manualAfter}`)
  if (forced.written === 4) ok('强制覆盖后写入 4 条', `${forced.written}`)
  else bad('强制覆盖后写入 4 条', `${forced.written}`)

  // lock 开关是幂等的：锁 → 开 → 关。
  const lock1 = ai.lockTopicWeight(db, { id: 'dw_ppt', locked: true })
  const lock2 = ai.lockTopicWeight(db, { id: 'dw_ppt', locked: false })
  const lock3 = ai.lockTopicWeight(db, { id: 'nope', locked: true })
  if (lock1.ok === true && lock1.locked === 1 && lock2.locked === 0 && lock3.ok === false) ok('锁定开关幂等且缺 id 时给值不抛')
  else bad('锁定开关幂等且缺 id 时给值不抛', JSON.stringify([lock1, lock2, lock3]))

  // 列表要把证据/分数/锁带出来，前端才画得出「为什么」。
  const listed = ai.listTopicWeights(db, { subjectId: DSUB, phase: 'final' })
  const oldRow = listed.find((r) => r.topic === '旧权重')
  if (oldRow && oldRow.evidence?.examHits === 2 && oldRow.examScore === 2 && typeof oldRow.locked === 'boolean') {
    ok('listTopicWeights 带出 evidence/examScore/locked')
  } else {
    bad('listTopicWeights 带出 evidence/examScore/locked', JSON.stringify(oldRow))
  }
}

/* ───────────────── ⑭ 预演不写库 ───────────────── */
section('⑭ 预演不写库')
{
  const before = ai.listTopicWeights(db, { subjectId: 'chem_diff', phase: 'final' }).length
  const preview = await ai.extractTopicWeights(db, null, {
    subjectId: 'chem_diff',
    phase: 'final',
    vaultRoot,
    dryRun: true,
  })
  if (preview.ok === false && preview.code === 'AI_UNAVAILABLE') ok('无模型时预演同样返回 AI_UNAVAILABLE 值')
  else bad('无模型时预演同样返回 AI_UNAVAILABLE 值', JSON.stringify(preview))
  const after = ai.listTopicWeights(db, { subjectId: 'chem_diff', phase: 'final' }).length
  if (before === after) ok('失败路径不写库')
  else bad('失败路径不写库', `${before} → ${after}`)
}

/* ───────────────── 汇总 ───────────────── */
db.close()
try { rmSync(work, { recursive: true, force: true }) } catch { /* temp dir */ }

const failed = results.filter((r) => !r.pass)
console.log('')
if (failed.length === 0) {
  console.log(`✔ verify-ai：${results.length} 项全部通过`)
  process.exit(0)
}
console.log(`✘ verify-ai：${failed.length} / ${results.length} 项失败`)
for (const f of failed) console.log(`   · ${f.name}${f.detail ? ` — ${f.detail}` : ''}`)
process.exit(1)
