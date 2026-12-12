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

import { openSearchDb, transact } from './db.js'
import { readVaultBody } from './md-normalizer.js'
import { draftWeightsFromSignals, extractChapterKey, mineUnitSignals } from './syllabus-miner.js'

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
        SELECT id, subject_id, phase, unit_id, topic_name, weight, source_type, updated,
               evidence_json, exam_score, locked
          FROM topic_weights WHERE subject_id = ? AND phase = ?
         ORDER BY weight DESC, topic_name ASC
      `).all(subjectId, phase)
    : db.prepare(`
        SELECT id, subject_id, phase, unit_id, topic_name, weight, source_type, updated,
               evidence_json, exam_score, locked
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
    evidence: parseEvidenceJson(r.evidence_json),
    examScore: Number(r.exam_score ?? 0),
    locked: Number(r.locked ?? 0) === 1,
  }))
}

/** 权重行上的证据 JSON：脏数据当空对象，绝不让一条坏 JSON 打挂列表。 */
function parseEvidenceJson(raw) {
  if (raw === null || raw === undefined || raw === '') return {}
  try {
    const parsed = JSON.parse(String(raw))
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
  } catch {
    return {}
  }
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

/* ─────────────────── 考纲 v2：分章 Map-Reduce 与 Diff（S2.1） ─────────────────── */

/** 单批 Prompt 的硬上限（计划 §S2.1：8,000 字符/批）。 */
export const MAP_PROMPT_BUDGET = 8000

/** 一批最多带多少个单元；超出就切开，避免一个超长章节把 prompt 撑爆。 */
const MAP_UNITS_PER_BATCH = 10

/** 单行证据的最大长度；再长也只能截断，但 unitId 一定留在这行开头。 */
const MAP_ENTRY_LINE_MAX = 520

/** 一条证据行里各类片段的截断口径。 */
const ENTRY_CUE_MAX = 80
const ENTRY_HEADING_MAX = 36

const trim = (value, max) => {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim()
  if (text === '') return ''
  return text.length <= max ? text : `${text.slice(0, Math.max(1, max - 1))}…`
}

/**
 * 一个 `EvidenceBundle` → 一行紧凑证据。
 *
 * 行首的 `[unitId]` 是唯一锚点：模型必须原样回填它，Reduce 阶段据此校验幻觉。
 *
 * @param {any} bundle
 * @returns {string}
 */
export function renderEvidenceEntry(bundle) {
  const unitId = trim(bundle?.unitId, 64)
  const parts = [trim(bundle?.title, 60) || '(无标题)']
  if (bundle?.chapterKey) {
    const src = String(bundle?.chapterSource ?? '')
    const tag = src === 'unit_path' || src === 'resource_title' || src === 'resource_dir' ? `/${src.replace('resource_', 'res_').replace('unit_', 'unit_')}` : ''
    parts.push(`章=${trim(bundle.chapterKey, 12)}${tag}`)
  }
  const hits = Number(bundle?.examHits ?? 0) || 0
  if (hits > 0) {
    const types = (bundle?.examTypes ?? []).slice(0, 3).join('/')
    parts.push(`真题=${hits}${types ? `(${types})` : ''}`)
  }
  const cues = (bundle?.cues ?? []).slice(0, 2).map((c) => trim(c, ENTRY_CUE_MAX)).filter(Boolean)
  if (cues.length) parts.push(`重点=${cues.join('；')}`)
  const skips = (bundle?.skipCues ?? []).slice(0, 1).map((c) => trim(c, ENTRY_CUE_MAX)).filter(Boolean)
  if (skips.length) parts.push(`略过=${skips.join('；')}`)
  if (Number(bundle?.mistakeCount ?? 0) > 0) parts.push(`错题=${Number(bundle.mistakeCount)}`)
  if (Number(bundle?.cardCount ?? 0) > 0) parts.push(`卡片=${Number(bundle.cardCount)}`)
  const heads = (bundle?.headings ?? [])
    .slice(0, 4)
    .map((h) => trim(String(h).replace(/^#+\s*/, ''), ENTRY_HEADING_MAX))
    .filter(Boolean)
  if (heads.length) parts.push(`节=${heads.join('；')}`)
  return trim(`[${unitId}] ${parts.join(' | ')}`, MAP_ENTRY_LINE_MAX)
}

/**
 * 把证据包按章节切批，保证：同一章不被拆散（除非单章超长）、每批 ≤ 10 个单元、
 * 每批 Prompt ≤ `maxChars` 字符，并且**任何单元都不会被静默丢弃**——单条证据
 * 再长也只会被截断，`[unitId]` 始终保留。
 *
 * @param {any[]} bundles
 * @param {{ maxChars?: number, maxUnitsPerBatch?: number, promptMeta?: any }} [opts]
 * @returns {{ chapterKey: string, entries: { unitId: string, text: string }[],
 *   unitIds: string[], promptChars: number }[]}
 */
export function packEvidenceBatches(bundles, opts = {}) {
  const maxChars = Math.max(800, Math.min(40_000, Number(opts?.maxChars ?? MAP_PROMPT_BUDGET) || MAP_PROMPT_BUDGET))
  const maxUnits = Math.max(1, Math.min(30, Number(opts?.maxUnitsPerBatch ?? MAP_UNITS_PER_BATCH) || MAP_UNITS_PER_BATCH))
  const promptMeta = opts?.promptMeta ?? {}

  const batches = []
  let current = null
  const flush = () => {
    if (current && current.entries.length > 0) batches.push(current)
    current = null
  }
  const open = (chapterKey) => ({ chapterKey: String(chapterKey ?? ''), entries: [] })

  for (const bundle of bundles ?? []) {
    const unitId = trim(bundle?.unitId, 64)
    if (unitId === '') continue
    const entry = { unitId, text: renderEvidenceEntry(bundle) }
    const rawChapter = String(bundle?.chapterKey ?? '')
    // `misc` 不是一个章，而是「没抽到章」的集合：不同资源的 misc 混进同一批，
    // 模型会以为它们同章，跨章校准也会被误连。用 `misc:${resourceId}` 隔离。
    const chapterKey = rawChapter === 'misc' || rawChapter === ''
      ? `misc:${String(bundle?.resourceId ?? '')}`
      : rawChapter
    if (current === null) current = open(chapterKey)
    if (current.chapterKey !== chapterKey || current.entries.length >= maxUnits) {
      flush()
      current = open(chapterKey)
    }
    current.entries.push(entry)
    // 加进来后超预算：把这条挪到下一批（同一章会被拆开，但绝不丢单元）。
    if (current.entries.length > 1 && buildMapPrompt(current, promptMeta).length > maxChars) {
      const last = current.entries.pop()
      flush()
      current = open(chapterKey)
      current.entries.push(last)
    }
  }
  flush()

  // 单条就超预算的极端情况：只截断文本，保留 unitId。
  for (const batch of batches) {
    let guard = 0
    while (buildMapPrompt(batch, promptMeta).length > maxChars && guard < 400) {
      const target = batch.entries.reduce((a, b) => (a.text.length >= b.text.length ? a : b))
      const next = Math.max(60, target.text.length - 120)
      if (next === target.text.length) break
      target.text = trim(target.text, next)
      guard += 1
    }
    batch.unitIds = batch.entries.map((e) => e.unitId)
    batch.promptChars = buildMapPrompt(batch, promptMeta).length
  }
  return batches
}

/**
 * 构造一批的 Map Prompt。
 *
 * `userHint` 放在「最高优先级」位置：老师口头说的重点/排除章，比任何自动信号都硬。
 *
 * @param {{ chapterKey?: string, entries: { unitId: string, text: string }[] }} batch
 * @param {{ phase?: string, phaseLabel?: string, userHint?: string, subjectName?: string }} [meta]
 */
export function buildMapPrompt(batch, meta = {}) {
  const phaseLabel = String(meta?.phaseLabel ?? (meta?.phase === 'midterm' ? '期中考试' : '期末考试'))
  const userHint = trim(meta?.userHint, 300)
  const subjectName = trim(meta?.subjectName, 40)
  const head = [
    `你在为${subjectName ? `「${subjectName}」的` : ''}${phaseLabel}整理考纲权重。`,
    '权重口径：0=不考可跳过，1=了解即可，2=掌握（常规练习），3=重点必考（要深挖）。',
    '硬性要求：',
    '1. 只能使用下方清单里出现过的 unitId，禁止编造、禁止改写；',
    '2. 每个 unitId 给 1–2 条知识点，粒度到小节，不要把整章合成一条；',
    '3. 只输出 JSON 数组，元素形如 {"unitId":"u_x","topic":"知识点","weight":2,"questionTypes":["机理题"],"reason":"依据","confidence":0.8}；',
    '4. 不要代码块围栏、不要解释文字；',
    '5. 带「真题=N」的单元不得给 0 档；',
    '6. 带「略过=」的单元若无真题命中给 0 档。',
  ]
  if (userHint !== '') {
    head.push(`7. 【最高优先级·用户补充提示】${userHint} —— 与前 6 条冲突时以此为准。`)
  }
  const body = (batch?.entries ?? []).map((e) => e.text)
  return [...head, '', '单元清单（每行以 [unitId] 开头）：', ...body].join('\n')
}

/** 章节键兜底：没有 `chapterKey` 时按标题推一个，避免整科挤成一批。 */
export function chapterKeyOf(bundle) {
  const explicit = String(bundle?.chapterKey ?? '')
  if (explicit !== '') return explicit
  return extractChapterKey(bundle?.title ?? '') || cleanTopic(bundle?.title ?? '').slice(0, 6)
}

/** 去掉「1.2 / 第3节 / 一、」这类编号，用于标题相似度比对。 */
function bareTitle(text) {
  return String(text ?? '')
    .replace(/^[\d.\s第章节条款一二三四五六七八九十、（）()]+/, '')
    .trim()
}

/**
 * 主题 → 单元锚点：AI 没给/给错 unitId 时的安全回退。
 *
 * @param {string} topic
 * @param {{ id: string, title: string }[]} units
 * @returns {string}
 */
export function anchorTopicToUnit(topic, units = []) {
  const needle = String(topic ?? '').trim()
  if (needle === '') return ''
  let best = null
  for (const unit of units) {
    const title = String(unit?.title ?? '')
    if (title === '') continue
    const stem = bareTitle(title)
    const hit =
      title === needle || stem === needle || title.includes(needle) ||
      (stem !== '' && stem.includes(needle)) || needle.includes(stem)
    if (!hit) continue
    // 最长公共子串越长越可信；同长时取标题更短（更精确）的那个。
    if (best === null || title.length < best.title.length) best = { id: String(unit.id ?? ''), title }
  }
  return best?.id ?? ''
}

/**
 * Reduce + 护栏校准。
 *
 * 三件事：把幻觉出来的 `unitId` 换回真实单元、对「真题命中却给 0 档」强制升到 2、
 * 把跨批次重复的 `(unitId, topic)` 合并成一条。
 *
 * @param {any[]} rows 模型返回的原始数组（可能含非法 unitId）
 * @param {{ units: { id: string, title: string }[], examHits?: Map<string, number>,
 *   skipUnits?: Set<string>, userHint?: string }} ctx
 */
export function reduceAndCalibrate(rows, ctx = {}) {
  const units = Array.isArray(ctx?.units) ? ctx.units : []
  const allowed = new Set(units.map((u) => String(u.id)))
  const examHits = ctx?.examHits instanceof Map ? ctx.examHits : new Map()
  const skipUnits = ctx?.skipUnits instanceof Set ? ctx.skipUnits : new Set()
  const hasHint = trim(ctx?.userHint, 300) !== ''

  const merged = new Map()
  let skipped = 0
  let rerouted = 0
  let calibrated = 0

  for (const row of rows ?? []) {
    if (row === null || typeof row !== 'object') { skipped += 1; continue }
    const topic = cleanTopic(row.topic ?? row.name ?? row.knowledge ?? row['知识点'])
    const weight = clampWeight(row.weight ?? row.level ?? row['权重'])
    if (topic === '' || weight === null) { skipped += 1; continue }

    let unitId = String(row.unitId ?? row.unit_id ?? row['单元'] ?? '').trim()
    if (!allowed.has(unitId)) {
      const guessed = anchorTopicToUnit(topic, units)
      if (guessed !== unitId) rerouted += 1
      unitId = guessed
    }

    let finalWeight = weight
    let note = trim(row.reason, 120)
    const hits = Number(examHits.get(unitId) ?? 0) || 0
    if (hits >= 1 && finalWeight === 0 && !skipUnits.has(unitId)) {
      finalWeight = 2
      calibrated += 1
      note = note === '' ? '真题命中保护：0→2' : `${note}（真题命中保护：0→2）`
    }
    if (hasHint && finalWeight === 0 && !skipUnits.has(unitId) && hits >= 1) {
      finalWeight = 2
    }

    const types = Array.isArray(row.questionTypes)
      ? row.questionTypes.map((t) => trim(t, 20)).filter(Boolean).slice(0, 4)
      : []
    const confidence = Math.max(0.05, Math.min(0.99, Number(row.confidence ?? 0.6) || 0.6))
    const key = `${unitId}|${topic.toLowerCase()}`
    const prev = merged.get(key)
    if (prev) {
      // 跨批次重复：取更高的权重，理由与题型取并集。
      prev.weight = Math.max(prev.weight, finalWeight)
      prev.questionTypes = [...new Set([...prev.questionTypes, ...types])].slice(0, 4)
      if (note !== '' && !prev.reason.includes(note)) prev.reason = trim(`${prev.reason}；${note}`, 160)
      prev.confidence = Math.max(prev.confidence, confidence)
      continue
    }
    merged.set(key, {
      unitId, topic, weight: finalWeight, questionTypes: types,
      reason: note, confidence,
    })
  }

  return { items: [...merged.values()], skipped, rerouted, calibrated }
}

/**
 * 现库权重 → 候选权重的逐条 Diff。不写库。
 *
 * 状态：`added` / `upgraded` / `downgraded` / `unchanged` / `keptManual` / `suggestSkip`。
 *
 * @param {any} db
 * @param {{ subjectId: string, phase: string, items: any[], allowOverrideManual?: boolean }} opts
 */
export function computeWeightDiff(db, opts) {
  const subjectId = String(opts?.subjectId ?? '')
  const phase = String(opts?.phase ?? '')
  const allowOverrideManual = opts?.allowOverrideManual === true
  const items = Array.isArray(opts?.items) ? opts.items : []

  const existing = db.prepare(`
    SELECT id, unit_id, topic_name, weight, source_type, locked, evidence_json, exam_score
      FROM topic_weights WHERE subject_id = ? AND phase = ?
  `).all(subjectId, phase)

  const byTopic = new Map(existing.map((r) => [String(r.topic_name).toLowerCase(), r]))
  const byUnit = new Map()
  for (const row of existing) {
    const unitId = String(row.unit_id ?? '')
    if (unitId !== '' && !byUnit.has(unitId)) byUnit.set(unitId, row)
  }

  const rows = []
  const summary = { added: 0, upgraded: 0, downgraded: 0, keptManual: 0, unchanged: 0, suggestSkip: 0 }

  for (const item of items) {
    const topic = cleanTopic(item?.topic)
    const after = clampWeight(item?.weight)
    if (topic === '' || after === null) continue
    const unitId = String(item?.unitId ?? '')
    const prev = byTopic.get(topic.toLowerCase()) ?? (unitId !== '' ? byUnit.get(unitId) ?? null : null)
    const before = prev ? Number(prev.weight) : null
    const locked = Number(prev?.locked ?? 0) === 1
    const isManual = String(prev?.source_type ?? '') === 'manual'
    const protectedRow = Boolean(prev) && (locked || (isManual && !allowOverrideManual))

    let status
    if (protectedRow) status = 'keptManual'
    else if (!prev) status = after === 0 ? 'suggestSkip' : 'added'
    else if (after > before) status = 'upgraded'
    else if (after < before) status = 'downgraded'
    else status = 'unchanged'

    summary[status] += 1
    rows.push({
      id: prev?.id ?? '',
      unitId: unitId || String(prev?.unit_id ?? ''),
      topic,
      before,
      after,
      status,
      locked,
      sourceType: String(prev?.source_type ?? ''),
      evidence: item?.evidence ?? {
        reason: item?.reason ?? '',
        questionTypes: item?.questionTypes ?? [],
        examHits: item?.examHits ?? 0,
        confidence: item?.confidence ?? null,
      },
      reason: String(item?.reason ?? ''),
    })
  }
  return { rows, summary }
}

/**
 * 把 Diff 结果落库（一个事务）。`locked === 1` 与受保护的手动行原样跳过。
 *
 * @param {any} db
 * @param {{ subjectId: string, phase: string, items: any[],
 *   allowOverrideManual?: boolean, sourceType?: string }} opts
 */
export function applyWeightDiff(db, opts) {
  const subjectId = String(opts?.subjectId ?? '')
  const phase = String(opts?.phase ?? '')
  if (!subjectId) throw new Error('subjectId 必填')
  if (!WEIGHT_PHASES.includes(phase)) throw new Error(`phase 必须是 midterm/final，收到 ${phase}`)
  const allowOverrideManual = opts?.allowOverrideManual === true
  const forced = String(opts?.sourceType ?? '')

  const { rows, summary } = computeWeightDiff(db, {
    subjectId, phase, items: opts?.items, allowOverrideManual,
  })
  const pending = rows.filter((r) => r.status !== 'keptManual')
  const now = Date.now() / 1000
  let written = 0

  transact(db, () => {
    const insert = db.prepare(`
      INSERT INTO topic_weights
        (id, subject_id, phase, unit_id, topic_name, weight, source_type, updated,
         evidence_json, exam_score, locked)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `)
    const update = db.prepare(`
      UPDATE topic_weights
         SET unit_id = ?, topic_name = ?, weight = ?, source_type = ?, updated = ?,
             evidence_json = ?, exam_score = ?
       WHERE id = ?
    `)
    for (const row of pending) {
      const evidence = row.evidence ?? {}
      const examHits = Number(evidence.examHits ?? 0) || 0
      const sourceType = forced !== ''
        ? forced
        : (examHits > 0 ? 'exam_mapped' : 'multi_extracted')
      // 证据要原样留给前端画徽章（真题×N / 课件 / 笔记），
      // 所以 docRole 与 cues 也一并落库——旧行没有这两个键，读的时候按缺省处理。
      const evidenceJson = JSON.stringify({
        reason: String(evidence.reason ?? row.reason ?? ''),
        questionTypes: Array.isArray(evidence.questionTypes) ? evidence.questionTypes.slice(0, 4) : [],
        examHits,
        confidence: evidence.confidence ?? null,
        ...(evidence.docRole ? { docRole: String(evidence.docRole) } : {}),
        // 章是从哪一层抽出来的（unit_title / unit_path / resource_title / resource_dir / fallback）：
        // 前端与 `--real` 抽检靠它判断「这章的命中到底可不可信」。
        ...(evidence.chapterSource ? { chapterSource: String(evidence.chapterSource) } : {}),
        ...(Array.isArray(evidence.cues) && evidence.cues.length
          ? { cues: evidence.cues.slice(0, 3).map((c) => String(c)) }
          : {}),
      })
      const examScore = Number(evidence.examScore ?? evidence.examScoreSum ?? evidence.examHits ?? 0) || 0
      if (row.id) {
        update.run(
          row.unitId, row.topic, row.after, sourceType, now, evidenceJson, examScore, row.id,
        )
      } else {
        const id = `tw_${Math.random().toString(36).slice(2, 10)}${Date.now().toString(36).slice(-4)}`
        insert.run(
          id, subjectId, phase, row.unitId, row.topic, row.after, sourceType, now,
          evidenceJson, examScore, 0,
        )
      }
      written += 1
    }
  })

  return { written, skipped: rows.length - pending.length, summary, diff: rows }
}

/**
 * 切换单条权重的锁定状态（`locked = 1` 的行走 AI 提取时受保护）。
 *
 * @param {any} db
 * @param {{ id: string, locked: boolean|number }} input
 */
export function lockTopicWeight(db, input) {
  const id = String(input?.id ?? '')
  if (!id) throw new Error('id 必填')
  const locked = input?.locked === false || Number(input?.locked) === 0 ? 0 : 1
  const info = db.prepare('UPDATE topic_weights SET locked = ? WHERE id = ?').run(locked, id)
  if (Number(info.changes ?? 0) === 0) return { ok: false, reason: '没有这条权重', id, locked }
  return { ok: true, id, locked }
}

/**
 * 权重提取（S2.1：分章 Map-Reduce，替代原来的「整科大 prompt」）。
 *
 * 两条输入路径，一个 Reduce：
 *
 * - **信号模式**（给了 `dataDir`）：先用 `mineUnitSignals` 把课件重点、真题命中、
 *   错题、卡片、摘录标题挖成 `EvidenceBundle`，再按 `chapterKey` 切批 —— 一本
 *   教材几十个单元时，批之间的 key 不会互相稀释，prompt 也不会超预算。
 * - **大纲模式**（只给 `vaultRoot`）：退回 `buildSyllabusOutline`，把 section 当作
 *   单元切批，保住「没有 dataDir 也能用」的旧行为（`source_type` 仍是
 *   `ppt_extracted`，老前端与 `verify-ai.mjs` 都依赖这一点）。
 *
 * 每批失败（模型没给 JSON）只是**丢掉这一批**，不会让整次提取失败；只有一批都
 * 没解析成功时才返回 `AI_PARSE_FAILED`。`dryRun`（或旧的 `write:false`）只返回
 * Diff 不写库。
 *
 * @param {any} db
 * @param {any} scope
 * @param {{ subjectId: string, phase: string, resourceId?: string, vaultRoot?: string,
 *   dataDir?: string, searchDb?: any, userHint?: string, dryRun?: boolean,
 *   write?: boolean, allowOverrideManual?: boolean }} opts
 */
export async function extractTopicWeights(db, scope, opts) {
  const subjectId = String(opts?.subjectId ?? '')
  const phase = String(opts?.phase ?? '')
  if (!WEIGHT_PHASES.includes(phase)) {
    return { ok: false, reason: 'phase 必须是 midterm/final', code: 'BAD_REQUEST' }
  }
  const route = resolveAiRoute(scope)
  if (!route.available) return { ok: false, reason: route.reason, code: 'AI_UNAVAILABLE' }

  const dataDir = String(opts?.dataDir ?? '')
  const userHint = String(opts?.userHint ?? '')
  const phaseLabel = phase === 'final' ? '期末考试' : '期中考试'
  const allowOverrideManual = opts?.allowOverrideManual === true

  let mode = 'outline'
  let bundles = []
  let units = []
  let examHits = new Map()
  let resourceIds = []
  let built = null
  let truncated = false

  if (dataDir !== '') {
    let searchDb = opts?.searchDb ?? null
    let ownSearchDb = null
    if (searchDb === null) {
      // openSearchDb 返回 { db, path }，挖矿要的是那个 DatabaseSync，不是包装壳。
      try { const opened = openSearchDb(dataDir); searchDb = opened.db; ownSearchDb = opened.db } catch { searchDb = null }
    }
    try {
      const mined = await mineUnitSignals(db, searchDb, { subjectId, dataDir })
      bundles = Array.isArray(mined?.bundles) ? mined.bundles : []
      examHits = mined?.examHits instanceof Map ? mined.examHits : new Map()
      resourceIds = Array.isArray(mined?.resourceIds) ? mined.resourceIds : []
      units = bundles.map((b) => ({ id: String(b.unitId ?? ''), title: String(b.title ?? '') }))
      if (bundles.length > 0) mode = 'signals'
    } catch {
      bundles = []
      mode = 'outline'
    } finally {
      if (ownSearchDb !== null) {
        try { ownSearchDb.close() } catch { /* 关不掉也不影响结果 */ }
      }
    }
  }

  if (mode === 'outline') {
    built = await buildSyllabusOutline(db, {
      subjectId,
      resourceId: opts?.resourceId,
      vaultRoot: opts?.vaultRoot,
    })
    truncated = built.truncated
    resourceIds = built.resourceIds
    if (built.outline === '') {
      return { ok: false, reason: '本科还没有可用的资料（课件或文本）', code: 'NO_SLIDES' }
    }
    const sections = (built.sections ?? []).map((s) => ({ unitId: String(s.unitId), title: String(s.title) }))
    bundles = (sections.length > 0 ? sections : (built.units ?? []).map((u) => ({ unitId: String(u.id), title: String(u.title) })))
      .map((u) => ({
        unitId: u.unitId,
        title: u.title,
        chapterKey: chapterKeyOf(u),
        cues: [],
        skipCues: [],
        examTypes: [],
        headings: [],
      }))
    // 单元锚点同时收 unit 与 section：模型只回「自由基取代」时也能落到 u1。
    // 注意两边的键名不同（unit.id / section.unitId），这里统一成 { id, title }，
    // 否则 allowed 集合会混进字符串 "undefined"，锚定全部失效。
    units = [
      ...(built.units ?? []).map((u) => ({ id: String(u.id), title: String(u.title) })),
      ...sections.map((s) => ({ id: String(s.unitId), title: String(s.title) })),
    ]
  }

  const promptMeta = { phase, phaseLabel, userHint }
  const batches = packEvidenceBatches(bundles, { promptMeta })
  if (batches.length === 0) {
    return { ok: false, reason: '本科还没有可用的资料（课件或文本）', code: 'NO_SLIDES' }
  }

  const collected = []
  const raws = []
  let parsedBatches = 0

  for (const batch of batches) {
    const prompt = buildMapPrompt(batch, promptMeta)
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
      return {
        ok: false,
        reason: String(error?.message ?? error),
        code,
        mode,
        batchesRun: parsedBatches,
        batchesTotal: batches.length,
      }
    }
    const rows = parseWeightJson(answer)
    if (rows === null) {
      raws.push(answer.slice(0, 200))
      continue
    }
    parsedBatches += 1
    collected.push(...reduceAndCalibrate(rows, { units, examHits, userHint }).items)
  }

  if (parsedBatches === 0) {
    return {
      ok: false,
      reason: '模型返回的不是 JSON 数组，未写入任何权重',
      code: 'AI_PARSE_FAILED',
      raw: raws.join(' … ').slice(0, 600),
      mode,
      batchesRun: 0,
      batchesTotal: batches.length,
    }
  }

  // 跨批合并：同一 (unitId, topic) 只留一条，权重取高。
  const merged = new Map()
  for (const item of collected) {
    const key = `${item.unitId}|${String(item.topic).toLowerCase()}`
    const prev = merged.get(key)
    if (prev === undefined || item.weight > prev.weight) merged.set(key, item)
  }
  const items = [...merged.values()]
  if (items.length === 0) {
    return {
      ok: false,
      reason: '模型没有给出可用的知识点',
      code: 'AI_PARSE_FAILED',
      raw: raws.join(' … ').slice(0, 600),
      mode,
      batchesRun: parsedBatches,
      batchesTotal: batches.length,
    }
  }

  const diff = computeWeightDiff(db, { subjectId, phase, items, allowOverrideManual })
  const head = {
    phase,
    items,
    diff: diff.rows,
    summary: diff.summary,
    mode,
    batchesRun: parsedBatches,
    batchesTotal: batches.length,
    model: `${route.provider}/${route.model}`,
    source: mode === 'signals' ? 'signals' : built.source,
    truncated: mode === 'signals' ? false : truncated,
    resourceIds,
  }

  if (opts?.dryRun === true || opts?.write === false) {
    return { ok: true, ...head, written: 0 }
  }
  const applied = applyWeightDiff(db, {
    subjectId,
    phase,
    items,
    allowOverrideManual,
    // 大纲模式保持旧口径，信号模式按证据来源落 exam_mapped / multi_extracted。
    sourceType: mode === 'outline' ? 'ppt_extracted' : '',
  })
  return { ok: true, ...head, written: applied.written, skipped: applied.skipped }
}

/**
 * 离线草案：把单元标题直接变成一张待打星的 `manual` 权重表。
 *
 * 有 `dataDir` 时走信号版（`draftWeightsFromSignals`，权重来自真题/重点的决策树，
 * 仍然写 `manual`，因为人还要再审一遍）；没有就退回标题草案，权重一律 2。
 *
 * @param {any} db
 * @param {{ subjectId: string, phase: string, vaultRoot?: string, resourceId?: string,
 *   dataDir?: string, searchDb?: any, allowOverrideManual?: boolean }} opts
 */
export async function draftWeightsFromOutline(db, opts) {
  const subjectId = String(opts?.subjectId ?? '')
  const phase = String(opts?.phase ?? '')
  if (!WEIGHT_PHASES.includes(phase)) throw new Error(`phase 必须是 midterm/final，收到 ${phase}`)

  const dataDir = String(opts?.dataDir ?? '')
  if (dataDir !== '') {
    let searchDb = opts?.searchDb ?? null
    let ownSearchDb = null
    if (searchDb === null) {
      // openSearchDb 返回 { db, path }，挖矿要的是那个 DatabaseSync，不是包装壳。
      try { const opened = openSearchDb(dataDir); searchDb = opened.db; ownSearchDb = opened.db } catch { searchDb = null }
    }
    try {
      const mined = await mineUnitSignals(db, searchDb, { subjectId, dataDir })
      const bundles = Array.isArray(mined?.bundles) ? mined.bundles : []
      const existing = listTopicWeights(db, { subjectId, phase })
      const rows = draftWeightsFromSignals(bundles, existing, {
        phase,
        allowOverrideManual: opts?.allowOverrideManual === true,
      })
      if (rows.length === 0) {
        return { ok: false, reason: '本科还没有可用的资料（课件或文本）', code: 'NO_SLIDES' }
      }
      const items = rows.map((r) => ({
        topic: cleanTopic(r.topicName ?? r.topic),
        weight: clampWeight(r.weight) ?? 2,
        unitId: String(r.unitId ?? ''),
        evidence: r.evidence ?? null,
        reason: String(r.reason ?? ''),
      })).filter((r) => r.topic !== '')
      // 预览：前端要先看「会起草出什么」再决定要不要落库，所以 dryRun 只算不写。
      if (opts?.dryRun === true) {
        return { ok: true, phase, items, written: 0, skipped: 0, source: 'signals', dryRun: true }
      }
      const result = writeManualDraftRows(db, { subjectId, phase, items })
      return { ok: true, phase, items, written: result.written, skipped: result.skipped, source: 'signals' }
    } finally {
      if (ownSearchDb !== null) {
        try { ownSearchDb.close() } catch { /* 同上 */ }
      }
    }
  }

  const built = await buildSyllabusOutline(db, {
    subjectId,
    resourceId: opts?.resourceId,
    vaultRoot: opts?.vaultRoot,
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
  if (opts?.dryRun === true) {
    return { ok: true, phase, items: topics, written: 0, skipped: 0, dryRun: true }
  }
  const result = upsertTopicWeights(db, {
    subjectId,
    phase,
    sourceType: 'manual',
    items: topics,
  })
  return { ok: true, phase, items: topics, written: result.written, skipped: result.skipped }
}

/**
 * 草案行落库：`source_type='manual'`（人还要再审），但保留 `evidence_json`，
 * 这样前端能显示「为什么建议 3 档」。
 *
 * @param {any} db
 * @param {{ subjectId: string, phase: string, items: any[] }} opts
 */
function writeManualDraftRows(db, opts) {
  const subjectId = String(opts?.subjectId ?? '')
  const phase = String(opts?.phase ?? '')
  const items = Array.isArray(opts?.items) ? opts.items : []
  const now = Date.now() / 1000
  // 同一 topic 在多个单元里会重复出现（652 个 bundle → 604 个 topic），
  // `written` 要报**落库行数**而不是 item 数，否则前端「起草了 652 条」对不上列表。
  const writtenTopics = new Set()
  let skipped = 0

  transact(db, () => {
    const find = db.prepare('SELECT id FROM topic_weights WHERE subject_id = ? AND phase = ? AND topic_name = ?')
    const insert = db.prepare(`
      INSERT INTO topic_weights
        (id, subject_id, phase, unit_id, topic_name, weight, source_type, updated,
         evidence_json, exam_score, locked)
      VALUES (?, ?, ?, ?, ?, ?, 'manual', ?, ?, ?, 0)
    `)
    const update = db.prepare(`
      UPDATE topic_weights
         SET unit_id = ?, weight = ?, source_type = 'manual', updated = ?, evidence_json = ?, exam_score = ?
       WHERE id = ?
    `)
    for (const item of items) {
      const topic = cleanTopic(item?.topic)
      const weight = clampWeight(item?.weight)
      if (topic === '' || weight === null) { skipped += 1; continue }
      const evidence = item?.evidence ?? null
      const evidenceJson = evidence === null
        ? JSON.stringify({ reason: String(item?.reason ?? ''), source: 'signals' })
        : JSON.stringify(evidence)
      const examScore = Number(evidence?.examScoreSum ?? evidence?.examHits ?? 0) || 0
      const existing = find.get(subjectId, phase, topic)
      if (existing) {
        update.run(String(item?.unitId ?? ''), weight, now, evidenceJson, examScore, existing.id)
      } else {
        const id = `tw_${Math.random().toString(36).slice(2, 10)}${Date.now().toString(36).slice(-4)}`
        insert.run(id, subjectId, phase, String(item?.unitId ?? ''), topic, weight, now, evidenceJson, examScore)
      }
      writtenTopics.add(topic)
    }
  })
  return { written: writtenTopics.size, skipped }
}
