/**
 * Host AI surface for dsh-selfstudy (plan §1.2 第 5 条 / §M2.2).
 *
 * Three jobs, one module:
 *
 * 1. **Streaming proxy.** The desk talks to the harness LLM through
 *    `/selfstudy/api/ai/stream`, which relays text deltas as SSE. Nothing here
 *    imports `@deepseek-ai/dsh-llm`: the service is read structurally off the
 *    cordis context (`ctx.get('llm')`), exactly like `dsh-better-sidebar` does,
 *    so the plugin still boots on a deployment that never mounted an LLM.
 * 2. **Chemistry output convention.** The system prompt pins the contract the
 *    front end already renders: `\ce{}` for reactions, ```` ```smiles ```` for
 *    structures, `$..$` for math. Rendering is KaTeX + SmilesDrawer, offline.
 * 3. **Syllabus weights.** `topic_weights` rows are produced two ways — the
 *    model reads a `slides` outline (`ppt_extracted`), or the student stars
 *    topics by hand (`manual`). The manual path must work with no model at
 *    all, so every AI failure is a *value* (`{ ok:false, reason }`), never a
 *    throw that could take the route down.
 */

import { readFile } from 'node:fs/promises'
import { join } from 'node:path'

import { transact } from './db.js'
import { readVaultBody } from './md-normalizer.js'

/**
 * 解析 `resource_units.heading_outline`（v17 由编译器落库的标题树）。
 *
 * 形状是 `[{ level, text }, …]`；脏数据一律当空数组——大纲宁可用正文兜底，
 * 也不要因为一条坏 JSON 让整份大纲挂掉。
 *
 * @param {unknown} raw
 * @returns {{ level: number, text: string }[]}
 */
function parseStoredHeadings(raw) {
  if (raw === null || raw === undefined || raw === '') return []
  try {
    const parsed = JSON.parse(String(raw))
    if (!Array.isArray(parsed)) return []
    return parsed
      .filter((h) => h && typeof h.text === 'string' && h.text.trim() !== '')
      .map((h) => ({ level: Math.min(6, Math.max(1, Number(h.level) || 2)), text: h.text.trim() }))
  } catch {
    return []
  }
}

/** Phases a syllabus can be written for. `normal` carries no weights. */
export const WEIGHT_PHASES = ['midterm', 'final']

/** Four levels, per the plan: 0 跳过 / 1 速览 / 2 常规 / 3 深挖. */
export const WEIGHT_LEVELS = [0, 1, 2, 3]

/** Output budget for one syllabus extraction. */
const EXTRACT_MAX_TOKENS = 2048

/** Output budget for one streaming answer. */
const CHAT_MAX_TOKENS = 1600

/** Hard deadline for the non-streaming extraction call. */
const EXTRACT_TIMEOUT_MS = 120_000

/** Hard deadline for one streaming answer, measured on the whole relay. */
const CHAT_TIMEOUT_MS = 180_000

/** How much slide text one extraction prompt may carry. */
const OUTLINE_CHAR_BUDGET = 12_000

/**
 * The prompt contract the desk renders. Kept in one place because both the
 * chat relay and the syllabus extractor depend on it: a model that answers in
 * `\ce{...}` and fenced `smiles` needs no post-processing.
 */
export const CHEM_SYSTEM_PROMPT = [
  '你是 DeepSeek Harness 自学插件里的学科助教，用简体中文回答。',
  '排版约定（前端离线渲染，必须遵守）：',
  '1. 化学反应用 mhchem：$\\ce{2H2 + O2 -> 2H2O}$，不要写成图片或纯文本。',
  '2. 有机/生化结构式用 ```smiles 代码块包住一行 SMILES，代码块内只放一行 SMILES，例如乙酸写作 CC(=O)O。',
  '3. 数学公式用 $...$（行内）或 $$...$$（独立成行）。',
  '4. 结论先行，再给推导；不确定的地方直接说明不确定。',
].join('\n')

/* ───────────────────────── 服务发现与降级 ───────────────────────── */

/**
 * Read a service without letting cordis' property accessor throw.
 * @param {any} scope
 * @param {string} name
 */
