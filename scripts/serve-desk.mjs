#!/usr/bin/env node
/**
 * 1.3 前端验收夹具服务。
 *
 * DSH host 的 `/selfstudy` 路由在 `connection` 信任栅栏后面，未带宿主会话
 * cookie 的请求一律 401。浏览器验收因此需要绕开那道栅栏——但不是绕开插件
 * 逻辑：这里复用的是同一份 `lib/study.js`、同一份 `web/index.html`、同一套
 * `assets/`，只把宿主认证换成「本地回环 + 无认证」。
 *
 * 数据库用**副本**：验收会真的审核、评分、撤销，不能碰 `data/study.db`。
 *
 * 用法：node scripts/serve-desk.mjs [--port 4180] [--db <study.db>]
 */
import { createServer } from 'node:http'
import { createReadStream, existsSync, mkdtempSync, rmSync, statSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { extname, join, normalize, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { dirname } from 'node:path'
import { tmpdir } from 'node:os'
import { DatabaseSync } from 'node:sqlite'

import { openStudyDb, openSearchDb } from '../lib/db.js'
import { dispatchCoreRoute, readJsonBody, resolveVaultRequest } from '../lib/routes.js'
import {
  listSubjects, subjectDashboard, listCards, auditQueue, reviewQueue,
  reviewQueueDetailed, applyAudit, auditGroups, applyAuditByGroup, gradeCard, undoReview, reviewStreak,
  setStudyPhase, setSubjectStatus, createCard, updateCard, deleteCard,
} from '../lib/study.js'
import {
  CONFLICT_ACTIONS, DOC_ROLES, listResources, listResourceUnits,
  planImport, repairVaultPointers, commitImport,
} from '../lib/importer.js'
import { startImportJob, getImportJob } from '../lib/import-jobs.js'
import {
  aiStatus, listTopicWeights, upsertTopicWeights, deleteTopicWeights,
  extractTopicWeights, draftWeightsFromOutline,
} from '../lib/ai.js'
import {
  buildStudyTree, ensureCourse, listCourse, getLesson, teachLesson,
  explainFurther, extractLessonCards, addManualCard, gradeFeynman,
  completeLesson, WEIGHT_PHASES, DEPTH_LABEL, CARD_BAND, FEYNMAN_LABEL,
} from '../lib/course.js'
import {
  saveUserImage, resolveUserImage, IMAGE_DIR, IMAGE_URL_PREFIX, IMAGE_MAX_BYTES,
} from '../lib/images.js'
import { ensureDailyBackup, listBackups, BACKUP_DIR, BACKUP_KEEP } from '../lib/backup.js'
import {
  ERR_TYPES, CHAP_ALERT_THRESHOLD, createMistake, updateMistake, deleteMistake,
  listMistakes, explainMistake, setMistakeNote, mistakeToCard,
} from '../lib/mistakes.js'
import {
  buildBlueprint, createExam, listExams, getExam, deleteExam, addExamMistake,
  examForPrint, toLatex, toMarkdown, DEFAULT_TOTAL, TYPE_ORDER, readSampleHtml,
} from '../lib/exam.js'
import { buildStats, reviewTrend, TREND_DAYS } from '../lib/stats.js'
import { buildIndex, indexStatus, searchDocs } from '../lib/search.js'
import { EXPORT_FORMATS, exportCards } from '../lib/export.js'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const args = process.argv.slice(2)
const argOf = (name, fallback) => {
  const i = args.indexOf(name)
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback
}
const PORT = Number(argOf('--port', '4180'))
const SOURCE = resolve(argOf('--db', 'D:/dsh/selfstudy/data/study.db'))
/** MinerU 可执行文件；预检要报「MinerU 是否可用」，因此从这里透传。 */
const MINERU = argOf('--mineru', 'D:/dsh/selfstudy/mineru/.venv/Scripts/mineru-kit.exe')
/**
 * MinerU 的模型/缓存目录（`MINERU_HOME`）。
 *
 * 不传也能跑，但本机模型放在非默认位置时，`mineru-kit` 会以为没有模型、当场
 * 重下几个 GB——一次导入的耗时从分钟级变成小时级，看起来像「卡死」。
 */
const MINERU_HOME = argOf('--mineru-home', process.env.MINERU_HOME ?? '')

const MIME = new Map(Object.entries({
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.svg': 'image/svg+xml',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.md': 'text/markdown; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
}))

if (!existsSync(SOURCE)) {
  console.error(`源库不存在：${SOURCE}`)
  process.exit(1)
}

const dir = mkdtempSync(join(tmpdir(), 'dsh-desk-serve-'))
const dbPath = join(dir, 'study.db')
{
  const src = new DatabaseSync(SOURCE)
  src.exec(`VACUUM INTO '${dbPath.replace(/\\/g, '/')}'`)
  src.close()
}
const { db } = openStudyDb(dir)
/**
 * 夹具的数据目录：贴图与备份都落在这里，**不碰**真实 `data/`。
 * 打开库时 `openStudyDb` 已经做了今日备份，所以备份面板天然有一份可看。
 */
const DATA_DIR = dir
/** 金库根：与生产一致，`<dataDir>/vault`。夹具服务不复制它（201 MB 且只读）。 */
const VAULT_ROOT = join(dirname(SOURCE), 'vault')

/**
 * 给导入任务用的开库器（T5），语义与宿主 `lib/index.js` 的同名函数一致。
 *
 * 夹具服务的 `db` 是常驻副本连接，任务不能借它：任务分三段跑（校验 → 无连接
 * 解析 → 落盘），中间那段必须把 SQLite 单写者锁放开。所以这里每次现开一个
 * 指向同一份副本库的新连接，用完即关。
 *
 * 落盘目录仍是 {@link VAULT_ROOT}（真实金库，只读语义由文件系统决定），登记
 * 则写进临时副本库——夹具跑完删目录，真实 `study.db` 一个字节没动。
 *
 * @returns {Promise<{ db: any, close: () => void, vaultRoot: string, mineruPath: string, mineruHome: string }>}
 */
async function openVaultForJobs() {
  const { db: conn } = openStudyDb(DATA_DIR)
  let closed = false
  return {
    db: conn,
    vaultRoot: VAULT_ROOT,
    mineruPath: MINERU,
    mineruHome: MINERU_HOME,
    close() {
      if (closed) return
      closed = true
      try {
        conn.close()
      } catch {
        /* 关两次不值得报错 */
      }
    },
  }
}

const sendJson = (res, status, payload) => {
  const body = JSON.stringify(payload)
  res.statusCode = status
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.setHeader('cache-control', 'no-store')
  res.end(body)
}

const sendFile = async (res, root, rel) => {
  const cleaned = normalize(decodeURIComponent(rel)).replace(/^[/\\]+/, '')
  const target = resolve(root, cleaned)
  if (target !== resolve(root) && !target.startsWith(resolve(root) + sep)) {
    res.statusCode = 403
    res.end('forbidden')
    return
  }
  try {
    if (!statSync(target).isFile()) throw new Error('not a file')
  } catch {
    res.statusCode = 404
    res.end('not found')
    return
  }
  res.statusCode = 200
  res.setHeader('content-type', MIME.get(extname(target).toLowerCase()) ?? 'application/octet-stream')
  res.setHeader('cache-control', 'no-cache')
  createReadStream(target).pipe(res)
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost')
  const path = url.pathname

  try {
    if (path === '/') {
      res.statusCode = 302
      res.setHeader('location', '/selfstudy/')
      res.end()
      return
    }
    if (path === '/selfstudy') {
      res.statusCode = 308
      res.setHeader('location', '/selfstudy/')
      res.end()
      return
    }
    if (!path.startsWith('/selfstudy')) {
      res.statusCode = 404
      res.end('not found')
      return
    }
    const rest = path.slice('/selfstudy'.length).replace(/^\/+/, '')

    if (rest.startsWith('api/')) {
      const route = rest.slice(4)
      const isRead = req.method === 'GET' || req.method === 'HEAD'
      const q = url.searchParams

      // T-06：共享核心路由表（Host 与 serve-desk.mjs 单一真源）。
      const core = await dispatchCoreRoute({
        route,
        method: req.method,
        isRead,
        query: q,
        // 上限由 routes.js 按路由分级传入（默认 64 KiB），与宿主 lib/index.js 同口径。
        readBody: (limit) => readJsonBody(req, limit),
        withStudyDb: async (fn) => fn(db),
        // `dataDir` 给的是**源**数据目录：金库（`<dataDir>/vault`）没复制到临时目录，
        // 传 DATA_DIR（临时库所在目录）会让所有 `readUnitBody` 找不到文件。
        withVault: async (fn) => fn(db, { dataDir: dirname(SOURCE), vaultRoot: VAULT_ROOT }),
        // 夹具服务不挂宿主 LLM：`aiStatus(null)` 就是要如实回答「没有模型」。
        aiScope: null,
        withBothDbs: async (fn) => {
          const { db: sdb } = openSearchDb(DATA_DIR)
          try {
            return await fn({ studyDb: db, searchDb: sdb, dataDir: dirname(SOURCE) })
          } finally {
            try { sdb.close() } catch { /* 关两次不值得报错 */ }
          }
        },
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

      // M4.2 全文检索：与生产 `lib/index.js` 同构。
      if (route === 'search' && isRead) {
        const query = q.get('q') ?? q.get('query') ?? ''
        if (query.trim() === '') return sendJson(res, 400, { ok: false, error: '缺少检索词 q' })
        const subject = q.get('subject') ?? ''
        const limit = Number(q.get('limit') ?? 20)
        const cardHits = db.prepare(`
          SELECT c.id, c.subject_id AS subjectId, c.front, c.back, c.kind, c.chap
            FROM cards c
           WHERE (c.front LIKE ? ESCAPE '\\' OR c.back LIKE ? ESCAPE '\\')
             AND (? = '' OR c.subject_id = ?)
           ORDER BY c.id LIMIT ?
        `).all(`%${query}%`, `%${query}%`, subject, subject, limit)
          .map((c) => ({
            kind: 'card', id: c.id, subjectId: c.subjectId,
            title: String(c.front ?? '').slice(0, 120),
            snippet: String(c.back ?? '').slice(0, 200), chap: c.chap ?? '',
          }))
        let unitHits = []
        let engine = 'like'
        let meta = {}
        const { db: sdb } = openSearchDb(DATA_DIR)
        try {
          const status = indexStatus(sdb)
          if (status.docs > 0 && !status.stale) {
            const found = searchDocs(sdb, { query, subjectId: subject, limit })
            unitHits = found.hits
            engine = 'bm25'
            meta = { terms: found.terms, relaxed: found.relaxed, ms: found.ms }
          }
        } finally {
          try { sdb.close() } catch { /* 关两次不值得报错 */ }
        }
        const payload = { engine, query, subjectId: subject, ...meta, hits: [...unitHits, ...cardHits].slice(0, limit) }
        if (engine === 'like') payload.notice = '全文索引尚未建立，已退化为子串匹配；点「重建索引」后走 BM25。'
        return sendJson(res, 200, payload)
      }
      if (route === 'mistakes' && req.method === 'GET') {
        const subjectId = url.searchParams.get('subject') ?? ''
        if (!subjectId) return sendJson(res, 400, { ok: false, error: '缺少 subject 参数：错题本按科记录' })
        return sendJson(res, 200, listMistakes(db, {
          subjectId,
          chap: url.searchParams.get('chap') ?? '',
          errType: url.searchParams.get('errType') ?? '',
          q: url.searchParams.get('q') ?? '',
          limit: Number(url.searchParams.get('limit') ?? 50),
          offset: Number(url.searchParams.get('offset') ?? 0),
        }))
      }
      if (route === 'mistake/types' && req.method === 'GET') {
        return sendJson(res, 200, { ok: true, types: ERR_TYPES, threshold: CHAP_ALERT_THRESHOLD })
      }
      if (route === 'mistake/new' && req.method === 'POST') {
        return sendJson(res, 200, { ok: true, ...createMistake(db, await readJsonBody(req)) })
      }
      if (route === 'mistake/update' && req.method === 'POST') {
        return sendJson(res, 200, { ok: true, ...updateMistake(db, await readJsonBody(req)) })
      }
      if (route === 'mistake/delete' && req.method === 'POST') {
        return sendJson(res, 200, { ok: true, ...deleteMistake(db, await readJsonBody(req)) })
      }
      if (route === 'mistake/note' && req.method === 'POST') {
        return sendJson(res, 200, { ok: true, ...setMistakeNote(db, await readJsonBody(req)) })
      }
      if (route === 'mistake/explain' && req.method === 'POST') {
        return sendJson(res, 200, await explainMistake(db, null, await readJsonBody(req)))
      }
      if (route === 'mistake/to-card' && req.method === 'POST') {
        return sendJson(res, 200, { ok: true, ...mistakeToCard(db, await readJsonBody(req)) })
      }
      if (route === 'image' && req.method === 'POST') {
        // base64 贴图：与宿主 lib/index.js 的 image 路由同口径（IMAGE_MAX_BYTES * 2）。
        const saved = saveUserImage(DATA_DIR, await readJsonBody(req, IMAGE_MAX_BYTES * 2))
        return sendJson(res, 200, {
          ok: true, ...saved,
          url: `/selfstudy/${IMAGE_URL_PREFIX}/${saved.relPath.slice(IMAGE_DIR.length + 1)}`,
        })
      }
      if (route === 'backups' && isRead) {
        const items = listBackups(DATA_DIR).map((b) => ({
          stamp: b.stamp, name: b.file.split(/[\\/]/).pop(), bytes: b.size,
        }))
        return sendJson(res, 200, { ok: true, keep: BACKUP_KEEP, dir: join(DATA_DIR, BACKUP_DIR), backups: items })
      }
      if (route === 'backup/now' && req.method === 'POST') {
        return sendJson(res, 200, { ok: true, ...ensureDailyBackup(db, DATA_DIR) })
      }
      if (route === 'resources' && isRead) {
        return sendJson(res, 200, {
          ok: true,
          resources: listResources(db, {
            subjectId: q.get('subject') ?? '',
            includeArchived: q.get('archived') === '1',
          }),
        })
      }
      if (route === 'resource-units' && isRead) {
        return sendJson(res, 200, { ok: true, units: listResourceUnits(db, q.get('resource') ?? '') })
      }
      if (route === 'import/roles' && isRead) {
        return sendJson(res, 200, { ok: true, docRoles: DOC_ROLES, conflictActions: CONFLICT_ACTIONS })
      }
      if (route === 'import/plan' && req.method === 'POST') {
        const result = await planImport(db, {
          ...(await readJsonBody(req)), mineruPath: MINERU,
        })
        return sendJson(res, result.ok === false ? 400 : 200, result)
      }

      // ── 导入提交与进度（T5）：与宿主 `lib/index.js` 逐字同构 ──────────────
      //
      // 之前这里只有 `import/plan`，用户在夹具界面点「导入」会在预检之后直接
      // 撞 404。夹具与生产必须共用同一套 HTTP 契约，否则「界面上点得通」这句
      // 话就没有意义。
      if (route === 'import/commit' && req.method === 'POST') {
        const body = await readJsonBody(req)

        // 同步兼容分支：与宿主一样，必须由调用方显式声明 `wait: true`。
        if (body?.wait === true) {
          const result = await commitImport(db, {
            ...body,
            vaultRoot: VAULT_ROOT,
            mineruPath: body.mineruPath || MINERU,
            mineruHome: body.mineruHome || MINERU_HOME,
          })
          return sendJson(res, 200, result)
        }

        const started = await startImportJob(body, { openVault: openVaultForJobs })
        return sendJson(res, 202, {
          ok: true, jobId: started.jobId, status: started.status, reused: started.reused,
        })
      }

      if (route === 'import/status' && isRead) {
        const id = q.get('id') ?? ''
        if (id === '') return sendJson(res, 400, { ok: false, error: '缺少 id 参数' })
        const job = getImportJob(id)
        if (!job) return sendJson(res, 404, { ok: false, error: `任务不存在：${id}` })
        return sendJson(res, 200, { ok: true, job })
      }
      if (route === 'vault/repair' && req.method === 'POST') {
        const body = await readJsonBody(req)
        const result = await repairVaultPointers(db, {
          vaultRoot: VAULT_ROOT,
          dryRun: body.dryRun !== false,
        })
        return sendJson(res, 200, { ok: true, ...result })
      }
      // ── M2.2 权重面已迁到 lib/routes.js（S2.2），夹具服务不再各写一份 ──

      // ── M2.3 资料与自学（夹具服务不挂宿主 LLM，一律走离线降级） ──
      if (route === 'study/meta' && isRead) {
        return sendJson(res, 200, {
          ok: true,
          weightPhases: WEIGHT_PHASES,
          depthLabel: DEPTH_LABEL,
          cardBand: CARD_BAND,
          feynmanLabel: FEYNMAN_LABEL,
        })
      }
      if (route === 'study/tree' && isRead) {
        const subjectId = q.get('subject') ?? ''
        if (!subjectId) return sendJson(res, 400, { ok: false, error: '缺少 subject 参数' })
        return sendJson(res, 200, await buildStudyTree(db, {
          subjectId,
          phase: q.get('phase') ?? '',
          includeArchived: q.get('archived') === '1',
        }))
      }
      if (route === 'study/course' && isRead) {
        const subjectId = q.get('subject') ?? ''
        if (!subjectId) return sendJson(res, 400, { ok: false, error: '缺少 subject 参数' })
        return sendJson(res, 200, listCourse(db, { subjectId, phase: q.get('phase') ?? '' }))
      }
      if (route === 'study/course/ensure' && req.method === 'POST') {
        const body = await readJsonBody(req)
        return sendJson(res, 200, ensureCourse(db, {
          subjectId: String(body.subjectId ?? ''),
          phase: String(body.phase ?? ''),
        }))
      }
      if (route === 'study/lesson' && isRead) {
        const got = getLesson(db, q.get('id') ?? '')
        return sendJson(res, got.ok === false ? 404 : 200, got)
      }
      if (route === 'study/teach' && req.method === 'POST') {
        const body = await readJsonBody(req)
        return sendJson(res, 200, await teachLesson(db, null, {
          lessonId: String(body.lessonId ?? ''),
          vaultRoot: VAULT_ROOT,
          force: body.force === true,
        }))
      }
      if (route === 'study/explain' && req.method === 'POST') {
        // 讲解请求带整章正文，与宿主同口径放宽到 128 KiB。
        const body = await readJsonBody(req, 128 * 1024)
        return sendJson(res, 200, await explainFurther(db, null, {
          lessonId: String(body.lessonId ?? ''),
          question: String(body.question ?? ''),
        }))
      }
      if (route === 'study/cards' && req.method === 'POST') {
        const body = await readJsonBody(req)
        return sendJson(res, 200, await extractLessonCards(db, null, {
          lessonId: String(body.lessonId ?? ''),
          vaultRoot: VAULT_ROOT,
          source: body.source === 'origin' || body.source === 'lesson' ? body.source : 'auto',
          dryRun: body.dryRun === true,
        }))
      }
      if (route === 'study/card' && req.method === 'POST') {
        return sendJson(res, 200, addManualCard(db, await readJsonBody(req)))
      }
      if (route === 'study/feynman' && req.method === 'POST') {
        // 费曼解说同样带整段自述，与宿主同口径 128 KiB。
        const body = await readJsonBody(req, 128 * 1024)
        return sendJson(res, 200, await gradeFeynman(db, null, {
          lessonId: String(body.lessonId ?? ''),
          note: String(body.note ?? ''),
          selfLevel: Number(body.selfLevel ?? 0),
        }))
      }
      if (route === 'study/lesson/complete' && req.method === 'POST') {
        const body = await readJsonBody(req)
        // completeLesson 的第二个参数是**字符串** lessonId，不是 options 对象。
        // 传对象会被 String() 化成 `[object Object]`，报「课节不存在：[object Object]」。
        return sendJson(res, 200, completeLesson(db, String(body.lessonId ?? '')))
      }

      // ── M3.3 考前出卷 ────────────────────────────────────────────
      if (route === 'exam/defaults' && isRead) {
        return sendJson(res, 200, { ok: true, totals: DEFAULT_TOTAL, typeOrder: TYPE_ORDER })
      }
      if (route === 'exam/blueprint' && (isRead || req.method === 'POST')) {
        const body = req.method === 'POST' ? await readJsonBody(req) : {}
        const subjectId = String(body.subject ?? q.get('subject') ?? '')
        if (!subjectId) return sendJson(res, 400, { ok: false, error: '缺少 subject 参数' })
        const sampleResourceId = String(body.sample ?? q.get('sample') ?? '')
        const sampleHtml = await readSampleHtml(VAULT_ROOT, sampleResourceId, db)
        return sendJson(res, 200, buildBlueprint(db, {
          subjectId,
          phase: String(body.phase ?? q.get('phase') ?? ''),
          total: Number(body.total ?? q.get('total') ?? 0),
          sampleResourceId,
          sampleHtml,
        }))
      }
      if (route === 'exams' && isRead) {
        const subjectId = q.get('subject') ?? ''
        if (!subjectId) return sendJson(res, 400, { ok: false, error: '缺少 subject 参数' })
        return sendJson(res, 200, listExams(db, { subjectId, limit: Number(q.get('limit') ?? 30) }))
      }
      if (route === 'exam' && isRead) {
        const got = getExam(db, q.get('id') ?? '')
        return sendJson(res, got.ok === false ? 404 : 200, got)
      }
      if (route === 'exam/print' && isRead) {
        const got = examForPrint(db, q.get('id') ?? '')
        return sendJson(res, got.ok === false ? 404 : 200, got)
      }
      if (route === 'exam/new' && req.method === 'POST') {
        const body = await readJsonBody(req)
        const sampleResourceId = String(body.sampleResourceId ?? '')
        const sampleHtml = await readSampleHtml(VAULT_ROOT, sampleResourceId, db)
        return sendJson(res, 200, createExam(db, {
          subjectId: String(body.subjectId ?? ''),
          phase: String(body.phase ?? ''),
          total: Number(body.total ?? 0),
          title: String(body.title ?? ''),
          sampleResourceId,
          sampleHtml,
        }))
      }
      if (route === 'exam/delete' && req.method === 'POST') {
        const body = await readJsonBody(req)
        return sendJson(res, 200, { ok: true, ...deleteExam(db, body.id) })
      }
      if (route === 'exam/export' && isRead) {
        const examId = q.get('id') ?? ''
        const format = (q.get('format') ?? 'tex').toLowerCase()
        const which = q.get('which') === 'answer' ? 'answer' : 'paper'
        const got = getExam(db, examId)
        if (got.ok === false) return sendJson(res, 404, got)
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
        return sendJson(res, 200, addExamMistake(db, await readJsonBody(req)))
      }
      return sendJson(res, 404, { ok: false, error: `未知接口 ${req.method} ${route}` })
    }

    // ── M3.3 独立打印窗口（与生产路由同构）──────────────────────────
    const printMatch = rest.match(/^exam\/(.+)\/print$/)
    if (printMatch) {
      const examId = decodeURIComponent(printMatch[1])
      const got = examForPrint(db, examId)
      const template = await readFile(join(ROOT, 'web', 'exam-print.html'), 'utf8')
      if (got.ok === false) {
        res.statusCode = 404
        res.setHeader('content-type', 'text/html; charset=utf-8')
        res.end(`<!DOCTYPE html><meta charset="utf-8"><title>卷子不存在</title>
<body style="font-family:system-ui;padding:48px"><h1 style="font-size:18px">卷子不存在</h1>
<p style="color:#666">${String(got.reason ?? examId).replace(/</g, '&lt;')}</p></body>`)
        return
      }
      const payload = JSON.stringify(got).replace(/</g, '\\u003c')
      const html = template
        .split('__EXAM_DATA__').join(payload)
        .split('__EXAM_TITLE__').join(String(got.exam.title).replace(/</g, '&lt;'))
        .split('__EXAM_HINT__').join(`共 ${got.questions.length} 题`)
        .split('__ASSET_PREFIX__').join('/selfstudy/assets')
        .split('__API_PREFIX__').join('/selfstudy/api')
      res.statusCode = 200
      res.setHeader('content-type', 'text/html; charset=utf-8')
      res.setHeader('cache-control', 'no-store')
      res.end(html)
      return
    }

    if (rest === '' || rest === 'index.html') {
      return sendFile(res, join(ROOT, 'web'), 'index.html')
    }
    if (rest === 'assets' || rest.startsWith('assets/')) {
      return sendFile(res, join(ROOT, 'assets'), rest.slice('assets'.length).replace(/^\/+/, ''))
    }
    // 金库与生产路由同构：`/selfstudy/vault/<subject>/<rel>` → `<dataDir>/vault/<subject>/<rel>`
    // 与生产共用同一个裁决点（lib/routes.js:resolveVaultRequest），不再各写一份。
    const vaultHit = resolveVaultRequest(rest)
    if (vaultHit.kind !== 'not-vault') {
      if (vaultHit.kind === 'empty') { res.statusCode = 404; res.end(); return }
      if (vaultHit.kind === 'bad-asset') { res.statusCode = 404; res.end('asset not found'); return }
      return sendFile(res, VAULT_ROOT, vaultHit.rel)
    }
    if (rest === IMAGE_URL_PREFIX || rest.startsWith(`${IMAGE_URL_PREFIX}/`)) {
      const rel = decodeURIComponent(rest.slice(IMAGE_URL_PREFIX.length).replace(/^\/+/, ''))
      if (resolveUserImage(DATA_DIR, `${IMAGE_DIR}/${rel}`) === '') {
        res.statusCode = 404
        res.end('not found')
        return
      }
      return sendFile(res, join(DATA_DIR, IMAGE_DIR), rel)
    }
    return sendFile(res, join(ROOT, 'web'), rest)
  } catch (error) {
    // 与宿主同口径：读体超限是 413，其余错误仍是 400。
    const status = Number(error?.statusCode) || 400
    if (!res.headersSent) sendJson(res, status, { ok: false, error: String(error?.message ?? error) })
    else res.destroy()
  }
})

server.listen(PORT, '127.0.0.1', () => {
  console.log(`desk fixture → http://127.0.0.1:${PORT}/selfstudy/`)
  console.log(`  db copy: ${dbPath}`)
})

const shutdown = () => {
  try { db.close() } catch { /* closed */ }
  try { rmSync(dir, { recursive: true, force: true }) } catch { /* best effort */ }
  process.exit(0)
}
process.on('SIGINT', shutdown)
process.on('SIGTERM', shutdown)
