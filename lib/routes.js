/**
 * lib/routes.js — 共享核心 API 路由表（Host 与 `serve-desk.mjs` 单一真源）。
 *
 * 设计约束：
 * - 不直接依赖 Node `req`/`res` 或 Cordis `ctx`。
 * - 只处理双方语义完全一致的路由；SSE 流式 `ai/stream` 与大文件落盘
 *   `import/commit` 留在宿主层（见 `HOST_ONLY_ROUTES`）。
 *
 * 返回值：
 * - `null`：未命中，交给调用方继续匹配剩余路由。
 * - `{ status, payload }`：JSON 响应。
 * - `{ status, kind: 'binary', contentType, filename, body }`：二进制下载响应。
 */

import {
  listSubjects, subjectDashboard, listCards, auditQueue,
  reviewQueueDetailed, applyAudit, auditGroups, applyAuditByGroup,
  gradeCard, undoReview, reviewStreak, setStudyPhase, setSubjectStatus,
  SUBJECT_STATUSES, createCard, updateCard, deleteCard,
} from './study.js'
import { ensureSubject } from './importer.js'
import { buildStats, reviewTrend, TREND_DAYS } from './stats.js'
import { indexStatus, buildIndex } from './search.js'
import { EXPORT_FORMATS, exportCards } from './export.js'
import { looksLikeAssetPath, parseVaultAssetPath } from './vault-assets.js'

/** 明确只留在宿主层的路由（流式/长耗时导入），供对账脚本区分「故意差异」与「漏同步」。 */
export const HOST_ONLY_ROUTES = Object.freeze(['ai/stream', 'import/commit'])

/** 只接受 POST 的路由：GET 命中即 405，避免宿主层静默落到 404 让调用方误判。 */
export const POST_ONLY_ROUTES = Object.freeze([
  'search/rebuild', 'audit', 'audit/by-group',
  'card/new', 'card/update', 'card/delete', 'grade', 'undo',
  'phase', 'subject/status', 'subjects/ensure',
])

/**
 * `/selfstudy/vault/<subject>/assets/<sha>.<ext>` 静态资产路由的唯一裁决点。
 * 宿主只负责把 `file` 交给 `sendFile`，白名单逻辑不再各写一份。
 *
 * @param {string} rest 形如 `vault/physchem/notes/x.md`（未解码、已去掉前导 `/`）
 * @returns {{kind: 'not-vault'} | {kind: 'empty'} | {kind: 'bad-asset'} | {kind: 'file', rel: string}}
 */
export function resolveVaultRequest(rest) {
  if (rest !== 'vault' && !rest.startsWith('vault/')) return { kind: 'not-vault' }
  const raw = rest.slice('vault'.length).replace(/^\/+/, '')
  if (raw === '') return { kind: 'empty' }
  const rel = decodeURIComponent(raw)
  if (looksLikeAssetPath(rel) && parseVaultAssetPath(rel) === null) return { kind: 'bad-asset' }
  return { kind: 'file', rel }
}

/**
 * 分发共享的核心路由。
 *
 * @param {{
 *   route: string,
 *   method: string,
 *   isRead: boolean,
 *   query: URLSearchParams,
 *   readBody: () => Promise<any>,
 *   withStudyDb: (fn: (db: any) => any) => Promise<any>,
 *   withBothDbs: (fn: (ctx: { studyDb: any, searchDb: any, dataDir: string }) => any) => Promise<any>,
 * }} ctx
 */