function serviceOrUndefined(scope, name) {
  try {
    if (typeof scope?.get === 'function') {
      const viaGet = scope.get(name)
      if (viaGet !== undefined) return viaGet
    }
  } catch {
    /* fall through to the property read */
  }
  try {
    return Reflect.get(scope, name)
  } catch {
    return undefined
  }
}

/**
 * Resolve the route this deployment would use for an auxiliary call.
 *
 * `available:false` is a normal state (headless test host, no key configured),
 * and it always carries a human-readable `reason` so the desk can print
 * 「AI 不可用：…」 instead of an empty spinner.
 *
 * @param {any} scope - context carrying `llm` / `agentDefaultModel`.
 * @returns {{ available: boolean, reason: string, llm?: any, provider?: string,
 *   model?: string, reasoningEffort?: string }}
 */
export function resolveAiRoute(scope) {
  const llm = serviceOrUndefined(scope, 'llm')
  if (llm === undefined || typeof llm.stream !== 'function') {
    return { available: false, reason: '宿主未挂载 LLM 服务' }
  }
  const selection = serviceOrUndefined(scope, 'agentDefaultModel')?.currentSelection?.()
  const provider = typeof selection?.provider === 'string' ? selection.provider.trim() : ''
  const model = typeof selection?.model === 'string' ? selection.model.trim() : ''
  if (provider === '' || model === '') {
    return { available: false, reason: '未配置默认模型（设置 → 模型）', llm }
  }
  const effort = typeof selection?.reasoningEffort === 'string' ? selection.reasoningEffort : undefined
  return { available: true, reason: '', llm, provider, model, reasoningEffort: effort }
}

/** Public, serialisable view of {@link resolveAiRoute} for the desk header. */
export function aiStatus(scope) {
  const route = resolveAiRoute(scope)
  return {
    ok: true,
    available: route.available,
    reason: route.reason,
    provider: route.provider ?? '',
    model: route.model ?? '',
  }
}

/**
 * The reasoning effort to request: the LOWEST the model advertises.
 *
 * A high default burns the whole output budget on deliberation and returns an
 * empty message; a model with no reasoning support rejects the field outright
 * (`UNSUPPORTED_REASONING_EFFORT`). Both cases end in `undefined` = omit it.
 * @param {any} llm
 * @param {string} provider
 * @param {string} model
 */
async function lowestEffort(llm, provider, model) {
  if (typeof llm.resolveModelInfo !== 'function') return undefined
  try {
    const info = await Promise.resolve(llm.resolveModelInfo(provider, model)).catch(() => undefined)
    const efforts = info?.reasoning?.efforts
    if (!Array.isArray(efforts) || efforts.length === 0) return undefined
    const order = ['minimal', 'low', 'medium', 'high', 'max']
    const ranked = efforts
      .map((e) => (typeof e === 'string' ? e : e?.id))
      .filter((e) => typeof e === 'string')
    ranked.sort((a, b) => {
      const ia = order.indexOf(a)
      const ib = order.indexOf(b)
      return (ia < 0 ? order.length : ia) - (ib < 0 ? order.length : ib)
    })
    return ranked[0]
  } catch {
    return undefined
  }
}

/**
 * One text generation, relayed as an async iterable of deltas.
 *
 * Chunks are read structurally (`{ type:'text-delta', text }`) rather than
 * through `BlockAssembler`, because that class lives in a package this plugin
 * deliberately does not depend on. Reasoning deltas are surfaced separately so
 * the desk can show them greyed out instead of mixing them into the answer.
 *
 * @param {any} scope
 * @param {{ system?: string, prompt: string, maxTokens?: number,
 *   signal?: AbortSignal, timeoutMs?: number }} opts
 * @returns {AsyncGenerator<{ type: 'text'|'reasoning', text: string } | { type: 'done', finish: string }>}
 */
