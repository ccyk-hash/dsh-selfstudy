/**
 * Host half of dsh-selfstudy.
 *
 * Responsibility split: this module owns the DATA_DIR pointer, the `/selfstudy`
 * HTTP surface and the same-origin fence; every pixel of the study desk lives in
 * `web/index.html` and is served to a same-origin iframe of the main panel.
 *
 * The plugin must not fail the host boot: nothing here throws out of `apply`,
 * and a missing config or an unreachable webServer degrades to "panel shows an
 * explanation page" instead of a stuck loading screen.
 */

import { readFile, stat, mkdir } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { createReadStream } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, extname, join, normalize, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

import { openStudyDb } from './db.js'
import {
  listSubjects, subjectDashboard, listCards, auditQueue, reviewQueue,
  applyAudit, gradeCard, undoReview, reviewStreak, setStudyPhase,
} from './study.js'
import {
  DOC_ROLES, CONFLICT_ACTIONS, planImport, commitImport, repairVaultPointers,
  listResources, listResourceUnits, ensureSubject,
} from './importer.js'
import {
  aiStatus, streamText, listTopicWeights, upsertTopicWeights, deleteTopicWeights,
  extractTopicWeights, draftWeightsFromOutline,
} from './ai.js'
import {
  buildStudyTree, ensureCourse, listCourse, getLesson, teachLesson, explainFurther,
  extractLessonCards, addManualCard, gradeFeynman, completeLesson,
  WEIGHT_PHASES, DEPTH_LABEL, CARD_BAND, FEYNMAN_LABEL,
} from './course.js'

const HERE = dirname(fileURLToPath(import.meta.url))
const PKG_ROOT = resolve(HERE, '..')
const WEB_ROOT = join(PKG_ROOT, 'web')
const ASSETS_ROOT = join(PKG_ROOT, 'assets')

/** Mount point of the whole study surface. */
const MOUNT = '/selfstudy'

/** Pointer file the plan pins to the C: drive; it holds one small JSON object. */
const CONFIG_PATH =
  process.env.DSH_STUDY_CONFIG ?? join(homedir(), '.dsh', 'dsh-study', 'config.json')

/** Extension → content type for everything this route can serve. */
const MIME = new Map([
  ['.html', 'text/html; charset=utf-8'],
  ['.js', 'text/javascript; charset=utf-8'],
  ['.mjs', 'text/javascript; charset=utf-8'],
  ['.css', 'text/css; charset=utf-8'],
  ['.json', 'application/json; charset=utf-8'],
  ['.svg', 'image/svg+xml'],
  ['.png', 'image/png'],
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.webp', 'image/webp'],
  ['.gif', 'image/gif'],
  ['.woff', 'font/woff'],
  ['.woff2', 'font/woff2'],
  ['.ttf', 'font/ttf'],
  ['.otf', 'font/otf'],
  ['.map', 'application/json; charset=utf-8'],
  ['.md', 'text/markdown; charset=utf-8'],
])

/**
 * Resolve DATA_DIR from the C: pointer.
 *
 * `mineruPath` is optional: it names the venv entry point the importer shells
 * out to in M2. Absent means "no local MinerU", which stays a supported state
 * until the importer is asked for a parse.
 * @returns {Promise<{ dataDir: string, mineruPath: string, configPath: string, error?: string }>}
 */
export async function resolveDataDir() {
  try {
    const text = await readFile(CONFIG_PATH, 'utf8')
    const parsed = JSON.parse(text)
    const dataDir = typeof parsed?.dataDir === 'string' ? parsed.dataDir.trim() : ''
    const mineruPath = typeof parsed?.mineruPath === 'string' ? parsed.mineruPath.trim() : ''
    if (dataDir === '') {
      return { dataDir: '', mineruPath: '', configPath: CONFIG_PATH, error: 'config.json 缺少 dataDir 字段' }
    }
    return { dataDir: resolve(dataDir), mineruPath, configPath: CONFIG_PATH }
  } catch (error) {
    return {
      dataDir: '',
      mineruPath: '',
      configPath: CONFIG_PATH,
      error: `无法读取 ${CONFIG_PATH}：${error?.message ?? String(error)}`,
    }
  }
}

