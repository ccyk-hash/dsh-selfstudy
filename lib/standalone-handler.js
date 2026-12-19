/**
 * lib/standalone-handler.js — 浏览器独立模式的 HTTP 处理器。
 *
 * 这里只依赖 Node 与 dsh-selfstudy 自己的业务模块，不依赖 DSH / Cordis。
 * 路由与响应契约以 lib/index.js 为准；共享核心路由仍走 lib/routes.js。
 */

import { existsSync, createReadStream } from 'node:fs'
import { mkdir, readFile, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, extname, join, normalize, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

import { openStudyDb, openSearchDb } from './db.js'
import { dispatchCoreRoute, readJsonBody, resolveVaultRequest } from './routes.js'
import {
  listSubjects, subjectDashboard, listCards, auditQueue, reviewQueue,
  reviewQueueDetailed, applyAudit, auditGroups, applyAuditByGroup, gradeCard, undoReview, reviewStreak,
  setStudyPhase, setSubjectStatus, SUBJECT_STATUSES,
  createCard, updateCard, deleteCard,
} from './study.js'
import {
  DOC_ROLES, CONFLICT_ACTIONS, planImport, commitImport, repairVaultPointers,
  listResources, listResourceUnits, ensureSubject,
} from './importer.js'
import { startImportJob, getImportJob } from './import-jobs.js'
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
import { EXPORT_FORMATS, exportCards } from './export.js'

const HERE = dirname(fileURLToPath(import.meta.url))
const PKG_ROOT = resolve(HERE, '..')
const WEB_ROOT = join(PKG_ROOT, 'web')
const ASSETS_ROOT = join(PKG_ROOT, 'assets')
const PWA_ROOTS = Object.freeze([
  join(PKG_ROOT, 'web-standalone'),
  join(ASSETS_ROOT, 'pwa'),
])

/** 独立模式的挂载点。 */
export const MOUNT = '/selfstudy'

/** 静态文件扩展名 → Content-Type。 */
export const MIME = new Map([
  ['.html', 'text/html; charset=utf-8'],
  ['.js', 'text/javascript; charset=utf-8'],
  ['.mjs', 'text/javascript; charset=utf-8'],
  ['.css', 'text/css; charset=utf-8'],
  ['.json', 'application/json; charset=utf-8'],
  ['.webmanifest', 'application/manifest+json; charset=utf-8'],
  ['.svg', 'image/svg+xml'],
  ['.png', 'image/png'],
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.webp', 'image/webp'],
  ['.gif', 'image/gif'],
  ['.ico', 'image/x-icon'],
  ['.woff', 'font/woff'],
  ['.woff2', 'font/woff2'],
  ['.ttf', 'font/ttf'],
  ['.otf', 'font/otf'],
  ['.map', 'application/json; charset=utf-8'],
  ['.md', 'text/markdown; charset=utf-8'],
])

const LOCAL_ORIGIN_HOSTS = new Set(['localhost', '127.0.0.1', '::1'])

function nonEmptyString(value) {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : ''
}

/**
 * 解析独立模式配置。
 *
 * 路径优先级：显式 configPath → SELFSTUDY_CONFIG → DSH_STUDY_CONFIG →
 * ~/.dsh/dsh-study/config.json。读取失败或缺少 dataDir 时返回可诊断的空配置，
 * 而不是抛错；需要数据库的请求会据此返回 503。
 *
 * @param {string} [configPath]
 * @returns {Promise<{ dataDir: string, mineruPath: string, mineruHome: string,
 *   llm?: any, configPath: string, error?: string }>}
 */
export async function resolveStandaloneConfig(configPath) {
  const chosen = nonEmptyString(configPath)
    || nonEmptyString(process.env.SELFSTUDY_CONFIG)
    || nonEmptyString(process.env.DSH_STUDY_CONFIG)
    || join(homedir(), '.dsh', 'dsh-study', 'config.json')
  const envMineruHome = String(process.env.MINERU_HOME ?? '').trim()

  try {
    const raw = await readFile(chosen, 'utf8')
    const parsed = JSON.parse(raw.replace(/^\uFEFF/, ''))
    const dataDir = nonEmptyString(parsed?.dataDir)
    const mineruPath = nonEmptyString(parsed?.mineruPath)
    const mineruHome = nonEmptyString(parsed?.mineruHome) || envMineruHome
    const llm = parsed?.llm && typeof parsed.llm === 'object' ? parsed.llm : undefined
    const result = {
      dataDir: dataDir === '' ? '' : resolve(dataDir),
      mineruPath,
      mineruHome,
      llm,
      configPath: chosen,
    }
    if (dataDir === '') result.error = 'config.json 缺少 dataDir 字段'
    return result
  } catch (error) {
    return {
      dataDir: '',
      mineruPath: '',
      mineruHome: envMineruHome,
      llm: undefined,
      configPath: chosen,
      error: `无法读取 ${chosen}：${error?.message ?? String(error)}`,
    }
  }
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload)
  res.statusCode = status
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.setHeader('cache-control', 'no-store')
  res.setHeader('content-length', Buffer.byteLength(body))
  res.end(body)
}