export async function* streamText(scope, opts) {
  const route = resolveAiRoute(scope)
  if (!route.available) {
    const error = new Error(route.reason)
    error.code = 'AI_UNAVAILABLE'
    throw error
  }
  const llm = route.llm
  const effort = await lowestEffort(llm, route.provider, route.model)
  const controller = new AbortController()
  const timeout = setTimeout(
    () => controller.abort(new Error('AI 超时')),
    opts.timeoutMs ?? CHAT_TIMEOUT_MS,
  )
  const onAbort = () => controller.abort(new Error('客户端已断开'))
  opts.signal?.addEventListener('abort', onAbort, { once: true })

  try {
    const stream = llm.stream({
      provider: route.provider,
      model: route.model,
      messages: [{ role: 'user', content: [{ type: 'text', text: opts.prompt }] }],
      system: opts.system ?? CHEM_SYSTEM_PROMPT,
      maxTokens: opts.maxTokens ?? CHAT_MAX_TOKENS,
      signal: controller.signal,
      ...(effort === undefined ? {} : { reasoningEffort: effort }),
    })
    for await (const chunk of stream) {
      if (chunk?.type === 'text-delta' && typeof chunk.text === 'string' && chunk.text !== '') {
        yield { type: 'text', text: chunk.text }
      } else if (chunk?.type === 'reasoning-delta' && typeof chunk.text === 'string' && chunk.text !== '') {
        yield { type: 'reasoning', text: chunk.text }
      } else if (chunk?.type === 'finish') {
        yield { type: 'done', finish: String(chunk.reason ?? 'stop') }
      }
    }
  } finally {
    clearTimeout(timeout)
    opts.signal?.removeEventListener?.('abort', onAbort)
  }
}

/* ───────────────────────── 考纲权重：读写 ───────────────────────── */

/** @param {unknown} value */
function clampWeight(value) {
  const n = Math.round(Number(value))
  if (!Number.isFinite(n)) return null
  if (n < 0 || n > 3) return null
  return n
}

/** @param {unknown} value */
function cleanTopic(value) {
  return String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, 200)
}

/**
 * One source line → one outline line.
 *
 * Slide units are Markdown, but `notes` and `exam_sample` units are HTML
 * documents (see the M1 vault layout), so an `<h2>第一章</h2>` has to become
 * `## 第一章` before it can serve as a heading. Anything else keeps its text
 * with the tags dropped, which is all the extractor needs.
 *
 * @param {string} raw
 */
function stripMarkup(raw) {
  let line = String(raw ?? '').trim()
  if (line === '') return ''
  // HTML headings carry the structure notes/exam units actually have.
  const h = line.match(/^<h([1-6])[^>]*>([\s\S]*?)<\/h\1>$/i)
  if (h) return `${'#'.repeat(Number(h[1]))} ${h[2].replace(/<[^>]+>/g, '').trim()}`
  if (/^<\/?(html|head|body|div|span|style|script|meta|title|p|ul|ol|li|table|tr|td|th|br)\b/i.test(line)) {
    const text = line.replace(/<[^>]+>/g, '').trim()
    return text
  }
  if (line.includes('<') && line.includes('>')) {
    return line.replace(/<[^>]+>/g, '').trim()
  }
  return line
}

/**
 * Rows for one subject × phase, heaviest first.
 * @param {any} db
 * @param {{ subjectId: string, phase?: string }} opts
 */
export function listTopicWeights(db, opts) {
  const subjectId = String(opts?.subjectId ?? '')
  if (!subjectId) throw new Error('subjectId 必填')
  const phase = String(opts?.phase ?? '')
  const rows = phase
    ? db.prepare(`
        SELECT id, subject_id, phase, unit_id, topic_name, weight, source_type, updated
          FROM topic_weights WHERE subject_id = ? AND phase = ?
         ORDER BY weight DESC, topic_name ASC
      `).all(subjectId, phase)
    : db.prepare(`
        SELECT id, subject_id, phase, unit_id, topic_name, weight, source_type, updated
          FROM topic_weights WHERE subject_id = ?
         ORDER BY phase ASC, weight DESC, topic_name ASC
      `).all(subjectId)
  return rows.map((r) => ({
    id: r.id,
    subjectId: r.subject_id,
    phase: r.phase,
    unitId: r.unit_id ?? '',
    topic: r.topic_name,
    weight: Number(r.weight),
    sourceType: r.source_type,
    updated: Number(r.updated ?? 0),
  }))
}