/** JSON response. Study state is live data, so nothing here is cacheable. */
function sendJson(res, status, payload) {
  const body = JSON.stringify(payload)
  res.statusCode = status
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.setHeader('cache-control', 'no-store')
  res.setHeader('content-length', Buffer.byteLength(body))
  res.end(body)
}

/** Plain-text response for the fence and for 404s. */
function sendText(res, status, text) {
  res.statusCode = status
  res.setHeader('content-type', 'text/plain; charset=utf-8')
  res.setHeader('cache-control', 'no-store')
  res.end(text)
}

/**
 * Relay one model answer to the desk as Server-Sent Events.
 *
 * Failure is part of the protocol, not an HTTP status: the headers go out
 * `200` before the first token, so an unavailable model or a mid-stream error
 * is reported as an `error` event with the same `{ ok:false, reason, code }`
 * shape the JSON routes use. The desk prints `reason` verbatim and keeps the
 * manual editor usable.
 *
 * `req.on('close')` aborts the upstream call, so a closed tab does not keep
 * burning tokens.
 *
 * @param {import('node:http').IncomingMessage} req
 * @param {import('node:http').ServerResponse} res
 * @param {any} scope
 * @param {{ prompt: string, system?: string, maxTokens?: number }} opts
 */
async function relayStream(req, res, scope, opts) {
  const prompt = String(opts?.prompt ?? '').trim()
  if (prompt === '') {
    sendJson(res, 400, { ok: false, error: 'prompt 必填' })
    return
  }

  res.statusCode = 200
  res.setHeader('content-type', 'text/event-stream; charset=utf-8')
  res.setHeader('cache-control', 'no-store, no-transform')
  res.setHeader('connection', 'keep-alive')
  // nginx-style buffering would hold every token until the end.
  res.setHeader('x-accel-buffering', 'no')
  res.flushHeaders?.()

  const write = (payload) => {
    if (res.writableEnded) return
    try {
      res.write(`data: ${JSON.stringify(payload)}\n\n`)
    } catch {
      /* the peer went away; the close handler aborts upstream */
    }
  }

  const controller = new AbortController()
  const onClose = () => controller.abort(new Error('客户端已断开'))
  req.on('close', onClose)

  try {
    for await (const delta of streamText(scope, {
      prompt,
      system: opts?.system,
      maxTokens: opts?.maxTokens,
      signal: controller.signal,
    })) {
      if (controller.signal.aborted) break
      if (delta.type === 'text') write({ type: 'text', text: delta.text })
      else if (delta.type === 'reasoning') write({ type: 'reasoning', text: delta.text })
      else if (delta.type === 'done') write({ type: 'done', finish: delta.finish })
    }
    write({ type: 'done', finish: 'stop' })
  } catch (error) {
    const code = error?.code === 'AI_UNAVAILABLE' ? 'AI_UNAVAILABLE' : 'AI_FAILED'
    write({ type: 'error', code, reason: String(error?.message ?? error) })
  } finally {
    req.off?.('close', onClose)
    if (!res.writableEnded) res.end()
  }
}

/**
 * Send one file from beneath `root`, refusing any path that escapes it.
 * @param {import('node:http').ServerResponse} res
 * @param {string} root - directory the request may never leave.
 * @param {string} relPath - request path relative to `root`.
 */
async function sendFile(res, root, relPath) {
  const cleaned = normalize(decodeURIComponent(relPath)).replace(/^([/\\])+/, '')
  const target = resolve(root, cleaned)
  if (target !== resolve(root) && !target.startsWith(resolve(root) + sep)) {
    sendText(res, 403, 'forbidden')
    return
  }
  let info
  try {
    info = await stat(target)
  } catch {
    sendText(res, 404, 'not found')
    return
  }
  if (!info.isFile()) {
    sendText(res, 404, 'not found')
    return
  }
  res.statusCode = 200
  res.setHeader('content-type', MIME.get(extname(target).toLowerCase()) ?? 'application/octet-stream')
  // The desk is edited in place during development: revalidate every load.
  res.setHeader('cache-control', 'no-cache')
  res.setHeader('content-length', info.size)
  createReadStream(target).pipe(res)
}