function sendText(res, status, text) {
  res.statusCode = status
  res.setHeader('content-type', 'text/plain; charset=utf-8')
  res.setHeader('cache-control', 'no-store')
  res.end(text)
}

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function closeDb(db) {
  try {
    db?.close?.()
  } catch {
    /* 关库幂等；业务结果不应被二次关闭覆盖 */
  }
}

function missingDataError(config) {
  const error = new Error(config?.error ?? 'DATA_DIR 未配置')
  error.statusCode = 503
  return error
}

async function withStudyDb(config, fn) {
  if (!config?.dataDir) throw missingDataError(config)
  const { db } = openStudyDb(config.dataDir)
  try {
    return await fn(db)
  } finally {
    closeDb(db)
  }
}

async function withVault(config, fn) {
  if (!config?.dataDir) throw missingDataError(config)
  const { db } = openStudyDb(config.dataDir)
  try {
    return await fn(db, {
      dataDir: config.dataDir,
      mineruPath: config.mineruPath ?? '',
      mineruHome: config.mineruHome ?? '',
      vaultRoot: join(config.dataDir, 'vault'),
    })
  } finally {
    closeDb(db)
  }
}

async function withBothDbs(config, fn) {
  if (!config?.dataDir) throw missingDataError(config)
  const { db: studyDb } = openStudyDb(config.dataDir)
  let searchDb
  try {
    ;({ db: searchDb } = openSearchDb(config.dataDir))
    return await fn({ studyDb, searchDb, dataDir: config.dataDir })
  } finally {
    closeDb(searchDb)
    closeDb(studyDb)
  }
}