/**
 * Replace-or-insert one row per `(subject, phase, topic)`.
 *
 * Upsert by name rather than by id: re-running an extraction must not double
 * every topic, and a manual edit must not fork a second row with the same
 * name. `unit_id` is filled when the topic came from a known unit.
 *
 * @param {any} db
 * @param {{ subjectId: string, phase: string, sourceType: 'ppt_extracted'|'manual',
 *   items: { topic: string, weight: number, unitId?: string }[] }} opts
 * @returns {{ written: number, skipped: number, ids: string[] }}
 */
export function upsertTopicWeights(db, opts) {
  const subjectId = String(opts?.subjectId ?? '')
  const phase = String(opts?.phase ?? '')
  const sourceType = opts?.sourceType === 'ppt_extracted' ? 'ppt_extracted' : 'manual'
  if (!subjectId) throw new Error('subjectId 必填')
  if (!WEIGHT_PHASES.includes(phase)) throw new Error(`phase 必须是 midterm/final，收到 ${phase}`)

  const items = Array.isArray(opts?.items) ? opts.items : []
  const ids = []
  let skipped = 0
  const now = Date.now() / 1000

  transact(db, () => {
    const find = db.prepare(
      'SELECT id FROM topic_weights WHERE subject_id = ? AND phase = ? AND topic_name = ?'
    )
    const insert = db.prepare(`
      INSERT INTO topic_weights (id, subject_id, phase, unit_id, topic_name, weight, source_type, updated)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `)
    const update = db.prepare(
      'UPDATE topic_weights SET weight = ?, source_type = ?, unit_id = ?, updated = ? WHERE id = ?'
    )
    for (const item of items) {
      const topic = cleanTopic(item?.topic)
      const weight = clampWeight(item?.weight)
      if (topic === '' || weight === null) { skipped += 1; continue }
      const unitId = String(item?.unitId ?? '')
      const existing = find.get(subjectId, phase, topic)
      if (existing) {
        update.run(weight, sourceType, unitId, now, existing.id)
        ids.push(existing.id)
      } else {
        const id = `tw_${Math.random().toString(36).slice(2, 10)}${Date.now().toString(36).slice(-4)}`
        insert.run(id, subjectId, phase, unitId, topic, weight, sourceType, now)
        ids.push(id)
      }
    }
  })
  return { written: ids.length, skipped, ids }
}

/**
 * Delete one weight row (or every row of one subject × phase when `all`).
 * @param {any} db
 * @param {{ id?: string, subjectId?: string, phase?: string, all?: boolean }} input
 */
export function deleteTopicWeights(db, input) {
  const id = String(input?.id ?? '')
  if (input?.all === true) {
    const subjectId = String(input?.subjectId ?? '')
    const phase = String(input?.phase ?? '')
    if (!subjectId || !WEIGHT_PHASES.includes(phase)) throw new Error('清空需要 subjectId 与 phase')
    const info = db.prepare('DELETE FROM topic_weights WHERE subject_id = ? AND phase = ?').run(subjectId, phase)
    return { deleted: Number(info.changes ?? 0) }
  }
  if (!id) throw new Error('id 必填')
  const info = db.prepare('DELETE FROM topic_weights WHERE id = ?').run(id)
  return { deleted: Number(info.changes ?? 0) }
}

/* ───────────────────────── 课件大纲 → 权重 ───────────────────────── */

/**
 * Build the text outline one extraction prompt carries.
 *
 * Slides are the source: their unit titles are already per-deck, and the
 * markdown body starts with the deck's own headings. Images are dropped (the
 * model cannot see them through a text prompt) and the whole thing is capped,
 * because a 300-slide deck would otherwise blow the context window.
 *
 * @param {any} db
 * @param {{ subjectId: string, resourceId?: string, vaultRoot: string,
 *   budget?: number }} opts
 * @returns {Promise<{ outline: string, units: { id: string, title: string }[], resourceIds: string[] }>}
 */
/**
 * Build a text outline from one or more document roles of a subject.
 *
 * The plan asks for two sources of a syllabus: slides when the course has them,
 * and the plain text material ("文本考纲") when it does not — seven of the eight
 * seeded subjects are `notes`-only, so the second path is the common one, not
 * the edge case.
 *
 * Images are dropped (the model cannot see them through a text prompt) and the
 * whole thing is capped, because a 300-slide deck would otherwise blow the
 * context window.
 *
 * @param {any} db
 * @param {{ subjectId: string, resourceId?: string, docRoles?: string[],
 *   vaultRoot: string, budget?: number }} opts
 * @returns {Promise<{ outline: string, units: { id: string, title: string }[],
 *   sections: { unitId: string, title: string }[], resourceIds: string[],
 *   truncated: boolean }>}
 */
