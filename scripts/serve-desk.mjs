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

import { openStudyDb } from '../lib/db.js'
import {
  listSubjects, subjectDashboard, listCards, auditQueue, reviewQueue,
  applyAudit, gradeCard, undoReview, reviewStreak, setStudyPhase,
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
        sendJson(res, 200, { subjects: listSubjects(db), streak: reviewStreak(db) })
        return
      }
      if (route === 'dashboard' && isRead) {
        const subjectId = q.get('subject') ?? ''
        if (!subjectId) return sendJson(res, 400, { ok: false, error: '缺少 subject' })
        return sendJson(res, 200, subjectDashboard(db, subjectId))
      }
      if (route === 'audit-queue' && isRead) {
        return sendJson(res, 200, { cards: auditQueue(db, q.get('subject') ?? '', Number(q.get('limit') ?? 20)) })
      }
      if (route === 'review-queue' && isRead) {
        return sendJson(res, 200, { cards: reviewQueue(db, q.get('subject') ?? '', Number(q.get('limit') ?? 30)) })
      }
      if (route === 'cards' && isRead) {
        return sendJson(res, 200, listCards(db, {
          subjectId: q.get('subject') ?? '', audit: q.get('audit') ?? '', q: q.get('q') ?? '',
          limit: Number(q.get('limit') ?? 50), offset: Number(q.get('offset') ?? 0),
        }))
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
      return sendJson(res, 404, { ok: false, error: `未知接口 ${req.method} ${route}` })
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