/** Fallback page rendered when the desk cannot start; keeps the panel readable. */
function diagnosticHtml(message, configPath, dataDir) {
  const escape = (s) =>
    String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c])
  return `<!doctype html><html lang="zh"><head><meta charset="utf-8"><title>自学</title>
<style>body{margin:0;padding:32px;font:14px/1.7 system-ui,-apple-system,"Segoe UI",sans-serif;color:#e6e8eb;background:#16181d}
code{background:#22252c;padding:2px 6px;border-radius:4px}h1{font-size:18px;margin:0 0 16px}p{margin:0 0 8px}</style>
</head><body><h1>自学 · 未就绪</h1>
<p>${escape(message)}</p>
<p>指针文件：<code>${escape(configPath)}</code></p>
<p>数据目录：<code>${escape(dataDir || '(未解析)')}</code></p>
</body></html>`
}

/**
 * Read a service without letting cordis' property accessor throw.
 *
 * `ctx.inject([...])` only guarantees the listed services, and a plain property
 * read of anything else can raise instead of answering `undefined`. The trust
 * fence would then turn every request into a 400, so the lookup stays defensive.
 * @param {any} scope - the context the `webServer` was injected into.
 * @param {string} name - service name.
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
 * Register the `/selfstudy` surface behind the connection trust fence.
 * @param {any} ctx - the Host cordis context.
 */
export function apply(ctx) {
  // The plan (§1.2 第 5 条) asks for an *active* injection of `llm`, not just a
  // passive `ctx.get('llm')`. `inject` is optional-only in cordis: a deployment
  // that never mounted an LLM keeps booting, and the callback simply never runs,
  // so `aiSlot.scope` stays `null` and every AI route degrades to
  // 「AI 不可用」 with a reason. That is the contract the desk prints.
  const aiSlot = { scope: null }
  try {
    ctx.inject(['llm'], (llmScope) => {
      aiSlot.scope = llmScope
      ctx.logger?.info?.('[dsh-selfstudy] LLM service injected')
      llmScope.effect(() => {
        if (aiSlot.scope === llmScope) aiSlot.scope = null
      }, 'dsh-selfstudy: llm slot')
    })
  } catch (error) {
    // Older hosts may not offer optional injection; the passive read still works.
    ctx.logger?.warn?.('[dsh-selfstudy] llm inject unavailable: %s', error?.message ?? error)
  }

  ctx.inject(['webServer'], (scope) => {
    try {
      const dispose = scope.webServer.register({
        kind: 'prefix',
        path: MOUNT,
        handler: async (req, res) => {
          // A throw would become an opaque 400 from the web server, so every
          // failure is answered here where the reason is still readable.
          try {
            await serve(req, res, scope, aiSlot)
          } catch (error) {
            ctx.logger?.warn?.(
              '[dsh-selfstudy] request failed: %s',
              error?.stack ?? error?.message ?? error
            )
            if (!res.headersSent) {
              sendJson(res, 500, { ok: false, error: String(error?.message ?? error) })
            } else {
              res.destroy()
            }
          }
        },
      })

      scope.effect(() => dispose, 'dsh-selfstudy: web route')
    } catch (error) {
      ctx.logger?.warn?.('[dsh-selfstudy] web route registration failed: %s', error?.message ?? error)
    }
  })
}

/**
 * Read a JSON request body, bounded.
 *
 * The desk only ever posts small objects (a card id list, a grade). A cap keeps
 * a malformed or hostile request from buffering unbounded memory into the host
 * process.
 * @param {import('node:http').IncomingMessage} req
 * @param {number} limit
 */
async function readJsonBody(req, limit = 64 * 1024) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > limit) throw new Error(`请求体超过 ${limit} 字节`)
    chunks.push(chunk)
  }
  if (chunks.length === 0) return {}
  const text = Buffer.concat(chunks).toString('utf8')
  if (text.trim() === '') return {}
  try {
    return JSON.parse(text)
  } catch {
    throw new Error('请求体不是合法 JSON')
  }
}