export async function buildOutline(db, opts) {
  const subjectId = String(opts?.subjectId ?? '')
  if (!subjectId) throw new Error('subjectId 必填')
  const budget = Number(opts?.budget ?? OUTLINE_CHAR_BUDGET)
  const roles = Array.isArray(opts?.docRoles) && opts.docRoles.length > 0
    ? opts.docRoles
    : ['slides']
  const placeholders = roles.map(() => '?').join(',')
  // Notes and exam units are long prose; only their headings are structure.
  // Slides are terse, so their section lead-in sentence still carries a topic.
  const headingsOnly = opts?.headingsOnly === true

  const resources = opts?.resourceId
    ? db.prepare(`
        SELECT id, title, doc_role, vault_rel_dir FROM resources
         WHERE id = ? AND subject_id = ? AND status <> 'archived'
      `).all(String(opts.resourceId), subjectId)
    : db.prepare(`
        SELECT id, title, doc_role, vault_rel_dir FROM resources
         WHERE subject_id = ? AND status <> 'archived'
           AND doc_role IN (${placeholders})
         ORDER BY created DESC
      `).all(subjectId, ...roles)

  // A text syllabus is built from many documents, so the order the roles were
  // requested in wins over recency: `textbook` before `notes` before
  // `exam_sample`, otherwise an exam-practice sheet imported yesterday would
  // eat the whole character budget before the textbook is reached.
  const rankOf = (role) => {
    const at = roles.indexOf(String(role ?? ''))
    return at < 0 ? roles.length : at
  }
  resources.sort((a, b) => rankOf(a.doc_role) - rankOf(b.doc_role))

  const lines = []
  const units = []
  /**
   * Every heading the outline showed, with the unit it came from.
   *
   * Anchoring by *section* rather than by unit title is what makes `unit_id`
   * usable: a topic the model names ("自由基取代") is a `## 1.2` heading inside
   * 第一章, never part of the unit's own title. `normaliseWeightRows` matches
   * against this list first and falls back to unit titles.
   */
  const sections = []
  let used = 0
  let truncated = false
  /** Headings already emitted; the same `### 一、基础` repeats in every unit. */
  const seenHeadings = new Set()
  /** Per-resource share of the budget, so one big document cannot starve the rest. */
  const share = resources.length > 0 ? Math.floor(budget / resources.length) : budget
  /**
   * 各资料的正文字数（`char_count`），用来把「平均分」换成「按篇幅分」。
   *
   * 平均分的毛病是真实存在的：一门课里一份 4 万字的精讲和一份 2 千字的考试
   * 大纲会各拿同样的预算，大纲被塞进大量无用标题、精讲反而被截断。整门课都
   * 还没算过字数（求和为 0，例如夹具数据）时退回平均分，行为与以前一致。
   */
  const charByResource = new Map()
  let charTotal = 0
  for (const resource of resources) {
    const row = db.prepare(
      'SELECT COALESCE(SUM(char_count), 0) AS n FROM resource_units WHERE resource_id = ?',
    ).get(resource.id)
    const n = Number(row?.n ?? 0)
    charByResource.set(resource.id, n)
    charTotal += n
  }

  for (const resource of resources) {
    const rows = db.prepare(`
      SELECT id, title, file_rel_path, char_count, heading_outline FROM resource_units
       WHERE resource_id = ? ORDER BY seq
    `).all(resource.id)
    const resourceStart = used
    const ownShare = charTotal > 0
      ? Math.max(1, Math.floor((budget * (charByResource.get(resource.id) ?? 0)) / charTotal))
      : share
    for (const unit of rows) {
      units.push({ id: unit.id, title: unit.title })
      if (used - resourceStart > ownShare) break
      const heading = `\n## ${resource.title} · ${unit.title}`
      if (used + heading.length > budget) { truncated = true; break }
      lines.push(heading)
      used += heading.length

      let body = ''
      try {
        // `file_rel_path` is relative to `<vault>/<subjectId>/`, not to the
        // vault root — see `lib/importer.js:1171`. `readVaultBody()` 把这个约定
        // 连同「只收 .md、剥掉 YAML Frontmatter」收口在一处。
        body = readVaultBody(opts.vaultRoot, subjectId, unit.file_rel_path)
      } catch {
        try {
          // 门禁夹具里还有未迁移的 `.html` 切片，`readVaultBody()` 会拒收；
          // 这条回退只为夹具存在，真库迁移完成后不会再被走到。
          body = await readFile(
            join(opts.vaultRoot, subjectId, ...unit.file_rel_path.split('/')),
            'utf8',
          )
        } catch {
          continue
        }
      }
      // 正文读空时，退一步用编译器落库的标题树：`heading_outline` 是
      // `[{level,text}]`，`headingsOnly` 要的正好是这批标题。
      if (body.trim() === '' && unit.heading_outline) {
        body = parseStoredHeadings(unit.heading_outline)
          .map((h) => `${'#'.repeat(h.level)} ${h.text}`)
          .join('\n')
      }
      // Headings and the first sentence of each section carry the topic names;
      // everything else is prose the extractor does not need. Notes units are
      // HTML, so tags are stripped before a line can become a topic.
      const keep = []
      let prevHeading = false
      for (const raw of body.split(/\r?\n/)) {
        const line = stripMarkup(raw)
        if (line === '' || line.startsWith('![') || line.startsWith('<!--')) continue
        if (line.startsWith('#')) {
          keep.push(line)
          prevHeading = true
          continue
        }
        if (prevHeading && !headingsOnly) keep.push(line.slice(0, 120))
        prevHeading = false
      }
      for (const line of keep) {
        if (used - resourceStart > share || used + line.length + 1 > budget) {
          truncated = true
          break
        }
        if (line.startsWith('#')) {
          const title = line.replace(/^#+\s*/, '').trim()
          // Deduplicate: "一、基础（3 题）" appears once per chapter, and
          // repeating it 540 times is what exhausted the budget before.
          const key = title.toLowerCase()
          if (title === '' || seenHeadings.has(key)) continue
          seenHeadings.add(key)
          sections.push({ unitId: unit.id, title })
        }
        lines.push(line)
        used += line.length + 1
      }
      if (truncated) break
    }
    if (used >= budget) break
  }

  return {
    outline: lines.join('\n').trim(),
    units,
    sections,
    resourceIds: resources.map((r) => r.id),
    truncated,
  }
}

/**
 * Slides-only outline, kept as the named entry point the extractor used first.
 * @param {any} db
 * @param {{ subjectId: string, resourceId?: string, vaultRoot: string, budget?: number }} opts
 */
export async function buildSlidesOutline(db, opts) {
  return buildOutline(db, { ...opts, docRoles: ['slides'] })
}

/**
 * The syllabus outline for a subject, slides first and text material second.
 *
 * Slides are authoritative when they exist (they *are* the lecture structure);
 * `notes` / `textbook` / `exam_sample` are the fallback that makes the feature
 * usable for a course that never got a deck imported.
 *
 * @param {any} db
 * @param {{ subjectId: string, resourceId?: string, vaultRoot: string,
 *   budget?: number }} opts
 * @returns {Promise<{ outline: string, source: 'slides' | 'text' | 'none',
 *   units: any[], sections: any[], resourceIds: string[], truncated: boolean }>}
 */
export async function buildSyllabusOutline(db, opts) {
  const slides = await buildOutline(db, { ...opts, docRoles: ['slides'] })
  if (slides.outline !== '') return { ...slides, source: 'slides' }
  const text = await buildOutline(db, {
    ...opts,
    docRoles: ['textbook', 'notes', 'exam_sample'],
    budget: Number(opts?.budget ?? OUTLINE_CHAR_BUDGET),
    // A notes unit is a whole chapter of prose; only its headings are structure.
    headingsOnly: true,
  })
  if (text.outline !== '') return { ...text, source: 'text' }
  return { ...text, source: 'none' }
}

/**
 * Pull the first JSON array out of a model answer.
 *
 * Models fence their JSON, prepend 「好的，这是…」, or emit a single object when
 * the array has one element. All three are recovered here; anything else is a
 * clean `null` so the caller can report a parse failure instead of storing junk.
 * @param {string} text
 * @returns {any[]|null}
 */
export function parseWeightJson(text) {
  const source = String(text ?? '')
  const fence = source.match(/```(?:json)?\s*([\s\S]*?)```/i)
  const body = fence ? fence[1] : source
  const start = body.indexOf('[')
  const end = body.lastIndexOf(']')
  const candidates = []
  if (start >= 0 && end > start) candidates.push(body.slice(start, end + 1))
  const objStart = body.indexOf('{')
  const objEnd = body.lastIndexOf('}')
  if (objStart >= 0 && objEnd > objStart) candidates.push(`[${body.slice(objStart, objEnd + 1)}]`)
  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate.replace(/,\s*([\]}])/g, '$1'))
      if (Array.isArray(parsed)) return parsed
    } catch {
      /* try the next shape */
    }
  }
  return null
}

