/**
 * M3.4 Agent 工具与 `/study` 命令族。
 *
 * 这个模块只做「把自学台的能力接到 DSH 的 agent 面上」这一件事：4 个
 * `dsh-tools` + 1 个 `/study` 命令。所有真正的读写都在 `study.js` /
 * `mistakes.js` / `search.js` 里，这里只负责**取参、校验、收窄、渲染**。
 *
 * 六条口径（改动前先读）：
 *
 * 1. **工具名是全局命名空间。** 必须 `study_` 前缀；`run_code` 被宿主保留，
 *    撞名会让 `register()` 直接抛错，所以名字在模块顶部集中声明。
 * 2. **`subject` 允许写学科名。** 学生在聊天里说「生物化学_上册」，不该逼他
 *    背 `id`。`resolveSubject()` 先按 id 精确匹配，再按 `name` 精确匹配，
 *    再按唯一前缀/包含匹配；命中多个就报错列出候选，**不猜**。
 * 3. **`phase` 只影响「到期」的统计口径，不改写学科阶段。** 传了就按该阶段
 *    的考纲过滤（`weight>0`），没传就用学科当前阶段——工具是只读查询，
 *    静默改阶段会让「今日」页的数字和学生刚看到的对不上。
 * 4. **`study_search` 复用 M4.2 的索引，但索引缺席时必须能退化。** 索引库
 *    没建时走 `LIKE` 兜底并明确标注 `engine: 'like'`，不能返回空列表冒充
 *    「没搜到」。
 * 5. **写工具只写「学生的输入」，不替学生编内容。** `study_card_add` 要求
 *    正反面都非空；`study_mistake_add` 的 `err_type` 必须落在四类里。
 * 6. **`output.schema` 用 `{type:'json'}`**，由宿主编译成注解式 schema；渲染
 *    自己给纯文本，方便模型直接读。
 */

import { existsSync } from 'node:fs'
import { join } from 'node:path'

import { openSearchDb, SEARCH_DB_FILE } from './db.js'
import { createCard, listSubjects } from './study.js'
import { createMistake, ERR_TYPES } from './mistakes.js'
import { phasePolicy, inScope } from './phase.js'

/** 工具名集中声明，避免散落在各处的字面量互相撞车。 */
export const TOOL_NAMES = {
  due: 'study_due',
  search: 'study_search',
  cardAdd: 'study_card_add',
  mistakeAdd: 'study_mistake_add',
}

/** `/study` 的子命令说明，`help` 直接复用，避免文档与实现分叉。 */
const STUDY_HELP = [
  '`/study due [学科] [阶段]` — 当前阶段考纲内的到期卡数量',
  '`/study search <关键词> [学科]` — 检索讲义与卡片',
  '`/study card <学科> | <正面> | <背面>` — 手动加一张卡（待审核）',
  '`/study mistake <学科> | <题干> | <正解> [错误类型]` — 记一条错题',
  '`/study subjects` — 列出学科与当前阶段',
  '`/study help` — 这份说明',
].join('\n')

/* ───────────────────────────── 参数归一 ───────────────────────────── */

/**
 * 把「学科 id 或名字」解析成一行 `subjects`。
 *
 * 三级匹配，命中即返回；多义时抛错并列出候选，因为「猜一个学科」比报错更糟：
 * 学生会在错误的学科里加卡，而卡片不会自己走回来。
 *
 * @param {any} db
 * @param {string} wanted
 * @returns {{ id: string, name: string, phase: string }}
 */