/**
 * Open the study database for one request and always close it.
 *
 * `node:sqlite` is synchronous, so a handle per request is cheap and keeps the
 * host from holding a lock between requests (an external `python study.py` may
 * want the same file).
 * @template T
 * @param {() => Promise<T>} fn
 * @returns {Promise<T>}
 */
async function withStudyDb(fn) {
  const data = await resolveDataDir()
  if (data.dataDir === '') {
    const error = new Error(data.error ?? 'DATA_DIR 未配置')
    error.statusCode = 503
    throw error
  }
  const { db } = openStudyDb(data.dataDir)
  try {
    return await fn(db)
  } finally {
    try {
      db.close()
    } catch {
      /* closing twice is not worth reporting */
    }
  }
}

/**
 * Same as {@link withStudyDb} but also hands the caller the resolved data dir.
 *
 * The importer needs both: the database to register rows and `dataDir/vault` as
 * the on-disk root. Keeping the open/close discipline in one place means the
 * import routes cannot leak a handle when MinerU throws mid-parse.
 *
 * @template T
 * @param {(db: any, ctx: { dataDir: string, mineruPath: string, vaultRoot: string }) => Promise<T>} fn
 * @returns {Promise<T>}
 */
async function withVault(fn) {
  const data = await resolveDataDir()
  if (data.dataDir === '') {
    const error = new Error(data.error ?? 'DATA_DIR 未配置')
    error.statusCode = 503
    throw error
  }
  const { db } = openStudyDb(data.dataDir)
  try {
    return await fn(db, {
      dataDir: data.dataDir,
      mineruPath: data.mineruPath,
      vaultRoot: join(data.dataDir, 'vault'),
    })
  } finally {
    try {
      db.close()
    } catch {
      /* closing twice is not worth reporting */
    }
  }
}

/**
 * `/selfstudy/api/*` — the study desk's data surface.
 * @param {import('node:http').IncomingMessage} req
 * @param {import('node:http').ServerResponse} res
 * @param {string} route - path after `api/`.
 * @param {URL} url
 * @param {any} [scope] - the `webServer` scope, needed by the AI routes for
 *   `ctx.get('llm')` / `agentDefaultModel`. Omitted by older callers.
 */