/**
 * Normalise whatever the model returned into storable items.
 *
 * `unit_id` is resolved in two passes, because a topic is almost never spelled
 * like the unit title:
 *
 * 1. **Section match** — the outline's own `##` headings, which are exactly the
 *    strings the model was shown. Longest match wins, so 「自由基取代」 lands on
 *    「1.2 自由基取代」 rather than on a broader 「第一章 烷烃」.
 * 2. **Unit match** — the deck title, as a fallback for a topic named after the
 *    whole chapter.
 *
 * @param {any[]} rows
 * @param {{ id: string, title: string }[]} units
 * @param {{ unitId: string, title: string }[]} sections
 */
export function normaliseWeightRows(rows, units = [], sections = []) {
  const out = []
  const seen = new Set()

  /** Strip the 「1.2 」/「第 3 节 」numbering a heading carries but a topic does not. */
  const bare = (text) => text.replace(/^[\d.\s第章节条款一二三四五六七八九十、（）()]+/, '').trim()

  const anchor = (topic) => {
    let best = null
    for (const section of sections) {
      const title = section.title
      const stem = bare(title)
      if (title === topic || stem === topic || title.includes(topic) || (stem !== '' && stem.includes(topic))) {
        if (best === null || title.length < best.title.length) best = section
      }
    }
    if (best !== null) return best.unitId
    const unit = units.find((u) => u.title && (u.title.includes(topic) || topic.includes(bare(u.title))))
    return unit?.id ?? ''
  }

  for (const row of rows) {
    if (row === null || typeof row !== 'object') continue
    const topic = cleanTopic(row.topic ?? row.name ?? row.knowledge ?? row['知识点'])
    const weight = clampWeight(row.weight ?? row.level ?? row['权重'])
    if (topic === '' || weight === null) continue
    const key = topic.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push({ topic, weight, unitId: anchor(topic) })
  }
  return out
}