export async function dispatchCoreRoute(ctx) {
  const { route, method, isRead, query, readBody, withStudyDb, withBothDbs } = ctx
  const isPost = method === 'POST'

  if (!isPost && POST_ONLY_ROUTES.includes(route)) {
    return { status: 405, payload: { ok: false, error: `method not allowed: ${route} requires POST` } }
  }

  if (route === 'subjects' && isRead) {
    const includeArchived = query.get('archived') === '1'
    const payload = await withStudyDb((db) => ({
      subjects: listSubjects(db, { includeArchived }),
      streak: reviewStreak(db),
    }))
    return { status: 200, payload }
  }

  if (route === 'subject/statuses' && isRead) {
    return { status: 200, payload: { ok: true, statuses: SUBJECT_STATUSES } }
  }

  if (route === 'subjects/ensure' && isPost) {
    const body = await readBody()
    const id = String(body?.id ?? '').trim()
    const name = String(body?.name ?? '').trim()
    if (!id || !name) {
      return { status: 400, payload: { ok: false, error: '缺少 id 或 name' } }
    }
    const result = await withStudyDb((db) => ensureSubject(db, id, name, String(body?.term ?? '')))
    return { status: 200, payload: { ok: true, ...result } }
  }

  if (route === 'dashboard' && isRead) {
    const subjectId = query.get('subject') ?? ''
    if (!subjectId) return { status: 400, payload: { ok: false, error: '缺少 subject 参数' } }
    const payload = await withStudyDb((db) => subjectDashboard(db, subjectId))
    return { status: 200, payload }
  }

  if (route === 'stats' && isRead) {
    const scope = query.get('scope') === 'subject' ? 'subject' : 'all'
    const subjectId = query.get('subject') ?? ''
    if (scope === 'subject' && !subjectId) {
      return { status: 400, payload: { ok: false, error: 'scope=subject 时必须给 subject 参数' } }
    }
    const payload = await withStudyDb((db) => buildStats(db, { scope, subjectId }))
    return { status: 200, payload }
  }

  if (route === 'stats/trend' && isRead) {
    const subjectId = query.get('subject') ?? ''
    const days = Number(query.get('days') ?? TREND_DAYS)
    const payload = await withStudyDb((db) => reviewTrend(db, { subjectId, days }))
    return { status: 200, payload }
  }

  if (route === 'search/status' && isRead) {
    const payload = await withBothDbs(({ searchDb }) => indexStatus(searchDb))
    return { status: 200, payload }
  }

  if (route === 'search/rebuild' && isPost) {
    const force = ['1', 'true', 'yes'].includes(String(query.get('force') ?? '').toLowerCase())
    const stats = await withBothDbs(({ studyDb, searchDb, dataDir }) =>
      buildIndex(studyDb, searchDb, { dataDir, force }),
    )
    return { status: 200, payload: { ok: true, ...stats } }
  }

  if (route === 'audit-queue' && isRead) {
    const subjectId = query.get('subject') ?? ''
    const limit = Number(query.get('limit') ?? 20)
    if (!subjectId) return { status: 400, payload: { ok: false, error: '缺少 subject 参数' } }
    const cards = await withStudyDb((db) => auditQueue(db, subjectId, limit))
    return { status: 200, payload: { cards } }
  }

  if (route === 'audit-groups' && isRead) {
    const subjectId = query.get('subject') ?? ''
    if (!subjectId) return { status: 400, payload: { ok: false, error: '缺少 subject 参数' } }
    const payload = await withStudyDb((db) => auditGroups(db, subjectId))
    return { status: 200, payload: { ok: true, ...payload } }
  }

  if (route === 'review-queue' && isRead) {
    const subjectId = query.get('subject') ?? ''
    const limit = Number(query.get('limit') ?? 30)
    if (!subjectId) return { status: 400, payload: { ok: false, error: '缺少 subject 参数' } }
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
    return { status: 200, payload }
  }

  if (route === 'cards' && isRead) {
    const payload = await withStudyDb((db) => listCards(db, {
      subjectId: query.get('subject') ?? '',
      audit: query.get('audit') ?? '',
      q: query.get('q') ?? '',
      limit: Number(query.get('limit') ?? 50),
      offset: Number(query.get('offset') ?? 0),
    }))
    return { status: 200, payload }
  }

  if (route === 'export' && isRead) {
    const format = (query.get('format') ?? 'csv').toLowerCase()
    const payload = await withStudyDb((db) => exportCards(db, {
      format,
      subjectId: query.get('subject') ?? '',
      audit: query.get('audit') ?? '',
    }))
    if (payload.ok === false) return { status: 400, payload }
    return {
      status: 200,
      kind: 'binary',
      contentType: payload.contentType,
      filename: payload.filename,
      body: payload.body,
    }
  }

  if (route === 'export/status' && isRead) {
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
    return { status: 200, payload }
  }

  if (route === 'audit' && isPost) {
    const body = await readBody()
    const result = await withStudyDb((db) => applyAudit(db, body))
    return { status: 200, payload: { ok: true, ...result } }
  }

  if (route === 'audit/by-group' && isPost) {
    const body = await readBody()
    const result = await withStudyDb((db) => applyAuditByGroup(db, body))
    return { status: 200, payload: { ok: true, ...result } }
  }

  if (route === 'grade' && isPost) {
    const body = await readBody()
    const result = await withStudyDb((db) => gradeCard(db, body))
    return { status: 200, payload: { ok: true, ...result } }
  }

  if (route === 'undo' && isPost) {
    const body = await readBody()
    const result = await withStudyDb((db) => undoReview(db, body))
    return { status: 200, payload: { ok: true, ...result } }
  }

  if (route === 'phase' && isPost) {
    const body = await readBody()
    const result = await withStudyDb((db) => setStudyPhase(db, body))
    return { status: 200, payload: { ok: true, ...result } }
  }

  if (route === 'subject/status' && isPost) {
    const body = await readBody()
    const result = await withStudyDb((db) => setSubjectStatus(db, body))
    return { status: 200, payload: { ok: true, ...result } }
  }

  if (route === 'card/new' && isPost) {
    const body = await readBody()
    const result = await withStudyDb((db) => createCard(db, body))
    return { status: 200, payload: { ok: true, ...result } }
  }

  if (route === 'card/update' && isPost) {
    const body = await readBody()
    const result = await withStudyDb((db) => updateCard(db, body))
    return { status: 200, payload: { ok: true, ...result } }
  }

  if (route === 'card/delete' && isPost) {
    const body = await readBody()
    const result = await withStudyDb((db) => deleteCard(db, body))
    return { status: 200, payload: { ok: true, ...result } }
  }

  return null
}
