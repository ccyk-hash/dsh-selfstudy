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
  reviewQueueDetailed, applyAudit, gradeCard, undoReview, reviewStreak,
  setStudyPhase, setSubjectStatus, SUBJECT_STATUSES,
  createCard, updateCard, deleteCard,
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
import {
  saveUserImage, resolveUserImage, IMAGE_DIR, IMAGE_URL_PREFIX, IMAGE_MAX_BYTES,
} from './images.js'
import {
  ensureDailyBackup, listBackups, BACKUP_DIR, BACKUP_KEEP,
} from './backup.js'
import {
  ERR_TYPES, CHAP_ALERT_THRESHOLD, createMistake, updateMistake, deleteMistake,
  listMistakes, explainMistake, setMistakeNote, mistakeToCard,
} from './mistakes.js'
import {
  buildBlueprint, createExam, listExams, getExam, deleteExam, addExamMistake,
  examForPrint, toLatex, toMarkdown, DEFAULT_TOTAL, TYPE_ORDER, readSampleHtml,
} from './exam.js'
import { buildStats, reviewTrend, TREND_DAYS } from './stats.js'
import { buildIndex, indexStatus } from './search.js'
import { openSearchDb } from './db.js'
import { EXPORT_FORMATS, exportCards } from './export.js'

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

/** HTML-escape for values interpolated into a server-rendered page. */
function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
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

  // M3.4：把自学台接到 agent 面（4 个 `study_*` 工具 + `/study` 命令）。
  //
  // 只 `inject(['tools'])`：工具是主入口，`commands` 在挂载时用
  // `serviceOrUndefined()` 防御性读取——某些部署没装命令服务，不该连工具一起丢。
  //
  // **不能拆成两次 inject**：两次会拿到两个不同的派生 scope，各触发一次挂载，
  // 同一批工具注册两遍，宿主按重名冲突直接抛错。
  try {
    ctx.inject(['tools'], (scope) => {
      void mountAgentSurface(scope)
    })
  } catch (error) {
    ctx.logger?.warn?.('[dsh-selfstudy] tools inject unavailable: %s', error?.message ?? error)
  }
}

/**
 * 挂载 M3.4 的 agent 面。失败只记日志，返回 `undefined`。
 *
 * 幂等：同一个 scope 只挂一次（`apply` 可能被宿主重放）。
 *
 * @param {any} scope - 同时拿到 `tools` 与 `commands` 的 cordis 作用域
 */
const mountedSurfaces = new WeakSet()