/**
 * Ask the model to grade every topic of one subject's slides for one phase.
 *
 * Returns a *value* on every failure path: `{ ok:false, reason, code }` where
 * `code` is `AI_UNAVAILABLE` (no route) or `AI_PARSE_FAILED` (model answered
 * something unusable). The desk shows the reason verbatim and keeps the manual
 * editor usable.
 *
 * @param {any} db
 * @param {any} scope
 * @param {{ subjectId: string, phase: string, resourceId?: string, vaultRoot: string,
 *   write?: boolean }} opts
 */
export async function extractTopicWeights(db, scope, opts) {
  const subjectId = String(opts?.subjectId ?? '')
  const phase = String(opts?.phase ?? '')
  if (!WEIGHT_PHASES.includes(phase)) return { ok: false, reason: `phase 必须是 midterm/final`, code: 'BAD_REQUEST' }

  const route = resolveAiRoute(scope)
  if (!route.available) return { ok: false, reason: route.reason, code: 'AI_UNAVAILABLE' }

  const built = await buildSyllabusOutline(db, {
    subjectId,
    resourceId: opts?.resourceId,
    vaultRoot: opts?.vaultRoot,
  })
  if (built.outline === '') {
    return { ok: false, reason: '本科还没有可用的资料（课件或文本）', code: 'NO_SLIDES' }
  }

  const phaseLabel = phase === 'final' ? '期末考试' : '期中考试'
  const sourceLabel = built.source === 'slides' ? '课件大纲' : '课程资料（文本考纲）'
  const prompt = [
    `下面是某课程的${sourceLabel}（标题层级即知识结构）。请为${phaseLabel}评估每个知识点的应试重要度：`,
    '0 = 不考/可跳过；1 = 了解即可（速览）；2 = 掌握（常规练习）；3 = 重点必考（要深挖）。',
    '要求：',
    '- 每个可独立成题的知识点一条，粒度到小节，不要整章一条；',
    '- 只输出 JSON 数组，元素形如 {"topic":"知识点名称","weight":2}；',
    '- 不要解释、不要代码块围栏、不要多余字段。',
    '',
    '课程资料：',
    built.outline,
  ].join('\n')

  let answer = ''
  try {
    for await (const delta of streamText(scope, {
      prompt,
      maxTokens: EXTRACT_MAX_TOKENS,
      timeoutMs: EXTRACT_TIMEOUT_MS,
    })) {
      if (delta.type === 'text') answer += delta.text
    }
  } catch (error) {
    const code = error?.code === 'AI_UNAVAILABLE' ? 'AI_UNAVAILABLE' : 'AI_FAILED'
    return { ok: false, reason: String(error?.message ?? error), code }
  }

  const rows = parseWeightJson(answer)
  if (rows === null) {
    return {
      ok: false,
      reason: '模型返回的不是 JSON 数组，未写入任何权重',
      code: 'AI_PARSE_FAILED',
      raw: answer.slice(0, 600),
    }
  }
  const items = normaliseWeightRows(rows, built.units, built.sections)
  if (items.length === 0) {
    return { ok: false, reason: '模型没有给出可用的知识点', code: 'AI_PARSE_FAILED', raw: answer.slice(0, 600) }
  }

  if (opts?.write === false) {
    return { ok: true, phase, items, written: 0, model: `${route.provider}/${route.model}`, source: built.source, truncated: built.truncated }
  }
  const result = upsertTopicWeights(db, { subjectId, phase, sourceType: 'ppt_extracted', items })
  return {
    ok: true,
    phase,
    items,
    written: result.written,
    skipped: result.skipped,
    model: `${route.provider}/${route.model}`,
    source: built.source,
    truncated: built.truncated,
    resourceIds: built.resourceIds,
  }
}