async function serveApi(req, res, route, url, scope, aiScope) {
  const isRead = req.method === 'GET' || req.method === 'HEAD'

  try {
    // ── reads ───────────────────────────────────────────────────────────
    if (route === 'subjects' && isRead) {
      const payload = await withStudyDb((db) => ({
        subjects: listSubjects(db),
        streak: reviewStreak(db),
      }))
      sendJson(res, 200, payload)
      return
    }

    if (route === 'dashboard' && isRead) {
      const subjectId = url.searchParams.get('subject') ?? ''
      if (!subjectId) {
        sendJson(res, 400, { ok: false, error: '缺少 subject 参数' })
        return
      }
      const payload = await withStudyDb((db) => subjectDashboard(db, subjectId))
      sendJson(res, 200, payload)
      return
    }

    if (route === 'audit-queue' && isRead) {
      const subjectId = url.searchParams.get('subject') ?? ''
      const limit = Number(url.searchParams.get('limit') ?? 20)
      if (!subjectId) {
        sendJson(res, 400, { ok: false, error: '缺少 subject 参数' })
        return
      }
      const cards = await withStudyDb((db) => auditQueue(db, subjectId, limit))
      sendJson(res, 200, { cards })
      return
    }

    if (route === 'review-queue' && isRead) {
      const subjectId = url.searchParams.get('subject') ?? ''
      const limit = Number(url.searchParams.get('limit') ?? 30)
      if (!subjectId) {
        sendJson(res, 400, { ok: false, error: '缺少 subject 参数' })
        return
      }
      const cards = await withStudyDb((db) => reviewQueue(db, subjectId, limit))
      sendJson(res, 200, { cards })
      return
    }

    if (route === 'cards' && isRead) {
      const payload = await withStudyDb((db) => listCards(db, {
        subjectId: url.searchParams.get('subject') ?? '',
        audit: url.searchParams.get('audit') ?? '',
        q: url.searchParams.get('q') ?? '',
        limit: Number(url.searchParams.get('limit') ?? 50),
        offset: Number(url.searchParams.get('offset') ?? 0),
      }))
      sendJson(res, 200, payload)
      return
    }

    // ── writes ──────────────────────────────────────────────────────────
    if (route === 'audit' && req.method === 'POST') {
      const body = await readJsonBody(req)
      const result = await withStudyDb((db) => applyAudit(db, body))
      sendJson(res, 200, { ok: true, ...result })
      return
    }

    if (route === 'grade' && req.method === 'POST') {
      const body = await readJsonBody(req)
      const result = await withStudyDb((db) => gradeCard(db, body))
      sendJson(res, 200, { ok: true, ...result })
      return
    }

    if (route === 'undo' && req.method === 'POST') {
      const body = await readJsonBody(req)
      const result = await withStudyDb((db) => undoReview(db, body))
      sendJson(res, 200, { ok: true, ...result })
      return
    }

    if (route === 'phase' && req.method === 'POST') {
      const body = await readJsonBody(req)
      const result = await withStudyDb((db) => setStudyPhase(db, body))
      sendJson(res, 200, { ok: true, ...result })
      return
    }

    // ── M2.1 importer ───────────────────────────────────────────────────
    // `plan` is a dry run: it hashes the source, probes the PDF and reports the
    // conflict verdict so the desk can raise the 覆盖/并存 dialog *before* any
    // byte lands on disk. `commit` repeats those checks itself, so a client that
    // skips `plan` still cannot bypass duplicate detection.

    if (route === 'import/roles' && isRead) {
      sendJson(res, 200, { ok: true, docRoles: DOC_ROLES, conflictActions: CONFLICT_ACTIONS })
      return
    }

    if (route === 'resources' && isRead) {
      const subjectId = url.searchParams.get('subject') ?? ''
      if (!subjectId) {
        sendJson(res, 400, { ok: false, error: '缺少 subject 参数' })
        return
      }
      const resources = await withStudyDb((db) => listResources(db, {
        subjectId,
        includeArchived: url.searchParams.get('archived') === '1',
      }))
      sendJson(res, 200, { ok: true, resources })
      return
    }

    if (route === 'resource-units' && isRead) {
      const resourceId = url.searchParams.get('resource') ?? ''
      if (!resourceId) {
        sendJson(res, 400, { ok: false, error: '缺少 resource 参数' })
        return
      }
      const units = await withStudyDb((db) => listResourceUnits(db, resourceId))
      sendJson(res, 200, { ok: true, units })
      return
    }

    if (route === 'import/plan' && req.method === 'POST') {
      const body = await readJsonBody(req)
      const data = await resolveDataDir()
      const result = await withStudyDb((db) => planImport(db, {
        ...body,
        mineruPath: data.mineruPath,
      }))
      sendJson(res, result.ok === false ? 400 : 200, result)
      return
    }

    if (route === 'import/commit' && req.method === 'POST') {
      const body = await readJsonBody(req)
      // Parsing a 40-page scan takes minutes; the default body timeout is not
      // the constraint, but the host's request timeout might be. Nothing here
      // streams, so the desk polls the returned summary instead.
      const result = await withVault((db, ctx) => commitImport(db, {
        ...body,
        vaultRoot: ctx.vaultRoot,
        mineruPath: body.mineruPath || ctx.mineruPath,
      }))
      sendJson(res, 200, result)
      return
    }

    if (route === 'vault/repair' && req.method === 'POST') {
      const body = await readJsonBody(req)
      const result = await withVault((db, ctx) => repairVaultPointers(db, {
        vaultRoot: ctx.vaultRoot,
        dryRun: body.dryRun !== false,
      }))
      sendJson(res, 200, { ok: true, ...result })
      return
    }

    if (route === 'subjects/ensure' && req.method === 'POST') {
      const body = await readJsonBody(req)
      const id = String(body.id ?? '').trim()
      const name = String(body.name ?? '').trim()
      if (!id || !name) {
        sendJson(res, 400, { ok: false, error: '缺少 id 或 name' })
        return
      }
      const result = await withStudyDb((db) => ensureSubject(db, id, name, String(body.term ?? '')))
      sendJson(res, 200, { ok: true, ...result })
      return
    }

    // ── M2.2 AI surface: status, streaming relay, syllabus weights ───────
    // Every AI route answers with a VALUE on failure (`ok:false` + `reason`)
    // rather than a throw, because the desk must keep working with no model:
    // the manual 0/1/2/3 editor sits next to the AI panel and never depends
    // on it.

    if (route === 'ai/status' && isRead) {
      sendJson(res, 200, aiStatus(aiScope))
      return
    }

    if (route === 'ai/weights' && isRead) {
      const subjectId = url.searchParams.get('subject') ?? ''
      if (!subjectId) {
        sendJson(res, 400, { ok: false, error: '缺少 subject 参数' })
        return
      }
      const phase = url.searchParams.get('phase') ?? ''
      const weights = await withStudyDb((db) => listTopicWeights(db, { subjectId, phase }))
      sendJson(res, 200, { ok: true, weights })
      return
    }

    if (route === 'ai/weights' && req.method === 'POST') {
      const body = await readJsonBody(req)
      const result = await withStudyDb((db) => upsertTopicWeights(db, {
        subjectId: String(body.subjectId ?? ''),
        phase: String(body.phase ?? ''),
        sourceType: 'manual',
        items: Array.isArray(body.items) ? body.items : [],
      }))
      sendJson(res, 200, { ok: true, ...result })
      return
    }

    if (route === 'ai/weights/delete' && req.method === 'POST') {
      const body = await readJsonBody(req)
      const result = await withStudyDb((db) => deleteTopicWeights(db, body))
      sendJson(res, 200, { ok: true, ...result })
      return
    }

    if (route === 'ai/weights/draft' && req.method === 'POST') {
      // Offline path: slide headings → `manual` rows at weight 2, ready to star.
      const body = await readJsonBody(req)
      const result = await withVault((db, ctx) => draftWeightsFromOutline(db, {
        subjectId: String(body.subjectId ?? ''),
        phase: String(body.phase ?? ''),
        vaultRoot: ctx.vaultRoot,
        resourceId: body.resourceId ? String(body.resourceId) : undefined,
      }))
      sendJson(res, 200, result)
      return
    }

    if (route === 'ai/weights/extract' && req.method === 'POST') {
      // A full deck extraction is one long model call; the desk waits on it
      // and shows a spinner, so this is deliberately not streamed.
      const body = await readJsonBody(req)
      const result = await withVault((db, ctx) => extractTopicWeights(db, aiScope, {
        subjectId: String(body.subjectId ?? ''),
        phase: String(body.phase ?? ''),
        resourceId: body.resourceId ? String(body.resourceId) : undefined,
        vaultRoot: ctx.vaultRoot,
        write: body.dryRun === true ? false : true,
      }))
      sendJson(res, 200, result)
      return
    }

    if (route === 'ai/stream' && req.method === 'POST') {
      const body = await readJsonBody(req, 256 * 1024)
      await relayStream(req, res, aiScope, {
        prompt: String(body.prompt ?? ''),
        system: typeof body.system === 'string' && body.system !== '' ? body.system : undefined,
        maxTokens: Number(body.maxTokens) > 0 ? Number(body.maxTokens) : undefined,
      })
      return
    }

    // ── M2.3 self-study loop: tree → lesson → cards → feynman ────────────
    // The tree is a pure read of resources × topic_weights; every AI step
    // answers with a value on failure so the desk keeps working offline.

    if (route === 'study/meta' && isRead) {
      sendJson(res, 200, {
        ok: true,
        weightPhases: WEIGHT_PHASES,
        depthLabel: DEPTH_LABEL,
        cardBand: CARD_BAND,
        feynmanLabel: FEYNMAN_LABEL,
      })
      return
    }

    if (route === 'study/tree' && isRead) {
      const subjectId = url.searchParams.get('subject') ?? ''
      if (!subjectId) {
        sendJson(res, 400, { ok: false, error: '缺少 subject 参数' })
        return
      }
      const tree = await withStudyDb((db) => buildStudyTree(db, {
        subjectId,
        phase: url.searchParams.get('phase') ?? '',
        includeArchived: url.searchParams.get('archived') === '1',
      }))
      sendJson(res, 200, tree)
      return
    }

    if (route === 'study/course' && isRead) {
      const subjectId = url.searchParams.get('subject') ?? ''
      if (!subjectId) {
        sendJson(res, 400, { ok: false, error: '缺少 subject 参数' })
        return
      }
      const payload = await withStudyDb((db) => listCourse(db, {
        subjectId,
        phase: url.searchParams.get('phase') ?? '',
      }))
      sendJson(res, 200, payload)
      return
    }

    if (route === 'study/course/ensure' && req.method === 'POST') {
      const body = await readJsonBody(req)
      const result = await withStudyDb((db) => ensureCourse(db, {
        subjectId: String(body.subjectId ?? ''),
        phase: String(body.phase ?? ''),
      }))
      sendJson(res, 200, result)
      return
    }

    if (route === 'study/lesson' && isRead) {
      const lessonId = url.searchParams.get('id') ?? ''
      const got = await withStudyDb((db) => getLesson(db, lessonId))
      sendJson(res, got.ok === false ? 404 : 200, got)
      return
    }

    if (route === 'study/teach' && req.method === 'POST') {
      // A lesson rewrite is one long model call; the desk shows a spinner and
      // waits, so this deliberately does not stream.
      const body = await readJsonBody(req)
      const result = await withVault((db, ctx) => teachLesson(db, aiScope, {
        lessonId: String(body.lessonId ?? ''),
        vaultRoot: ctx.vaultRoot,
        force: body.force === true,
      }))
      sendJson(res, 200, result)
      return
    }

    if (route === 'study/explain' && req.method === 'POST') {
      const body = await readJsonBody(req, 128 * 1024)
      const result = await withStudyDb((db) => explainFurther(db, aiScope, {
        lessonId: String(body.lessonId ?? ''),
        question: String(body.question ?? ''),
      }))
      sendJson(res, 200, result)
      return
    }

    if (route === 'study/cards' && req.method === 'POST') {
      const body = await readJsonBody(req)
      const result = await withStudyDb((db) => extractLessonCards(db, aiScope, {
        lessonId: String(body.lessonId ?? ''),
        dryRun: body.dryRun === true,
      }))
      sendJson(res, 200, result)
      return
    }

    if (route === 'study/card' && req.method === 'POST') {
      const body = await readJsonBody(req)
      const result = await withStudyDb((db) => addManualCard(db, body))
      sendJson(res, 200, result)
      return
    }

    if (route === 'study/feynman' && req.method === 'POST') {
      const body = await readJsonBody(req, 128 * 1024)
      const result = await withStudyDb((db) => gradeFeynman(db, aiScope, {
        lessonId: String(body.lessonId ?? ''),
        note: String(body.note ?? ''),
        selfLevel: Number(body.selfLevel ?? 0),
      }))
      sendJson(res, 200, result)
      return
    }

    if (route === 'study/lesson/complete' && req.method === 'POST') {
      const body = await readJsonBody(req)
      const result = await withStudyDb((db) => completeLesson(db, String(body.lessonId ?? '')))
      sendJson(res, result.ok === false ? 404 : 200, result)
      return
    }

    sendJson(res, 404, { ok: false, error: `未知接口：${req.method} api/${route}` })
  } catch (error) {
    const status = Number(error?.statusCode) || 400
    sendJson(res, status, { ok: false, error: String(error?.message ?? error) })
  }
}

