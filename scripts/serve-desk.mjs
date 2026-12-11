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
import {
  listSubjects, subjectDashboard, listCards, auditQueue, reviewQueue,
  reviewQueueDetailed, applyAudit, gradeCard, undoReview, reviewStreak,
  setStudyPhase, setSubjectStatus, createCard, updateCard, deleteCard,
} from '../lib/study.js'
import {
  CONFLICT_ACTIONS, DOC_ROLES, listResources, listResourceUnits,
  planImport, repairVaultPointers,
} from '../lib/importer.js'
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
  saveUserImage, resolveUserImage, IMAGE_DIR, IMAGE_URL_PREFIX,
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

const readBody = async (req) => {
  const chunks = []
  for await (const c of req) chunks.push(c)
  const text = Buffer.concat(chunks).toString('utf8')
  return text.trim() ? JSON.parse(text) : {}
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

      if (route === 'subjects' && isRead) {
        sendJson(res, 200, {
          subjects: listSubjects(db, { includeArchived: q.get('archived') === '1' }),
          streak: reviewStreak(db),
        })
        return
      }
      if (route === 'dashboard' && isRead) {
        const subjectId = q.get('subject') ?? ''
        if (!subjectId) return sendJson(res, 400, { ok: false, error: '缺少 subject' })
        return sendJson(res, 200, subjectDashboard(db, subjectId))
      }
      if (route === 'stats' && isRead) {
        const scope = q.get('scope') === 'subject' ? 'subject' : 'all'
        const subjectId = q.get('subject') ?? ''
        if (scope === 'subject' && !subjectId) {
          return sendJson(res, 400, { ok: false, error: 'scope=subject 时必须给 subject' })
        }
        return sendJson(res, 200, buildStats(db, { scope, subjectId }))
      }
      if (route === 'stats/trend' && isRead) {
        return sendJson(res, 200, reviewTrend(db, {
          subjectId: q.get('subject') ?? '',
          days: Number(q.get('days') ?? TREND_DAYS),
        }))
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
      if (route === 'search/status' && isRead) {
        const { db: sdb } = openSearchDb(DATA_DIR)
        try {
          return sendJson(res, 200, indexStatus(sdb))
        } finally {
          try { sdb.close() } catch { /* 关两次不值得报错 */ }
        }
      }
      if (route === 'search/rebuild' && req.method === 'POST') {
        const force = ['1', 'true', 'yes'].includes(String(q.get('force') ?? '').toLowerCase())
        const { db: sdb } = openSearchDb(DATA_DIR)
        try {
          const stats = buildIndex(db, sdb, { dataDir: dirname(SOURCE), force })
          return sendJson(res, 200, { ok: true, ...stats })
        } finally {
          try { sdb.close() } catch { /* 关两次不值得报错 */ }
        }
      }
      if (route === 'audit-queue' && isRead) {
        return sendJson(res, 200, { cards: auditQueue(db, q.get('subject') ?? '', Number(q.get('limit') ?? 20)) })
      }
      if (route === 'review-queue' && isRead) {
        const { cards, policy } = reviewQueueDetailed(db, q.get('subject') ?? '', Number(q.get('limit') ?? 30))
        return sendJson(res, 200, {
          cards,
          phase: policy.phase,
          retention: policy.retention,
          weighted: policy.weighted,
          weightRows: policy.weightRows,
          notice: policy.notice,
        })
      }
      if (route === 'cards' && isRead) {
        return sendJson(res, 200, listCards(db, {
          subjectId: q.get('subject') ?? '', audit: q.get('audit') ?? '', q: q.get('q') ?? '',
          limit: Number(q.get('limit') ?? 50), offset: Number(q.get('offset') ?? 0),
        }))
      }
      if (route === 'export' && isRead) {
        const payload = exportCards(db, {
          format: (q.get('format') ?? 'csv').toLowerCase(),
          subjectId: q.get('subject') ?? '',
          audit: q.get('audit') ?? '',
        })
        if (payload.ok === false) return sendJson(res, 400, payload)
        res.statusCode = 200
        res.setHeader('content-type', payload.contentType)
        res.setHeader('cache-control', 'no-store')
        res.setHeader('content-disposition', `attachment; filename="${payload.filename}"`)
        res.setHeader('content-length', Buffer.byteLength(payload.body))
        res.end(payload.body)
        return
      }
      if (route === 'export/status' && isRead) {
        const row = db.prepare('SELECT COUNT(*) AS n FROM cards').get()
        const per = db.prepare(
          'SELECT subject_id AS id, COUNT(*) AS n FROM cards GROUP BY subject_id ORDER BY n DESC',
        ).all()
        return sendJson(res, 200, {
          ok: true,
          formats: EXPORT_FORMATS,
          total: Number(row?.n ?? 0),
          bySubject: per.map((r) => ({ id: String(r.id), n: Number(r.n) })),
        })
      }
      if (route === 'audit' && req.method === 'POST') {
        return sendJson(res, 200, { ok: true, ...applyAudit(db, await readBody(req)) })
      }
      if (route === 'grade' && req.method === 'POST') {
        return sendJson(res, 200, { ok: true, ...gradeCard(db, await readBody(req)) })
      }
      if (route === 'undo' && req.method === 'POST') {
        return sendJson(res, 200, { ok: true, ...undoReview(db, await readBody(req)) })
      }
      if (route === 'phase' && req.method === 'POST') {
        return sendJson(res, 200, { ok: true, ...setStudyPhase(db, await readBody(req)) })
      }
      if (route === 'subject/status' && req.method === 'POST') {
        return sendJson(res, 200, { ok: true, ...setSubjectStatus(db, await readBody(req)) })
      }
      if (route === 'card/new' && req.method === 'POST') {
        return sendJson(res, 200, { ok: true, ...createCard(db, await readBody(req)) })
      }
      if (route === 'card/update' && req.method === 'POST') {
        return sendJson(res, 200, { ok: true, ...updateCard(db, await readBody(req)) })
      }
      if (route === 'card/delete' && req.method === 'POST') {
        return sendJson(res, 200, { ok: true, ...deleteCard(db, await readBody(req)) })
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
        return sendJson(res, 200, { ok: true, ...createMistake(db, await readBody(req)) })
      }
      if (route === 'mistake/update' && req.method === 'POST') {
        return sendJson(res, 200, { ok: true, ...updateMistake(db, await readBody(req)) })
      }
      if (route === 'mistake/delete' && req.method === 'POST') {
        return sendJson(res, 200, { ok: true, ...deleteMistake(db, await readBody(req)) })
      }
      if (route === 'mistake/note' && req.method === 'POST') {
        return sendJson(res, 200, { ok: true, ...setMistakeNote(db, await readBody(req)) })
      }
      if (route === 'mistake/explain' && req.method === 'POST') {
        return sendJson(res, 200, await explainMistake(db, null, await readBody(req)))
      }
      if (route === 'mistake/to-card' && req.method === 'POST') {
        return sendJson(res, 200, { ok: true, ...mistakeToCard(db, await readBody(req)) })
      }
      if (route === 'image' && req.method === 'POST') {
        const saved = saveUserImage(DATA_DIR, await readBody(req))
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
        const result = await planImport(db, { ...(await readBody(req)), mineruPath: MINERU })
        return sendJson(res, result.ok === false ? 400 : 200, result)
      }
      if (route === 'vault/repair' && req.method === 'POST') {
        const body = await readBody(req)
        const result = await repairVaultPointers(db, {
          vaultRoot: VAULT_ROOT,
          dryRun: body.dryRun !== false,
        })
        return sendJson(res, 200, { ok: true, ...result })
      }
      // ── M2.2 考纲权重（夹具服务不挂宿主 LLM，AI 相关一律降级） ──
      if (route === 'ai/status' && isRead) {
        return sendJson(res, 200, aiStatus(null))
      }
      if (route === 'ai/weights' && isRead) {
        return sendJson(res, 200, {
          ok: true,
          weights: listTopicWeights(db, {
            subjectId: q.get('subject') ?? '',
            phase: q.get('phase') ?? '',
          }),
        })
      }
      if (route === 'ai/weights' && req.method === 'POST') {
        const body = await readBody(req)
        return sendJson(res, 200, {
          ok: true,
          ...upsertTopicWeights(db, { ...body, sourceType: 'manual' }),
        })
      }
      if (route === 'ai/weights/delete' && req.method === 'POST') {
        return sendJson(res, 200, { ok: true, ...deleteTopicWeights(db, await readBody(req)) })
      }
      if (route === 'ai/weights/draft' && req.method === 'POST') {
        const body = await readBody(req)
        const result = await draftWeightsFromOutline(db, { ...body, vaultRoot: VAULT_ROOT })
        return sendJson(res, result.ok === false ? 400 : 200, result)
      }
      if (route === 'ai/weights/extract' && req.method === 'POST') {
        const body = await readBody(req)
        const result = await extractTopicWeights(db, null, { ...body, vaultRoot: VAULT_ROOT })
        return sendJson(res, result.ok === false ? 400 : 200, result)
      }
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
        const body = await readBody(req)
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
        const body = await readBody(req)
        return sendJson(res, 200, await teachLesson(db, null, {
          lessonId: String(body.lessonId ?? ''),
          vaultRoot: VAULT_ROOT,
          force: body.force === true,
        }))
      }
      if (route === 'study/explain' && req.method === 'POST') {
        const body = await readBody(req)
        return sendJson(res, 200, await explainFurther(db, null, {
          lessonId: String(body.lessonId ?? ''),
          question: String(body.question ?? ''),
        }))
      }
      if (route === 'study/cards' && req.method === 'POST') {
        const body = await readBody(req)
        return sendJson(res, 200, await extractLessonCards(db, null, {
          lessonId: String(body.lessonId ?? ''),
          dryRun: body.dryRun === true,
        }))
      }
      if (route === 'study/card' && req.method === 'POST') {
        return sendJson(res, 200, addManualCard(db, await readBody(req)))
      }
      if (route === 'study/feynman' && req.method === 'POST') {
        const body = await readBody(req)
        return sendJson(res, 200, await gradeFeynman(db, null, {
          lessonId: String(body.lessonId ?? ''),
          note: String(body.note ?? ''),
          selfLevel: Number(body.selfLevel ?? 0),
        }))
      }
      if (route === 'study/lesson/complete' && req.method === 'POST') {
        const body = await readBody(req)
        // completeLesson 的第二个参数是**字符串** lessonId，不是 options 对象。
        // 传对象会被 String() 化成 `[object Object]`，报「课节不存在：[object Object]」。
        return sendJson(res, 200, completeLesson(db, String(body.lessonId ?? '')))
      }

      // ── M3.3 考前出卷 ────────────────────────────────────────────
      if (route === 'exam/defaults' && isRead) {
        return sendJson(res, 200, { ok: true, totals: DEFAULT_TOTAL, typeOrder: TYPE_ORDER })
      }
      if (route === 'exam/blueprint' && (isRead || req.method === 'POST')) {
        const body = req.method === 'POST' ? await readBody(req) : {}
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
        const body = await readBody(req)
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
        const body = await readBody(req)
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
        return sendJson(res, 200, addExamMistake(db, await readBody(req)))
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
    if (rest === 'vault' || rest.startsWith('vault/')) {
      const rel = rest.slice('vault'.length).replace(/^\/+/, '')
      if (!rel) { res.statusCode = 404; res.end(); return }
      return sendFile(res, VAULT_ROOT, rel)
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
    if (!res.headersSent) sendJson(res, 400, { ok: false, error: String(error?.message ?? error) })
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