/**
 * Offline draft: turn slide headings into a `manual` weight table.
 *
 * This is the degradation path for "no model" — the student still gets a
 * populated editor to star by hand, and nothing claims to be AI-produced
 * (`source_type` stays `manual`).
 *
 * @param {any} db
 * @param {{ subjectId: string, phase: string, vaultRoot: string, resourceId?: string }} opts
 */
export async function draftWeightsFromOutline(db, opts) {
  const built = await buildSyllabusOutline(db, {
    subjectId: opts.subjectId,
    resourceId: opts.resourceId,
    vaultRoot: opts.vaultRoot,
  })
  const topics = []
  const seen = new Set()
  for (const unit of built.units) {
    const title = cleanTopic(unit.title)
    if (title === '' || seen.has(title)) continue
    seen.add(title)
    topics.push({ topic: title, weight: 2, unitId: unit.id })
  }
  // The outline also carries section headings; they are the finer grain the
  // student actually stars, so they are appended after the deck titles.
  for (const line of built.outline.split('\n')) {
    if (!line.startsWith('#')) continue
    const title = cleanTopic(line.replace(/^#+\s*/, ''))
    if (title === '' || seen.has(title) || title.includes(' · ')) continue
    seen.add(title)
    topics.push({ topic: title, weight: 2, unitId: '' })
  }
  if (topics.length === 0) {
    return { ok: false, reason: '本科还没有可用的资料（课件或文本）', code: 'NO_SLIDES' }
  }
  const result = upsertTopicWeights(db, {
    subjectId: opts.subjectId,
    phase: opts.phase,
    sourceType: 'manual',
    items: topics,
  })
  return { ok: true, phase: opts.phase, items: topics, written: result.written, skipped: result.skipped }
}