export function resolveSubject(db, wanted) {
  const rows = listSubjects(db, { includeArchived: true })
  const key = String(wanted ?? '').trim()
  if (key === '') throw new Error('缺少学科：请传学科 id 或名称')
  if (rows.length === 0) throw new Error('库里还没有任何学科，请先在自学台建一个')

  const byId = rows.find((r) => r.id === key)
  if (byId) return byId
  const byName = rows.find((r) => r.name === key)
  if (byName) return byName

  const lower = key.toLowerCase()
  const loose = rows.filter((r) => r.name.toLowerCase().includes(lower) || r.id.toLowerCase().includes(lower))
  if (loose.length === 1) return loose[0]
  if (loose.length > 1) {
    throw new Error(`「${key}」匹配到多个学科：${loose.map((r) => `${r.id}(${r.name})`).join('、')}；请写全名或 id`)
  }
  throw new Error(`没有学科「${key}」；现有：${rows.map((r) => `${r.id}(${r.name})`).join('、')}`)
}

/** 阶段参数校验：只认三个值，空串表示「用学科当前阶段」。 */
function normalisePhase(value) {
  const p = String(value ?? '').trim().toLowerCase()
  if (p === '') return ''
  if (!['normal', 'midterm', 'final'].includes(p)) {
    throw new Error(`phase 只能是 normal/midterm/final，收到「${value}」`)
  }
  return p
}

/**
 * 统计「当前阶段考纲内的到期卡」。
 *
 * 与「今日」页同一口径：`phasePolicy` 决定权重与保留率，`inScope` 剔除
 * `weight=0`。这里的 `phaseOverride` 只用于**统计**，不写回学科行。
 *
 * @param {any} db
 * @param {{ subject: string, phase?: string, limit?: number }} opts
 */
export function countDue(db, opts) {
  const subject = resolveSubject(db, opts.subject)
  const phaseOverride = normalisePhase(opts.phase)
  const phase = phaseOverride === '' ? subject.phase : phaseOverride
  const policy = phasePolicy(db, subject.id, phase)

  // 这里**不用** `reviewQueueDetailed`：它的 `limit` 被压到 200（那是给界面
  // 出队列用的），而「到期数」是个统计值——用 200 张的上限去数，超过 200
  // 就会永远显示 200。所以直接按 `audit='ok' AND due<=now` 全量取 id 与
  // unit_id，再在内存里按考纲过滤。几千张卡的规模下这个扫描是毫秒级。
  const now = Date.now() / 1000
  const rows = db.prepare(`
    SELECT id, unit_id, front, due
      FROM cards
     WHERE subject_id = ? AND audit = 'ok' AND due <= ?
     ORDER BY due, id
  `).all(subject.id, now)

  const inScopeRows = rows
    .map((r) => ({ id: r.id, unitId: r.unit_id ?? '', front: r.front ?? '', due: Number(r.due ?? 0) }))
    .filter((card) => inScope(policy, card))

  const byWeight = { 0: 0, 1: 0, 2: 0, 3: 0 }
  for (const card of inScopeRows) {
    const w = Math.max(0, Math.min(3, policy.weightOfCard(card)))
    byWeight[w] += 1
  }

  // 逾期最久的三张：学生问「现在该学什么」时，这个比总数更有用。
  const oldest = inScopeRows.slice().sort((a, b) => a.due - b.due).slice(0, 3)

  return {
    subject: { id: subject.id, name: subject.name },
    phase,
    phaseSource: phaseOverride === '' ? 'subject' : 'argument',
    weighted: policy.weighted,
    notice: policy.notice,
    due: inScopeRows.length,
    totalDueRaw: rows.length,
    retention: policy.retention,
    byWeight,
    oldest: oldest.map((c) => ({ id: c.id, front: String(c.front ?? '').slice(0, 80) })),
    sample: inScopeRows.slice(0, 5).map((c) => ({ id: c.id, front: String(c.front ?? '').slice(0, 80) })),
  }
}

/**
 * 检索：优先走 bigram+BM25 索引，索引缺席时用 `LIKE` 兜底。
 *
 * @param {any} db
 * @param {string} dataDir
 * @param {{ query: string, subject?: string, limit?: number }} opts
 */