async function openVaultForJobs(loadConfig) {
  const config = await loadConfig()
  if (!config?.dataDir) throw missingDataError(config)
  const { db } = openStudyDb(config.dataDir)
  let closed = false
  return {
    db,
    vaultRoot: join(config.dataDir, 'vault'),
    mineruPath: config.mineruPath ?? '',
    mineruHome: config.mineruHome ?? '',
    close() {
      if (closed) return
      closed = true
      closeDb(db)
    },
  }
}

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
  res.setHeader('x-accel-buffering', 'no')
  res.flushHeaders?.()

  const write = (payload) => {
    if (res.writableEnded) return
    try {
      res.write(`data: ${JSON.stringify(payload)}\n\n`)
    } catch {
      /* 对端已断开；close 监听会中止上游 */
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

function diagnosticHtml(message, configPath, dataDir) {
  return `<!doctype html><html lang="zh"><head><meta charset="utf-8"><title>自学</title>
<style>body{margin:0;padding:32px;font:14px/1.7 system-ui,-apple-system,"Segoe UI",sans-serif;color:#e6e8eb;background:#16181d}
code{background:#22252c;padding:2px 6px;border-radius:4px}h1{font-size:18px;margin:0 0 16px}p{margin:0 0 8px}</style>
</head><body><h1>自学 · 未就绪</h1>
<p>${escapeHtml(message)}</p>
<p>指针文件：<code>${escapeHtml(configPath)}</code></p>
<p>数据目录：<code>${escapeHtml(dataDir || '(未解析)')}</code></p>
</body></html>`
}

function injectPwaMarkup(html) {
  const head = '<link rel="manifest" href="./manifest.webmanifest">'
    + '\n<link rel="icon" type="image/svg+xml" href="./icon.svg">'
    + '\n<meta name="theme-color" content="#1f2937">'
  const body = `<script>
if ('serviceWorker' in navigator) {
  window.addEventListener('load', function () {
    navigator.serviceWorker.register('./sw.js', { scope: './' }).catch(function (error) {
      console.error('[dsh-selfstudy] service worker registration failed', error)
    })
  })
}
</script>`
  let output = html
  if (/<\/head>/i.test(output)) output = output.replace(/<\/head>/i, `${head}\n</head>`)
  else output = `${head}\n${output}`
  if (/<\/body>/i.test(output)) output = output.replace(/<\/body>/i, `${body}\n</body>`)
  else output = `${output}\n${body}`
  return output
}

async function sendFile(res, root, relPath, options = {}) {
  let cleaned
  try {
    cleaned = normalize(decodeURIComponent(relPath)).replace(/^([/\\])+/, '')
  } catch {
    sendText(res, 400, 'bad request')
    return
  }
  const base = resolve(root)
  const target = resolve(base, cleaned)
  if (target !== base && !target.startsWith(base + sep)) {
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
  res.setHeader('cache-control', options.cacheControl ?? 'no-cache')
  res.setHeader('content-length', info.size)
  for (const [name, value] of Object.entries(options.headers ?? {})) res.setHeader(name, value)
  const stream = createReadStream(target)
  stream.on('error', () => {
    if (!res.headersSent) sendText(res, 500, 'read failed')
    else res.destroy()
  })
  stream.pipe(res)
}

async function findPwaFile(name) {
  for (const root of PWA_ROOTS) {
    try {
      const info = await stat(join(root, name))
      if (info.isFile()) return root
    } catch {
      /* 尝试下一个根目录 */
    }
  }
  return ''
}

async function serveApi(req, res, route, url, config, aiScope, runtime) {
  const method = String(req.method ?? 'GET').toUpperCase()
  const isRead = method === 'GET' || method === 'HEAD'
  const isPost = method === 'POST'
  const { mount, loadConfig } = runtime

  try {
    const core = await dispatchCoreRoute({
      route,
      method,
      isRead,
      query: url.searchParams,
      readBody: (limit) => readJsonBody(req, limit),
      withStudyDb: (fn) => withStudyDb(config, fn),
      withBothDbs: (fn) => withBothDbs(config, fn),
      withVault: (fn) => withVault(config, fn),
      aiScope,
    })
    if (core !== null) {
      if (core.kind === 'binary') {
        res.statusCode = core.status
        res.setHeader('content-type', core.contentType)
        res.setHeader('cache-control', 'no-store')
        res.setHeader('content-disposition', `attachment; filename="${core.filename}"`)
        res.setHeader('content-length', Buffer.byteLength(core.body))
        res.end(core.body)
      } else {
        sendJson(res, core.status, core.payload)
      }
      return
    }

    if (route === 'search' && isRead) {
      const q = url.searchParams.get('q') ?? url.searchParams.get('query') ?? ''
      if (q.trim() === '') {
        sendJson(res, 400, { ok: false, error: '缺少检索词 q' })
        return
      }
      const subject = url.searchParams.get('subject') ?? ''
      const limit = Number(url.searchParams.get('limit') ?? 20)
      const { runSearch } = await import('./agent.js')
      const payload = await withVault(config, (db, ctx) => runSearch(db, ctx.dataDir, { query: q, subject, limit }))
      sendJson(res, 200, payload)
      return
    }

    if (route === 'mistakes' && isRead) {
      const subjectId = url.searchParams.get('subject') ?? ''
      if (!subjectId) {
        sendJson(res, 400, { ok: false, error: '缺少 subject 参数：错题本按科记录' })
        return
      }
      const payload = await withStudyDb(config, (db) => listMistakes(db, {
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

    if (route === 'mistake/new' && isPost) {
      const body = await readJsonBody(req)
      const result = await withStudyDb(config, (db) => createMistake(db, body))
      sendJson(res, 200, { ok: true, ...result })
      return
    }

    if (route === 'mistake/update' && isPost) {
      const body = await readJsonBody(req)
      const result = await withStudyDb(config, (db) => updateMistake(db, body))
      sendJson(res, 200, { ok: true, ...result })
      return
    }

    if (route === 'mistake/delete' && isPost) {
      const body = await readJsonBody(req)
      const result = await withStudyDb(config, (db) => deleteMistake(db, body))
      sendJson(res, 200, { ok: true, ...result })
      return
    }

    if (route === 'mistake/note' && isPost) {
      const body = await readJsonBody(req)
      const result = await withStudyDb(config, (db) => setMistakeNote(db, body))
      sendJson(res, 200, { ok: true, ...result })
      return
    }

    if (route === 'mistake/explain' && isPost) {
      const body = await readJsonBody(req)
      const payload = await withStudyDb(config, (db) => explainMistake(db, aiScope, body))
      sendJson(res, 200, payload)
      return
    }

    if (route === 'mistake/to-card' && isPost) {
      const body = await readJsonBody(req)
      const result = await withStudyDb(config, (db) => mistakeToCard(db, body))
      sendJson(res, 200, { ok: true, ...result })
      return
    }

    if (route === 'image' && isPost) {
      const body = await readJsonBody(req, IMAGE_MAX_BYTES * 2)
      if (!config.dataDir) {
        sendJson(res, 503, { ok: false, error: config.error ?? 'DATA_DIR 未配置' })
        return
      }
      const { db } = openStudyDb(config.dataDir)
      let saved
      try {
        saved = saveUserImage(config.dataDir, {
          subjectId: String(body.subjectId ?? ''),
          data: String(body.data ?? ''),
          mime: String(body.mime ?? ''),
          db,
        })
      } finally {
        closeDb(db)
      }
      sendJson(res, 200, {
        ok: true,
        ...saved,
        url: `${mount}/${IMAGE_URL_PREFIX}/${saved.relPath.slice(IMAGE_DIR.length + 1)}`,
      })
      return
    }

    if (route === 'backups' && isRead) {
      if (!config.dataDir) {
        sendJson(res, 503, { ok: false, error: config.error ?? 'DATA_DIR 未配置' })
        return
      }
      const items = listBackups(config.dataDir).map((b) => ({
        stamp: b.stamp,
        name: b.file.split(/[\\/]/).pop(),
        bytes: b.size,
      }))
      sendJson(res, 200, {
        ok: true,
        keep: BACKUP_KEEP,
        dir: join(config.dataDir, BACKUP_DIR),
        backups: items,
      })
      return
    }

    if (route === 'backup/now' && isPost) {
      if (!config.dataDir) {
        sendJson(res, 503, { ok: false, error: config.error ?? 'DATA_DIR 未配置' })
        return
      }
      const result = await withStudyDb(config, (db) => ensureDailyBackup(db, config.dataDir))
      sendJson(res, 200, { ok: true, ...result })
      return
    }

    if (route === 'exam/defaults' && isRead) {
      sendJson(res, 200, { ok: true, totals: DEFAULT_TOTAL, typeOrder: TYPE_ORDER })
      return
    }

    if (route === 'exam/blueprint' && (isRead || isPost)) {
      const body = isPost ? await readJsonBody(req) : {}
      const q = (k) => String(body[k] ?? url.searchParams.get(k) ?? '')
      const subjectId = q('subject')
      if (!subjectId) {
        sendJson(res, 400, { ok: false, error: '缺少 subject 参数：出卷按科出' })
        return
      }
      const sampleResourceId = q('sample')
      const payload = await withVault(config, async (db, ctx) => {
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
      const payload = await withStudyDb(config, (db) => listExams(db, {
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
      const payload = await withStudyDb(config, (db) => getExam(db, examId))
      sendJson(res, payload.ok === false ? 404 : 200, payload)
      return
    }

    if (route === 'exam/print' && isRead) {
      const examId = url.searchParams.get('id') ?? ''
      if (!examId) {
        sendJson(res, 400, { ok: false, error: '缺少 id 参数' })
        return
      }
      const payload = await withStudyDb(config, (db) => examForPrint(db, examId))
      sendJson(res, payload.ok === false ? 404 : 200, payload)
      return
    }

    if (route === 'exam/new' && isPost) {
      const body = await readJsonBody(req)
      const sampleResourceId = String(body.sampleResourceId ?? '')
      const payload = await withVault(config, async (db, ctx) => {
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

    if (route === 'exam/delete' && isPost) {
      const body = await readJsonBody(req)
      const result = await withStudyDb(config, (db) => deleteExam(db, body.id))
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
      const got = await withStudyDb(config, (db) => getExam(db, examId))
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

    if (route === 'exam/mistake' && isPost) {
      const body = await readJsonBody(req)
      const result = await withStudyDb(config, (db) => addExamMistake(db, body))
      sendJson(res, 200, result)
      return
    }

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
      const resources = await withStudyDb(config, (db) => listResources(db, {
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
      const units = await withStudyDb(config, (db) => listResourceUnits(db, resourceId))
      sendJson(res, 200, { ok: true, units })
      return
    }

    if (route === 'import/plan' && isPost) {
      const body = await readJsonBody(req)
      const result = await withStudyDb(config, (db) => planImport(db, {
        ...body,
        mineruPath: config.mineruPath ?? '',
      }))
      sendJson(res, result.ok === false ? 400 : 200, result)
      return
    }

    if (route === 'import/commit' && isPost) {
      const body = await readJsonBody(req)

      if (body?.wait === true) {
        const result = await withVault(config, (db, ctx) => commitImport(db, {
          ...body,
          vaultRoot: ctx.vaultRoot,
          mineruPath: body.mineruPath || ctx.mineruPath,
          mineruHome: body.mineruHome || ctx.mineruHome,
        }))
        sendJson(res, 200, result)
        return
      }

      const started = await startImportJob(body, {
        openVault: () => openVaultForJobs(loadConfig),
      })
      sendJson(res, 202, {
        ok: true, jobId: started.jobId, status: started.status, reused: started.reused,
      })
      return
    }

    if (route === 'import/status' && isRead) {
      const id = url.searchParams.get('id') ?? ''
      if (id === '') {
        sendJson(res, 400, { ok: false, error: '缺少 id 参数' })
        return
      }
      const job = getImportJob(id)
      if (!job) {
        sendJson(res, 404, { ok: false, error: `任务不存在：${id}` })
        return
      }
      sendJson(res, 200, { ok: true, job })
      return
    }

    if (route === 'vault/repair' && isPost) {
      const body = await readJsonBody(req)
      const result = await withVault(config, (db, ctx) => repairVaultPointers(db, {
        vaultRoot: ctx.vaultRoot,
        dryRun: body.dryRun !== false,
      }))
      sendJson(res, 200, { ok: true, ...result })
      return
    }

    if (route === 'ai/stream' && isPost) {
      const body = await readJsonBody(req, 256 * 1024)
      await relayStream(req, res, aiScope, {
        prompt: String(body.prompt ?? ''),
        system: typeof body.system === 'string' && body.system !== '' ? body.system : undefined,
        maxTokens: Number(body.maxTokens) > 0 ? Number(body.maxTokens) : undefined,
      })
      return
    }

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
      const tree = await withStudyDb(config, (db) => buildStudyTree(db, {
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
      const payload = await withStudyDb(config, (db) => listCourse(db, {
        subjectId,
        phase: url.searchParams.get('phase') ?? '',
      }))
      sendJson(res, 200, payload)
      return
    }

    if (route === 'study/course/ensure' && isPost) {
      const body = await readJsonBody(req)
      const result = await withStudyDb(config, (db) => ensureCourse(db, {
        subjectId: String(body.subjectId ?? ''),
        phase: String(body.phase ?? ''),
      }))
      sendJson(res, 200, result)
      return
    }

    if (route === 'study/lesson' && isRead) {
      const lessonId = url.searchParams.get('id') ?? ''
      const got = await withStudyDb(config, (db) => getLesson(db, lessonId))
      sendJson(res, got.ok === false ? 404 : 200, got)
      return
    }

    if (route === 'study/teach' && isPost) {
      const body = await readJsonBody(req)
      const result = await withVault(config, (db, ctx) => teachLesson(db, aiScope, {
        lessonId: String(body.lessonId ?? ''),
        vaultRoot: ctx.vaultRoot,
        force: body.force === true,
      }))
      sendJson(res, 200, result)
      return
    }

    if (route === 'study/explain' && isPost) {
      const body = await readJsonBody(req, 128 * 1024)
      const result = await withStudyDb(config, (db) => explainFurther(db, aiScope, {
        lessonId: String(body.lessonId ?? ''),
        question: String(body.question ?? ''),
      }))
      sendJson(res, 200, result)
      return
    }

    if (route === 'study/cards' && isPost) {
      const body = await readJsonBody(req)
      const result = await withVault(config, (db, ctx) => extractLessonCards(db, aiScope, {
        lessonId: String(body.lessonId ?? ''),
        vaultRoot: ctx.vaultRoot,
        source: body.source === 'origin' || body.source === 'lesson' ? body.source : 'auto',
        dryRun: body.dryRun === true,
      }))
      sendJson(res, 200, result)
      return
    }

    if (route === 'study/card' && isPost) {
      const body = await readJsonBody(req)
      const result = await withStudyDb(config, (db) => addManualCard(db, body))
      sendJson(res, 200, result)
      return
    }

    if (route === 'study/feynman' && isPost) {
      const body = await readJsonBody(req, 128 * 1024)
      const result = await withStudyDb(config, (db) => gradeFeynman(db, aiScope, {
        lessonId: String(body.lessonId ?? ''),
        note: String(body.note ?? ''),
        selfLevel: Number(body.selfLevel ?? 0),
      }))
      sendJson(res, 200, result)
      return
    }

    if (route === 'study/lesson/complete' && isPost) {
      const body = await readJsonBody(req)
      const result = await withStudyDb(config, (db) => completeLesson(db, String(body.lessonId ?? '')))
      sendJson(res, result.ok === false ? 404 : 200, result)
      return
    }

    sendJson(res, 404, { ok: false, error: `未知接口：${method} api/${route}` })
  } catch (error) {
    const status = Number(error?.statusCode) || 400
    if (!res.headersSent) sendJson(res, status, { ok: false, error: String(error?.message ?? error) })
    else res.destroy()
  }
}

function normalizeMount(value) {
  const raw = nonEmptyString(value) || MOUNT
  const withoutTrailing = raw.replace(/\/+$/, '')
  if (withoutTrailing === '') return MOUNT
  return withoutTrailing.startsWith('/') ? withoutTrailing : `/${withoutTrailing}`
}

function originHostname(value) {
  if (typeof value !== 'string' || value.trim() === '') return ''
  try {
    const host = new URL(value).hostname.toLowerCase()
    return host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host
  } catch {
    return ''
  }
}

/**
 * 创建独立模式的 Node HTTP 处理器。
 *
 * @param {{
 *   configPath?: string,
 *   mount?: string,
 *   resolveConfig?: () => Promise<any>|any,
 *   getAiScope?: (config: any) => any,
 *   injectPwa?: boolean,
 *   enforceLocalOrigin?: boolean,
 * }} [options]
 * @returns {(req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse) => Promise<void>}
 */
export function createStandaloneHandler(options = {}) {
  const {
    configPath,
    mount: rawMount = MOUNT,
    resolveConfig,
    getAiScope,
    injectPwa = false,
    enforceLocalOrigin = true,
  } = options ?? {}
  const mount = normalizeMount(rawMount)

  const loadConfig = async () => {
    const config = resolveConfig === undefined
      ? await resolveStandaloneConfig(configPath)
      : await resolveConfig()
    if (!config || typeof config !== 'object') throw new Error('配置解析结果无效')
    return config
  }

  return async function standaloneHandler(req, res) {
    try {
      const method = String(req.method ?? 'GET').toUpperCase()
      if (enforceLocalOrigin && method === 'POST') {
        const origin = Array.isArray(req.headers?.origin) ? req.headers.origin[0] : req.headers?.origin
        if (origin !== undefined) {
          const hostname = originHostname(origin)
          if (!LOCAL_ORIGIN_HOSTS.has(hostname)) {
            sendJson(res, 403, { ok: false, error: 'Forbidden origin' })
            return
          }
        }
      }

      if (typeof req.url !== 'string' || req.url.trim() === '') {
        sendJson(res, 400, { ok: false, error: '请求 URL 无效' })
        return
      }
      const url = new URL(String(req.url ?? ''), 'http://localhost')
      const pathname = url.pathname

      if (method !== 'GET' && method !== 'HEAD' && method !== 'POST') {
        res.statusCode = 405
        res.setHeader('allow', 'GET, HEAD, POST')
        res.end()
        return
      }

      if (pathname === '/') {
        res.statusCode = 308
        res.setHeader('location', `${mount}/`)
        res.end()
        return
      }
      if (pathname !== mount && !pathname.startsWith(`${mount}/`)) {
        sendText(res, 404, 'not found')
        return
      }
      if (pathname === mount) {
        res.statusCode = 308
        res.setHeader('location', `${mount}/`)
        res.end()
        return
      }

      const rest = pathname.slice(mount.length).replace(/^\/+/, '')
      const config = await loadConfig()

      if (rest === 'api/ping') {
        if (method === 'POST') {
          res.statusCode = 405
          res.setHeader('allow', 'GET, HEAD')
          res.end()
          return
        }
        sendJson(res, 200, {
          ok: true,
          plugin: 'dsh-selfstudy',
          version: '0.1.0',
          greeting: 'hello selfstudy',
          dataDir: config.dataDir,
          mineruPath: config.mineruPath,
          mineruHome: config.mineruHome,
          configPath: config.configPath,
          dataDirError: config.error ?? null,
          node: process.version,
          now: Date.now(),
        })
        return
      }

      if (rest === 'api/status') {
        const ready = config.dataDir !== '' && existsSync(config.dataDir)
        sendJson(res, 200, { ok: ready, dataDir: config.dataDir, error: config.error ?? null })
        return
      }

      if (rest.startsWith('api/')) {
        let aiScope = null
        if (typeof getAiScope === 'function') aiScope = await getAiScope(config)
        await serveApi(req, res, rest.slice('api/'.length), url, config, aiScope, {
          mount,
          loadConfig,
        })
        return
      }

      {
        const printMatch = rest.match(/^exam\/(.+)\/print$/)
        if (printMatch) {
          const examId = decodeURIComponent(printMatch[1])
          const got = await withStudyDb(config, (db) => examForPrint(db, examId))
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
<p><a href="${escapeHtml(mount)}/">回到书桌</a></p>`)
            return
          }
          const payload = JSON.stringify(got).replace(/</g, '\\u003c')
          const html = template
            .split('__EXAM_DATA__').join(payload)
            .split('__EXAM_TITLE__').join(escapeHtml(got.exam.title))
            .split('__EXAM_HINT__').join(`共 ${got.questions.length} 题`)
            .split('__ASSET_PREFIX__').join(`${mount}/assets`)
            .split('__API_PREFIX__').join(`${mount}/api`)
          res.statusCode = 200
          res.setHeader('content-type', 'text/html; charset=utf-8')
          res.setHeader('cache-control', 'no-store')
          res.end(html)
          return
        }
      }

      if (rest === '' || rest === 'index.html') {
        if (config.dataDir !== '') {
          await mkdir(config.dataDir, { recursive: true }).catch(() => {})
        }
        try {
          const indexPath = join(WEB_ROOT, 'index.html')
          await stat(indexPath)
          if (injectPwa) {
            const html = injectPwaMarkup(await readFile(indexPath, 'utf8'))
            res.statusCode = 200
            res.setHeader('content-type', 'text/html; charset=utf-8')
            res.setHeader('cache-control', 'no-cache')
            res.setHeader('content-length', Buffer.byteLength(html))
            res.end(html)
          } else {
            await sendFile(res, WEB_ROOT, 'index.html')
          }
        } catch {
          const html = diagnosticHtml(
            config.error ?? 'web/index.html 缺失',
            config.configPath,
            config.dataDir,
          )
          res.statusCode = 200
          res.setHeader('content-type', 'text/html; charset=utf-8')
          res.setHeader('cache-control', 'no-store')
          res.setHeader('content-length', Buffer.byteLength(html))
          res.end(html)
        }
        return
      }

      if (injectPwa && rest === 'icon.svg') {
        await sendFile(res, PKG_ROOT, 'icon.svg', {
          headers: { 'content-type': 'image/svg+xml' },
        })
        return
      }

      if (rest === 'manifest.webmanifest' || rest === 'sw.js') {
        const root = await findPwaFile(rest)
        if (root === '') {
          sendText(res, 404, 'not found')
          return
        }
        await sendFile(res, root, rest, rest === 'sw.js'
          ? { cacheControl: 'no-cache', headers: { 'service-worker-allowed': `${mount}/` } }
          : { cacheControl: 'no-cache' })
        return
      }

      if (rest === 'assets' || rest.startsWith('assets/')) {
        await sendFile(res, ASSETS_ROOT, rest.slice('assets'.length).replace(/^\/+/, ''))
        return
      }

      if (rest === 'vault' || rest.startsWith('vault/')) {
        if (!config.dataDir) {
          sendText(res, 503, 'DATA_DIR 未配置')
          return
        }
        const hit = resolveVaultRequest(rest)
        if (hit.kind === 'empty') {
          res.statusCode = 404
          res.end()
          return
        }
        if (hit.kind === 'bad-asset') {
          sendText(res, 404, 'asset not found')
          return
        }
        await sendFile(res, join(config.dataDir, 'vault'), hit.rel)
        return
      }

      if (rest === IMAGE_URL_PREFIX || rest.startsWith(`${IMAGE_URL_PREFIX}/`)) {
        if (!config.dataDir) {
          sendText(res, 503, 'DATA_DIR 未配置')
          return
        }
        const rel = decodeURIComponent(rest.slice(IMAGE_URL_PREFIX.length).replace(/^\/+/, ''))
        const target = resolveUserImage(config.dataDir, `${IMAGE_DIR}/${rel}`)
        if (target === '') {
          sendText(res, 404, 'not found')
          return
        }
        await sendFile(res, join(config.dataDir, IMAGE_DIR), rel)
        return
      }

      await sendFile(res, WEB_ROOT, rest)
    } catch (error) {
      if (!res.headersSent) {
        sendJson(res, Number(error?.statusCode) || 400, {
          ok: false,
          error: String(error?.message ?? error),
        })
      } else {
        res.destroy()
      }
    }
  }
}