/**
 * The request pipeline behind the fence.
 * @param {import('node:http').IncomingMessage} req
 * @param {import('node:http').ServerResponse} res
 * @param {any} scope
 */
async function serve(req, res, scope, aiSlot) {  // Same-origin fence first: a cross-site request never reaches the desk, not
  // even the static bundle, so no read is a CSRF pivot.
  const connection = serviceOrUndefined(scope, 'connection')
  if (typeof connection?.requestRejection === 'function') {
    const rejection = connection.requestRejection(req)
    if (rejection !== undefined) {
      res.statusCode = rejection
      res.end()
      return
    }
  } else {
    // No connection service means we cannot tell one origin from another;
    // refusing is the only safe read of that state.
    sendText(res, 403, 'forbidden: no connection trust surface')
    return
  }

  const url = new URL(String(req.url), 'http://localhost')
  const pathname = url.pathname

  // Read-only GET/HEAD for static assets, POST for the study-desk mutations.
  if (req.method !== 'GET' && req.method !== 'HEAD' && req.method !== 'POST') {
    res.statusCode = 405
    res.setHeader('allow', 'GET, HEAD, POST')
    res.end()
    return
  }

  // /selfstudy → /selfstudy/ so relative URLs inside the desk resolve.
  if (pathname === MOUNT) {
    res.statusCode = 308
    res.setHeader('location', MOUNT + '/')
    res.end()
    return
  }

  const rest = pathname.slice(MOUNT.length).replace(/^\/+/, '')


  if (rest === 'api/ping') {
    // The probe stays read-only: POST here is a mistake, not a mutation.
    if (req.method === 'POST') {
      res.statusCode = 405
      res.setHeader('allow', 'GET, HEAD')
      res.end()
      return
    }
    const data = await resolveDataDir()
    sendJson(res, 200, {
      ok: true,
      plugin: 'dsh-selfstudy',
      version: '0.1.0',
      greeting: 'hello selfstudy',
      dataDir: data.dataDir,
      mineruPath: data.mineruPath,
      configPath: data.configPath,
      dataDirError: data.error ?? null,
      node: process.version,
      now: Date.now(),
    })
    return
  }

  if (rest === 'api/status') {
    const data = await resolveDataDir()
    const ready = data.dataDir !== '' && existsSync(data.dataDir)
    sendJson(res, 200, { ok: ready, dataDir: data.dataDir, error: data.error ?? null })
    return
  }

  // ── M1.3 study desk API ────────────────────────────────────────────────
  // Every route below resolves the data dir per request: the pointer file is
  // the single source of truth and may be edited while the host keeps running.
  if (rest.startsWith('api/')) {
    await serveApi(req, res, rest.slice('api/'.length), url, scope, aiSlot?.scope ?? scope)
    return
  }

  if (rest === '' || rest === 'index.html') {
    const data = await resolveDataDir()
    if (data.dataDir !== '') {
      // Best effort: the desk may be the first thing that ever touches it.
      await mkdir(data.dataDir, { recursive: true }).catch(() => {})
    }
    try {
      await stat(join(WEB_ROOT, 'index.html'))
      await sendFile(res, WEB_ROOT, 'index.html')
    } catch {
      const html = diagnosticHtml(
        data.error ?? 'web/index.html 缺失',
        data.configPath,
        data.dataDir
      )
      res.statusCode = 200
      res.setHeader('content-type', 'text/html; charset=utf-8')
      res.setHeader('cache-control', 'no-store')
      res.end(html)
    }
    return
  }

  if (rest === 'assets' || rest.startsWith('assets/')) {
    await sendFile(res, ASSETS_ROOT, rest.slice('assets'.length).replace(/^\/+/, ''))
    return
  }

  // ── vault: the imported material itself ────────────────────────────────
  // `vault/<subject_id>/<doc_role>/<resource>/chapters/0001_x.md` is exactly the
  // shape `resources.vault_rel_dir` + `resource_units.file_rel_path` describe, so
  // the browser never has to translate a path: it just prepends `./vault/`.
  // `sendFile` already rejects `..` escapes via its resolve-prefix check.
  if (rest === 'vault' || rest.startsWith('vault/')) {
    const data = await resolveDataDir()
    if (data.dataDir === '') {
      res.statusCode = 503
      res.setHeader('content-type', 'text/plain; charset=utf-8')
      res.end('DATA_DIR 未配置')
      return
    }
    const rel = rest.slice('vault'.length).replace(/^\/+/, '')
    if (rel === '') {
      res.statusCode = 404
      res.end()
      return
    }
    await sendFile(res, join(data.dataDir, 'vault'), decodeURIComponent(rel))
    return
  }

  await sendFile(res, WEB_ROOT, rest)
}