async function mountAgentSurface(scope) {
  if (scope === null || typeof scope !== 'object') return
  if (mountedSurfaces.has(scope)) return
  mountedSurfaces.add(scope)

  let mod
  try {
    mod = await import('./agent.js')
  } catch (error) {
    scope.logger?.warn?.('[dsh-selfstudy] agent.js 加载失败：%s', error?.message ?? error)
    return
  }

  const deps = {
    withStudyDb,
    withData: withVault,
    logger: scope.logger,
  }

  if (serviceOrUndefined(scope, 'tools') !== undefined) {
    try {
      const disposers = mod.registerStudyTools(scope, deps)
      scope.effect(() => () => { for (const d of disposers) { try { d() } catch { /* 已卸载 */ } } },
        'dsh-selfstudy: agent tools')
      scope.logger?.info?.('[dsh-selfstudy] 已注册 %d 个 agent 工具', disposers.length)
    } catch (error) {
      scope.logger?.warn?.('[dsh-selfstudy] agent 工具注册失败：%s', error?.message ?? error)
    }
  }

  if (serviceOrUndefined(scope, 'commands') !== undefined) {
    try {
      const disposers = mod.registerStudyCommand(scope, deps)
      scope.effect(() => () => { for (const d of disposers) { try { d() } catch { /* 已卸载 */ } } },
        'dsh-selfstudy: /study command')
      scope.logger?.info?.('[dsh-selfstudy] 已注册 /study 命令')
    } catch (error) {
      scope.logger?.warn?.('[dsh-selfstudy] /study 命令注册失败：%s', error?.message ?? error)
    }
  }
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
 * 同时打开两个库（M4.2）：建索引要读 `study.db` 的资料清单、写 `search_index.db`。
 * 两个句柄一起开、一起关，避免建索引中途失败留下半个索引库连接。
 *
 * @template T
 * @param {(ctx: { studyDb: any, searchDb: any, dataDir: string }) => Promise<T>|T} fn
 * @returns {Promise<T>}
 */
async function withBothDbs(fn) {
  const data = await resolveDataDir()
  if (data.dataDir === '') {
    const error = new Error(data.error ?? 'DATA_DIR 未配置')
    error.statusCode = 503
    throw error
  }
  const { db: studyDb } = openStudyDb(data.dataDir)
  const { db: searchDb } = openSearchDb(data.dataDir)
  try {
    return await fn({ studyDb, searchDb, dataDir: data.dataDir })
  } finally {
    for (const db of [studyDb, searchDb]) {
      try {
        db.close()
      } catch {
        /* closing twice is not worth reporting */
      }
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
      const includeArchived = url.searchParams.get('archived') === '1'
      const payload = await withStudyDb((db) => ({
        subjects: listSubjects(db, { includeArchived }),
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

    // M4.1：统计与诊断。`scope=all` 是跨科总览，`scope=subject` 是单科独立评估；
    // 前端切学科时换 `subject` 参数重取，不缓存——数字要跟着 SQLite 走。
    if (route === 'stats' && isRead) {
      const scope = url.searchParams.get('scope') === 'subject' ? 'subject' : 'all'
      const subjectId = url.searchParams.get('subject') ?? ''
      if (scope === 'subject' && !subjectId) {
        sendJson(res, 400, { ok: false, error: 'scope=subject 时必须给 subject 参数' })
        return
      }
      const payload = await withStudyDb((db) => buildStats(db, { scope, subjectId }))
      sendJson(res, 200, payload)
      return
    }

    // 趋势单独一条路由：总览页只需要这一张图时不必拉全量诊断。
    if (route === 'stats/trend' && isRead) {
      const subjectId = url.searchParams.get('subject') ?? ''
      const days = Number(url.searchParams.get('days') ?? TREND_DAYS)
      const payload = await withStudyDb((db) => reviewTrend(db, { subjectId, days }))
      sendJson(res, 200, payload)
      return
    }

    // M4.2：全文检索。`q` 是检索词，`subject` 限定学科，`limit` 默认 10。
    // 索引缺席时 `runSearch` 自己退化为 LIKE 并在 `notice` 里说明，所以这里
    // 永远 200——「检索没建」不该表现成「接口坏了」。
    if (route === 'search' && isRead) {
      const q = url.searchParams.get('q') ?? url.searchParams.get('query') ?? ''
      if (q.trim() === '') {
        sendJson(res, 400, { ok: false, error: '缺少检索词 q' })
        return
      }
      const subject = url.searchParams.get('subject') ?? ''
      const limit = Number(url.searchParams.get('limit') ?? 20)
      // `agent.js` 走懒加载：它承载 DSH 工具注册，加载失败不该把整个 HTTP 面
      // 拖下水（`mountAgentSurface` 里也是同样的取舍）。模块缓存保证只解析一次。
      const { runSearch } = await import('./agent.js')
      const payload = await withVault((db, ctx) => runSearch(db, ctx.dataDir, { query: q, subject, limit }))
      sendJson(res, 200, payload)
      return
    }

    // 索引自述：前端「检索」面板据此决定显示「已建 / 待建 / 格式过期」。
    if (route === 'search/status' && isRead) {
      const payload = await withBothDbs(({ searchDb }) => indexStatus(searchDb))
      sendJson(res, 200, payload)
      return
    }

    // 一键重建。`force=1` 清空重来（验收「删库可无损重建」走这条）；
    // 不带 `force` 是增量，指纹没变的 doc 直接跳过。
    if (route === 'search/rebuild' && !isRead) {
      const force = ['1', 'true', 'yes'].includes(String(url.searchParams.get('force') ?? '').toLowerCase())
      const stats = await withBothDbs(({ studyDb, searchDb, dataDir }) =>
        buildIndex(studyDb, searchDb, { dataDir, force }),
      )
      sendJson(res, 200, { ok: true, ...stats })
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
      const payload = await withStudyDb((db) => {
        const { cards, policy } = reviewQueueDetailed(db, subjectId, limit)
        return {
          cards,
          phase: policy.phase,
          retention: policy.retention,
          weighted: policy.weighted,
          weightRows: policy.weightRows,
          notice: policy.notice,
        }
      })
      sendJson(res, 200, payload)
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

    // ── M4.3 数据逃生舱 ─────────────────────────────────────────────────
    // 四种格式一个入口：`format` 选形状，`subject` 收窄到单科。导出是纯读，
    // 走 GET 以便浏览器直接 `<a download>`。
    if (route === 'export' && isRead) {
      const format = (url.searchParams.get('format') ?? 'csv').toLowerCase()
      const payload = await withStudyDb((db) => exportCards(db, {
        format,
        subjectId: url.searchParams.get('subject') ?? '',
        audit: url.searchParams.get('audit') ?? '',
      }))
      if (payload.ok === false) {
        sendJson(res, 400, payload)
        return
      }
      res.statusCode = 200
      res.setHeader('content-type', payload.contentType)
      res.setHeader('cache-control', 'no-store')
      res.setHeader('content-disposition', `attachment; filename="${payload.filename}"`)
      res.setHeader('content-length', Buffer.byteLength(payload.body))
      res.end(payload.body)
      return
    }

    if (route === 'export/status' && isRead) {
      // 前端要显示「本次能导出多少张」与可用格式，避免点了才知道是空的。
      const payload = await withStudyDb((db) => {
        const row = db.prepare('SELECT COUNT(*) AS n FROM cards').get()
        const per = db.prepare(
          'SELECT subject_id AS id, COUNT(*) AS n FROM cards GROUP BY subject_id ORDER BY n DESC',
        ).all()
        return {
          ok: true,
          formats: EXPORT_FORMATS,
          total: Number(row?.n ?? 0),
          bySubject: per.map((r) => ({ id: String(r.id), n: Number(r.n) })),
        }
      })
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

    // ── M3.1 结课归档 / 贴图 / 备份 ─────────────────────────────────────
    if (route === 'subject/status' && req.method === 'POST') {
      const body = await readJsonBody(req)
      const result = await withStudyDb((db) => setSubjectStatus(db, body))
      sendJson(res, 200, { ok: true, ...result })
      return
    }

    if (route === 'card/new' && req.method === 'POST') {
      const body = await readJsonBody(req)
      const result = await withStudyDb((db) => createCard(db, body))
      sendJson(res, 200, { ok: true, ...result })
      return
    }

    if (route === 'card/update' && req.method === 'POST') {
      const body = await readJsonBody(req)
      const result = await withStudyDb((db) => updateCard(db, body))
      sendJson(res, 200, { ok: true, ...result })
      return
    }

    if (route === 'card/delete' && req.method === 'POST') {
      const body = await readJsonBody(req)
      const result = await withStudyDb((db) => deleteCard(db, body))
      sendJson(res, 200, { ok: true, ...result })
      return
    }

    if (route === 'subject/statuses' && isRead) {
      sendJson(res, 200, { ok: true, statuses: SUBJECT_STATUSES })
      return
    }

    // ── M3.2 分科错题本 ─────────────────────────────────────────────────
    if (route === 'mistakes' && isRead) {
      const subjectId = url.searchParams.get('subject') ?? ''
      if (!subjectId) {
        sendJson(res, 400, { ok: false, error: '缺少 subject 参数：错题本按科记录' })
        return
      }
      const payload = await withStudyDb((db) => listMistakes(db, {
        subjectId,
        chap: url.searchParams.get('chap') ?? '',
        errType: url.searchParams.get('errType') ?? '',
        q: url.searchParams.get('q') ?? '',
        limit: Number(url.searchParams.get('limit') ?? 50),
        offset: Number(url.searchParams.get('offset') ?? 0),
      }))
      sendJson(res, 200, payload)
      return
    }

    if (route === 'mistake/types' && isRead) {
      sendJson(res, 200, { ok: true, types: ERR_TYPES, threshold: CHAP_ALERT_THRESHOLD })
      return
    }

    if (route === 'mistake/new' && req.method === 'POST') {
      const body = await readJsonBody(req)
      const result = await withStudyDb((db) => createMistake(db, body))
      sendJson(res, 200, { ok: true, ...result })
      return
    }

    if (route === 'mistake/update' && req.method === 'POST') {
      const body = await readJsonBody(req)
      const result = await withStudyDb((db) => updateMistake(db, body))
      sendJson(res, 200, { ok: true, ...result })
      return
    }

    if (route === 'mistake/delete' && req.method === 'POST') {
      const body = await readJsonBody(req)
      const result = await withStudyDb((db) => deleteMistake(db, body))
      sendJson(res, 200, { ok: true, ...result })
      return
    }

    if (route === 'mistake/note' && req.method === 'POST') {
      const body = await readJsonBody(req)
      const result = await withStudyDb((db) => setMistakeNote(db, body))
      sendJson(res, 200, { ok: true, ...result })
      return
    }

    if (route === 'mistake/explain' && req.method === 'POST') {
      const body = await readJsonBody(req)
      // 解析要连模型、写缓存要连库：一次句柄里做完，避免两次开库之间被别人写。
      // 模型不可用时返回 `{ ok:false, code:'AI_UNAVAILABLE' }` 而不是 HTTP 5xx——
      // 前端 `api()` 会把 `ok:false` 的 `reason` 抛成可读消息，离线提示走同一条路。
      const payload = await withStudyDb((db) => explainMistake(db, aiScope, body))
      sendJson(res, 200, payload)
      return
    }

    if (route === 'mistake/to-card' && req.method === 'POST') {
      const body = await readJsonBody(req)
      const result = await withStudyDb((db) => mistakeToCard(db, body))
      sendJson(res, 200, { ok: true, ...result })
      return
    }

    if (route === 'image' && req.method === 'POST') {
      // 贴图请求体是 base64，默认 64 KB 上限会直接把它挡在门外。
      const body = await readJsonBody(req, IMAGE_MAX_BYTES * 2)
      const data = await resolveDataDir()
      if (data.dataDir === '') {
        sendJson(res, 503, { ok: false, error: data.error ?? 'DATA_DIR 未配置' })
        return
      }
      const saved = saveUserImage(data.dataDir, {
        subjectId: String(body.subjectId ?? ''),
        data: String(body.data ?? ''),
        mime: String(body.mime ?? ''),
      })
      sendJson(res, 200, { ok: true, ...saved, url: `${MOUNT}/${IMAGE_URL_PREFIX}/${saved.relPath.slice(IMAGE_DIR.length + 1)}` })
      return
    }

    if (route === 'backups' && isRead) {
      const data = await resolveDataDir()
      if (data.dataDir === '') {
        sendJson(res, 503, { ok: false, error: data.error ?? 'DATA_DIR 未配置' })
        return
      }
      const items = listBackups(data.dataDir).map((b) => ({
        stamp: b.stamp,
        name: b.file.split(/[\\/]/).pop(),
        bytes: b.size,
      }))
      sendJson(res, 200, { ok: true, keep: BACKUP_KEEP, dir: join(data.dataDir, BACKUP_DIR), backups: items })
      return
    }

    if (route === 'backup/now' && req.method === 'POST') {
      const data = await resolveDataDir()
      if (data.dataDir === '') {
        sendJson(res, 503, { ok: false, error: data.error ?? 'DATA_DIR 未配置' })
        return
      }
      const result = await withStudyDb((db) => ensureDailyBackup(db, data.dataDir))
      sendJson(res, 200, { ok: true, ...result })
      return
    }

    // ── M3.3 考前出卷 ───────────────────────────────────────────────────
    // 出卷是纯算术：权重、错题数、卡片数都来自库里既有事实，宿主没挂 LLM
    // 也照样能出卷。`blueprint` 是预填用的草稿（不落库），`exam/new` 才写。

    if (route === 'exam/defaults' && isRead) {
      sendJson(res, 200, { ok: true, totals: DEFAULT_TOTAL, typeOrder: TYPE_ORDER })
      return
    }

    if (route === 'exam/blueprint' && (isRead || req.method === 'POST')) {
      const body = req.method === 'POST' ? await readJsonBody(req) : {}
      const q = (k) => String(body[k] ?? url.searchParams.get(k) ?? '')
      const subjectId = q('subject')
      if (!subjectId) {
        sendJson(res, 400, { ok: false, error: '缺少 subject 参数：出卷按科出' })
        return
      }
      const sampleResourceId = q('sample')
      // 关联样卷时要读它的 HTML 才能拿到题型结构，这一步在库句柄内做，
      // 避免读文件与查库之间样卷被替换成另一份。
      const payload = await withVault(async (db, ctx) => {
        // 样卷 HTML 的读取放在 `exam.js` 里：`resources` 没有 `file_rel_path`
        // 列，路径要由 `vault_rel_dir` + `source_path` 的 basename 还原。
        const sampleHtml = await readSampleHtml(ctx.vaultRoot, sampleResourceId, db)
        return buildBlueprint(db, {
          subjectId,
          phase: q('phase'),
          total: Number(q('total') || 0),
          sampleResourceId,
          sampleHtml,
        })
      })
      sendJson(res, 200, payload)
      return
    }

    if (route === 'exams' && isRead) {
      const subjectId = url.searchParams.get('subject') ?? ''
      if (!subjectId) {
        sendJson(res, 400, { ok: false, error: '缺少 subject 参数' })
        return
      }
      const payload = await withStudyDb((db) => listExams(db, {
        subjectId, limit: Number(url.searchParams.get('limit') ?? 30),
      }))
      sendJson(res, 200, payload)
      return
    }

    if (route === 'exam' && isRead) {
      const examId = url.searchParams.get('id') ?? ''
      if (!examId) {
        sendJson(res, 400, { ok: false, error: '缺少 id 参数' })
        return
      }
      const payload = await withStudyDb((db) => getExam(db, examId))
      sendJson(res, payload.ok === false ? 404 : 200, payload)
      return
    }

    if (route === 'exam/print' && isRead) {
      const examId = url.searchParams.get('id') ?? ''
      if (!examId) {
        sendJson(res, 400, { ok: false, error: '缺少 id 参数' })
        return
      }
      const payload = await withStudyDb((db) => examForPrint(db, examId))
      sendJson(res, payload.ok === false ? 404 : 200, payload)
      return
    }

    if (route === 'exam/new' && req.method === 'POST') {
      const body = await readJsonBody(req)
      const sampleResourceId = String(body.sampleResourceId ?? '')
      const payload = await withVault(async (db, ctx) => {
        const sampleHtml = await readSampleHtml(ctx.vaultRoot, sampleResourceId, db)
        return createExam(db, {
          subjectId: String(body.subjectId ?? ''),
          phase: String(body.phase ?? ''),
          total: Number(body.total ?? 0),
          title: String(body.title ?? ''),
          sampleResourceId,
          sampleHtml,
        })
      })
      sendJson(res, 200, payload)
      return
    }

    if (route === 'exam/delete' && req.method === 'POST') {
      const body = await readJsonBody(req)
      const result = await withStudyDb((db) => deleteExam(db, body.id))
      sendJson(res, 200, { ok: true, ...result })
      return
    }

    if (route === 'exam/export' && isRead) {
      const examId = url.searchParams.get('id') ?? ''
      const format = (url.searchParams.get('format') ?? 'tex').toLowerCase()
      const which = url.searchParams.get('which') === 'answer' ? 'answer' : 'paper'
      if (!examId) {
        sendJson(res, 400, { ok: false, error: '缺少 id 参数' })
        return
      }
      const got = await withStudyDb((db) => getExam(db, examId))
      if (got.ok === false) {
        sendJson(res, 404, got)
        return
      }
      const stem = String(examId).replace(/[^\w.-]+/g, '_').slice(-40)
      if (format === 'md') {
        res.statusCode = 200
        res.setHeader('content-type', 'text/markdown; charset=utf-8')
        res.setHeader('content-disposition', `attachment; filename="${stem}.md"`)
        res.end(toMarkdown(got.exam, which))
        return
      }
      res.statusCode = 200
      res.setHeader('content-type', 'application/x-tex; charset=utf-8')
      res.setHeader('content-disposition', `attachment; filename="${stem}.tex"`)
      res.end(toLatex(got.exam, which))
      return
    }

    if (route === 'exam/mistake' && req.method === 'POST') {
      const body = await readJsonBody(req)
      const result = await withStudyDb((db) => addExamMistake(db, body))
      sendJson(res, 200, result)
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

  // ── M3.3 独立打印窗口 ──────────────────────────────────────────────────
  // `/selfstudy/exam/<id>/print` 是一个**独立页面**：它不加载 desk 的 CSS/JS，
  // 也不进 DSH 侧栏——这正是计划里「无侧栏干扰、A4 自动分页」的落点。
  // 卷面数据直接注入 HTML，所以刷新、另存、直接分享这个 URL 都能出同一份卷子。
  {
    const printMatch = rest.match(/^exam\/(.+)\/print$/)
    if (printMatch) {
      const examId = decodeURIComponent(printMatch[1])
      const got = await withStudyDb((db) => examForPrint(db, examId))
      const templatePath = join(WEB_ROOT, 'exam-print.html')
      let template = ''
      try {
        template = await readFile(templatePath, 'utf8')
      } catch {
        sendText(res, 500, 'web/exam-print.html 缺失')
        return
      }
      if (got.ok === false) {
        res.statusCode = 404
        res.setHeader('content-type', 'text/html; charset=utf-8')
        res.setHeader('cache-control', 'no-store')
        res.end(`<!DOCTYPE html><meta charset="utf-8"><title>卷子不存在</title>
<body style="font-family:system-ui;padding:48px;color:#333">
<h1 style="font-size:18px">卷子不存在</h1>
<p style="color:#666">${escapeHtml(got.reason ?? examId)}</p>
<p><a href="${MOUNT}/">回到书桌</a></p>`)
        return
      }
      // `</script>` 注入防护：JSON 里的 `<` 全部转成 \u003c，页面脚本照常解析。
      const payload = JSON.stringify(got).replace(/</g, '\\u003c')
      const html = template
        .split('__EXAM_DATA__').join(payload)
        .split('__EXAM_TITLE__').join(escapeHtml(got.exam.title))
        .split('__EXAM_HINT__').join(`共 ${got.questions.length} 题`)
        .split('__ASSET_PREFIX__').join(`${MOUNT}/assets`)
        .split('__API_PREFIX__').join(`${MOUNT}/api`)
      res.statusCode = 200
      res.setHeader('content-type', 'text/html; charset=utf-8')
      res.setHeader('cache-control', 'no-store')
      res.end(html)
      return
    }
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

  // ── user-images: `Ctrl+V` 贴进来的 ChemDraw / 机理截图 ─────────────────
  // 卡片正文里写的是相对路径 `user_images/<subject>/<file>`，浏览器前缀换成
  // `/selfstudy/user-images/`。`resolveUserImage` 只认这一种形状，越界/非法
  // 扩展名直接 404，`sendFile` 再兜一层前缀校验。
  if (rest === IMAGE_URL_PREFIX || rest.startsWith(`${IMAGE_URL_PREFIX}/`)) {
    const data = await resolveDataDir()
    if (data.dataDir === '') {
      res.statusCode = 503
      res.setHeader('content-type', 'text/plain; charset=utf-8')
      res.end('DATA_DIR 未配置')
      return
    }
    const rel = decodeURIComponent(rest.slice(IMAGE_URL_PREFIX.length).replace(/^\/+/, ''))
    const target = resolveUserImage(data.dataDir, `${IMAGE_DIR}/${rel}`)
    if (target === '') {
      sendText(res, 404, 'not found')
      return
    }
    await sendFile(res, join(data.dataDir, IMAGE_DIR), `${rel}`)
    return
  }

  await sendFile(res, WEB_ROOT, rest)
}