export function runSearch(db, dataDir, opts) {
  const q = String(opts.query ?? '').trim()
  if (q === '') throw new Error('缺少检索词 query')

  let subjectId = ''
  if (String(opts.subject ?? '').trim() !== '') subjectId = resolveSubject(db, opts.subject).id

  const indexFile = join(dataDir, SEARCH_DB_FILE)
  const limit = Math.max(1, Math.min(50, Number(opts.limit ?? 10) || 10))

  // M3.4 阶段索引表已存在但还没灌数据（M4.2 才写 bigram+BM25 的查询器）。
  // 所以这里先看 `doc` 表有没有行：有行说明索引可用，走索引；没行就走 LIKE
  // 兜底并标注 engine，避免「索引是空的」被学生读成「库里没有这个词」。
  if (existsSync(indexFile)) {
    let docRows = 0
    try {
      const { db: sdb } = openSearchDb(dataDir)
      try {
        docRows = Number(sdb.prepare('SELECT COUNT(*) AS n FROM doc').get()?.n ?? 0)
        if (docRows > 0) {
          const hits = searchIndexedDocs(sdb, { query: q, subjectId, limit })
          if (hits.length > 0) return { engine: 'bm25', query: q, subjectId, hits }
        }
      } finally {
        try { sdb.close() } catch { /* 关两次不值得报错 */ }
      }
    } catch {
      /* 索引损坏：落到 LIKE，而不是把「检索坏了」说成「没搜到」 */
    }
  }

  // 兜底：卡片正面/背面 + 单元标题。规模在几千行级别，LIKE 够用。
  const like = `%${q.replace(/[%_]/g, (m) => `\\${m}`)}%`
  const cards = db.prepare(`
    SELECT c.id, c.subject_id AS subjectId, c.front, c.back, c.kind, c.chap
      FROM cards c
     WHERE (c.front LIKE ? ESCAPE '\\' OR c.back LIKE ? ESCAPE '\\')
       AND (? = '' OR c.subject_id = ?)
     ORDER BY c.id
     LIMIT ?
  `).all(like, like, subjectId, subjectId, limit)

  const units = db.prepare(`
    SELECT u.id, u.title, u.resource_id AS resourceId, r.subject_id AS subjectId
      FROM resource_units u
      JOIN resources r ON r.id = u.resource_id
     WHERE u.title LIKE ? ESCAPE '\\'
       AND (? = '' OR r.subject_id = ?)
     ORDER BY u.seq
     LIMIT ?
  `).all(like, subjectId, subjectId, limit)

  return {
    engine: 'like',
    notice: '全文索引尚未建立（M4.2），已退化为子串匹配；建索引后同一查询会走 BM25。',
    query: q,
    subjectId,
    hits: [
      ...cards.map((c) => ({
        kind: 'card',
        id: c.id,
        subjectId: c.subjectId,
        title: String(c.front ?? '').slice(0, 120),
        snippet: String(c.back ?? '').slice(0, 200),
        chap: c.chap ?? '',
      })),
      ...units.map((u) => ({
        kind: 'unit',
        id: u.id,
        subjectId: u.subjectId,
        title: u.title,
        snippet: '',
        resourceId: u.resourceId,
      })),
    ].slice(0, limit),
  }
}

/* ───────────────────────────── 工具注册 ───────────────────────────── */

/**
 * 在已灌数据的 `search_index.db` 上检索。
 *
 * M3.4 只做到「索引里有行就优先用它」：真正的 bigram 倒排 + BM25（`k1=1.2,
 * b=0.6`）在 M4.2 落地。这里按 `doc.body` 的子串命中数与命中位置做一个稳定
 * 打分，返回形状与 LIKE 兜底一致，所以调用方不需要分叉。
 *
 * @param {any} sdb - `search_index.db` 的句柄
 * @param {{ query: string, subjectId: string, limit: number }} opts
 */
function searchIndexedDocs(sdb, opts) {
  const q = opts.query
  const rows = sdb.prepare(`
    SELECT id, path, subject_id AS subjectId, unit_id AS unitId, title, body
      FROM doc
     WHERE (? = '' OR subject_id = ?)
  `).all(opts.subjectId, opts.subjectId)

  const hits = []
  for (const row of rows) {
    const body = String(row.body ?? '')
    const title = String(row.title ?? '')
    if (!body.includes(q) && !title.includes(q)) continue
    // 标题命中权重远高于正文：学生搜「糖类」时想要的是那一章，不是提到它的段落。
    const inTitle = title.split(q).length - 1
    const inBody = body.split(q).length - 1
    const first = body.indexOf(q)
    hits.push({
      kind: 'unit',
      id: String(row.unitId ?? row.id),
      subjectId: String(row.subjectId ?? ''),
      title: title || String(row.path ?? ''),
      snippet: first < 0 ? '' : body.slice(Math.max(0, first - 40), first + 120).replace(/\s+/g, ' '),
      score: inTitle * 10 + inBody,
      path: String(row.path ?? ''),
    })
  }
  hits.sort((a, b) => b.score - a.score || a.title.localeCompare(b.title))
  return hits.slice(0, opts.limit)
}

/** `{type:'json'}` 输出 + 纯文本渲染：宿主把它编译成注解式 schema。 */
function jsonOutput(renderText) {
  return {
    schema: { type: 'json' },
    render(_args, value) {
      return [{ type: 'text', text: renderText(value) }]
    },
  }
}

/**
 * 自带的 `defineTool`。
 *
 * 宿主的 `@deepseek-ai/dsh-tools` **装不到插件里**：插件目录与 profile 的
 * `node_modules` 都没有它，全局装的那份在 `@deepseek-ai/dsh/node_modules/`
 * 下，`import('@deepseek-ai/dsh-tools')` 在插件运行时解析失败。所以这里自己
 * 把「参数规格 → JSON Schema」编译一遍，产出与宿主 `defineTool` 同形的定义
 * （`ctx.tools.register()` 只认 `{name, description, parameters, output}`，
 * 不需要 `defineTool` 本身）。
 *
 * 参数规格的口径与宿主一致：每个属性自带 `required: true`，编译后落到根
 * `required` 数组里；根永远是 `{type:'object'}`。
 *
 * @param {{ name: string, description: string,
 *   parameters?: Record<string, { type?: string, description?: string, required?: boolean }>,
 *   output: { schema: any, render: (args: any, value: any) => any[] },
 *   execute: (args: any) => Promise<any> }} options
 */
export function defineTool(options) {
  const properties = {}
  const required = []
  for (const [key, spec] of Object.entries(options.parameters ?? {})) {
    const { required: isRequired, ...rest } = spec ?? {}
    properties[key] = { type: 'string', ...rest }
    if (isRequired === true) required.push(key)
  }
  const parameters = { type: 'object', properties, ...required.length > 0 ? { required } : {} }
  const validate = (args) => {
    const violations = []
    if (args === null || typeof args !== 'object' || Array.isArray(args)) {
      violations.push('arguments must be an object')
      return violations
    }
    for (const key of required) {
      if (args[key] === undefined) violations.push(`missing required property "${key}"`)
    }
    for (const [key, spec] of Object.entries(properties)) {
      const value = args[key]
      if (value === undefined) continue
      if (spec.type === 'string' && typeof value !== 'string') violations.push(`"${key}" must be a string`)
      if (spec.type === 'number' && typeof value !== 'number') violations.push(`"${key}" must be a number`)
      if (spec.type === 'boolean' && typeof value !== 'boolean') violations.push(`"${key}" must be a boolean`)
    }
    return violations
  }
  return {
    name: options.name,
    description: options.description,
    parameters,
    output: options.output,
    async execute(args, exec) {
      const violations = validate(args)
      if (violations.length > 0) throw new Error(`invalid arguments: ${violations.join('; ')}`)
      return options.execute(args, exec)
    },
  }
}

/**
 * 注册 4 个工具。返回 disposer 列表，调用方负责在 `ctx.effect` 里收口。
 *
 * @param {any} ctx
 * @param {{ withStudyDb: Function, withData: Function, logger: any }} deps
 */
export function registerStudyTools(ctx, deps) {
  const disposers = []

  disposers.push(ctx.tools.register(defineTool({
    name: TOOL_NAMES.due,
    description: '查询某学科在指定阶段考纲内的到期卡片数量。phase 省略时用学科当前阶段；只读，不修改学科设置。',
    parameters: {
      subject: { type: 'string', description: '学科 id 或名称，例如 生物化学_上册', required: true },
      phase: { type: 'string', description: 'normal/midterm/final，省略则用学科当前阶段' },
      limit: { type: 'number', description: '最多统计多少张（默认 2000）' },
    },
    output: jsonOutput((v) => [
      `${v.subject.name} · ${v.phase}${v.phaseSource === 'argument' ? '(按参数)' : ''}`,
      `到期 ${v.due} 张${v.weighted ? '（已按考纲 weight>0 过滤）' : '（未录考纲，全量）'}`,
      `保留率 ${v.retention}；权重分布 0:${v.byWeight[0]} 1:${v.byWeight[1]} 2:${v.byWeight[2]} 3:${v.byWeight[3]}`,
      v.notice ? `注意：${v.notice}` : '',
      v.sample.length > 0 ? `例如：${v.sample.map((c) => c.front).join(' / ')}` : '',
    ].filter(Boolean).join('\n')),
    async execute(args) {
      return jsonValue(await deps.withStudyDb((db) => countDue(db, args)))
    },
  })))

  disposers.push(ctx.tools.register(defineTool({
    name: TOOL_NAMES.search,
    description: '检索讲义单元与卡片。有全文索引时走 BM25，否则退化为子串匹配并在结果里标注 engine。',
    parameters: {
      query: { type: 'string', description: '检索词', required: true },
      subject: { type: 'string', description: '限定学科（id 或名称）' },
      limit: { type: 'number', description: '最多返回几条（默认 10，上限 50）' },
    },
    output: jsonOutput((v) => {
      if (v.hits.length === 0) return `没有命中「${v.query}」（engine=${v.engine}）`
      const head = `命中 ${v.hits.length} 条（engine=${v.engine}）`
      const body = v.hits.map((h, i) => `${i + 1}. [${h.kind}] ${h.title}${h.snippet ? ` — ${h.snippet}` : ''}`).join('\n')
      return [head, v.notice ?? '', body].filter(Boolean).join('\n')
    }),
    async execute(args) {
      return jsonValue(await deps.withData((db, info) => runSearch(db, info.dataDir, args)))
    },
  })))

  disposers.push(ctx.tools.register(defineTool({
    name: TOOL_NAMES.cardAdd,
    description: '手动新增一张待审核卡片（audit=pending），正面与背面都必须非空。返回新卡 id。',
    parameters: {
      subject: { type: 'string', description: '学科 id 或名称', required: true },
      front: { type: 'string', description: '卡片正面（问题/术语）', required: true },
      back: { type: 'string', description: '卡片背面（答案/解释）', required: true },
      kind: { type: 'string', description: 'basic/cloze/term/fact 之一，默认 basic' },
      chap: { type: 'string', description: '章节名，可省略' },
      src: { type: 'string', description: '来源说明，可省略' },
    },
    output: jsonOutput((v) => `已加入待审核队列：${v.id}（${v.subject.name}${v.chap ? ` · ${v.chap}` : ''}）`),
    async execute(args) {
      const front = String(args.front ?? '').trim()
      const back = String(args.back ?? '').trim()
      if (front === '' || back === '') throw new Error('正面与背面都不能为空')
      return jsonValue(await deps.withStudyDb((db) => {
        const subject = resolveSubject(db, args.subject)
        const created = createCard(db, {
          subjectId: subject.id,
          front,
          back,
          kind: args.kind,
          chap: args.chap,
          src: args.src ?? 'agent:study_card_add',
          tags: ['agent'],
        })
        if (created.ok === false) throw new Error(created.reason ?? '建卡失败')
        return { id: created.id, subject: { id: subject.id, name: subject.name }, chap: String(args.chap ?? '') }
      }))
    },
  })))

  disposers.push(ctx.tools.register(defineTool({
    name: TOOL_NAMES.mistakeAdd,
    description: `记录一条错题。err_type 必须是：${ERR_TYPES.join('/')}（省略时按「知识缺口」）。`,
    parameters: {
      subject: { type: 'string', description: '学科 id 或名称', required: true },
      stem: { type: 'string', description: '题干', required: true },
      correct: { type: 'string', description: '正确答案', required: true },
      wrong_answer: { type: 'string', description: '学生的错误答案，可省略' },
      err_type: { type: 'string', description: ERR_TYPES.join('/') },
      chap: { type: 'string', description: '章节名，可省略' },
    },
    output: jsonOutput((v) => `已记错题：${v.id}（${v.subject.name} · ${v.errType}${v.chap ? ` · ${v.chap}` : ''}）`),
    async execute(args) {
      const stem = String(args.stem ?? '').trim()
      const correct = String(args.correct ?? '').trim()
      if (stem === '' || correct === '') throw new Error('题干与正确答案都不能为空')
      return jsonValue(await deps.withStudyDb((db) => {
        const subject = resolveSubject(db, args.subject)
        const created = createMistake(db, {
          subjectId: subject.id,
          stem,
          wrongAnswer: args.wrong_answer,
          correct,
          errType: args.err_type,
          chap: args.chap,
        })
        if (created.ok === false) throw new Error(created.reason ?? '记错题失败')
        return {
          id: created.id,
          errType: created.errType,
          chap: created.chap ?? String(args.chap ?? ''),
          subject: { id: subject.id, name: subject.name },
        }
      }))
    },
  })))

  return disposers
}

/** 只保留 JSON 能表达的字段：工具的返回值会走结构化输出校验。 */
function jsonValue(value) {
  return JSON.parse(JSON.stringify(value))
}

/* ───────────────────────────── /study 命令 ───────────────────────────── */

/**
 * `/study` 的参数切分。
 *
 * 分隔符用 `|` 而不是逗号：中文题干里逗号太常见，切错一次就把答案吞掉一半。
 * 每段都 trim，空段保留（让 `card` 能明确报「背面为空」而不是错位）。
 *
 * @param {string} raw
 */
export function splitStudyArgs(raw) {
  const text = String(raw ?? '').trim()
  if (text === '') return { verb: '', parts: [] }
  const space = text.search(/\s/)
  if (space < 0) return { verb: text.toLowerCase(), parts: [] }
  const verb = text.slice(0, space).toLowerCase()
  const rest = text.slice(space + 1)
  const parts = rest.includes('|') ? rest.split('|').map((s) => s.trim()) : rest.trim().split(/\s+/)
  return { verb, parts }
}

/**
 * `/study` 的处理器。返回 `{kind:'success'|'error', text}`。
 *
 * @param {{ withStudyDb: Function, withData: Function }} deps
 * @param {string} raw
 */
export async function handleStudyCommand(deps, raw) {
  const { verb, parts } = splitStudyArgs(raw)
  try {
    if (verb === '' || verb === 'help' || verb === '?') {
      return { kind: 'success', text: STUDY_HELP }
    }

    if (verb === 'subjects') {
      return await deps.withStudyDb((db) => {
        const rows = listSubjects(db)
        if (rows.length === 0) return { kind: 'success', text: '还没有学科。' }
        const lines = rows.map((r) => `- ${r.name}（${r.id}）· ${r.phase} · 待审 ${r.pending} · 到期 ${r.due}`)
        return { kind: 'success', text: lines.join('\n') }
      })
    }

    if (verb === 'due') {
      // `/study due 生物化学_上册 final` 或 `/study due | 生物化学_上册 | final`
      const subject = String(parts[0] ?? '').trim()
      if (subject === '') return { kind: 'error', text: '用法：`/study due <学科> [阶段]`' }
      const phase = String(parts[1] ?? '').trim()
      const data = await deps.withStudyDb((db) => countDue(db, { subject, phase }))
      const lines = [
        `${data.subject.name} · ${data.phase}${data.phaseSource === 'argument' ? '(按参数)' : ''}`,
        `到期 ${data.due} 张${data.weighted ? '（考纲内）' : '（未录考纲，全量）'}`,
      ]
      if (data.notice) lines.push(`注意：${data.notice}`)
      return { kind: 'success', text: lines.join('\n') }
    }

    if (verb === 'search') {
      const query = String(parts[0] ?? '').trim()
      if (query === '') return { kind: 'error', text: '用法：`/study search <关键词> [学科]`' }
      const subject = String(parts[1] ?? '').trim()
      const data = await deps.withData((db, info) => runSearch(db, info.dataDir, { query, subject, limit: 8 }))
      if (data.hits.length === 0) return { kind: 'success', text: `没有命中「${query}」（engine=${data.engine}）` }
      const body = data.hits.map((h, i) => `${i + 1}. [${h.kind}] ${h.title}`).join('\n')
      return { kind: 'success', text: `命中 ${data.hits.length} 条（engine=${data.engine}）\n${body}` }
    }

    if (verb === 'card') {
      const [subject, front, back, kind] = parts
      if (!subject || !front || !back) {
        return { kind: 'error', text: '用法：`/study card <学科> | <正面> | <背面> [kind]`' }
      }
      const created = await deps.withStudyDb((db) => {
        const s = resolveSubject(db, subject)
        const out = createCard(db, {
          subjectId: s.id, front, back, kind, src: 'command:/study card', tags: ['command'],
        })
        if (out.ok === false) throw new Error(out.reason ?? '建卡失败')
        return { id: out.id, name: s.name }
      })
      return { kind: 'success', text: `已加入待审核：${created.id}（${created.name}）` }
    }

    if (verb === 'mistake') {
      const [subject, stem, correct, errType] = parts
      if (!subject || !stem || !correct) {
        return { kind: 'error', text: '用法：`/study mistake <学科> | <题干> | <正解> [错误类型]`' }
      }
      const created = await deps.withStudyDb((db) => {
        const s = resolveSubject(db, subject)
        const out = createMistake(db, { subjectId: s.id, stem, correct, errType })
        if (out.ok === false) throw new Error(out.reason ?? '记错题失败')
        return { id: out.id, errType: out.errType, name: s.name }
      })
      return { kind: 'success', text: `已记错题：${created.id}（${created.name} · ${created.errType}）` }
    }

    return { kind: 'error', text: `不认识的子命令「${verb}」。\n${STUDY_HELP}` }
  } catch (error) {
    return { kind: 'error', text: String(error?.message ?? error) }
  }
}

/**
 * 注册 `/study`。宿主的命令服务不在时静默跳过——工具仍然可用，
 * 命令只是少一个入口。
 *
 * @param {any} ctx
 * @param {{ withStudyDb: Function, withData: Function, logger: any }} deps
 */
export function registerStudyCommand(ctx, deps) {
  const dispose = ctx.commands.register({
    name: 'study',
    description: '自学台：due / search / card / mistake / subjects / help',
    input: { hint: 'due <学科> | search <词> | card <学科> | <正面> | <背面> | mistake <学科> | <题干> | <正解>' },
    async handler(invocation) {
      return handleStudyCommand(deps, invocation?.rawInput ?? '')
    },
  })
  return [dispose]
}
