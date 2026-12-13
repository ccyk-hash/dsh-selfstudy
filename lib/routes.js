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
import {
  aiStatus, applyWeightDiff, deleteTopicWeights, draftWeightsFromOutline,
  extractTopicWeights, lockTopicWeight, listTopicWeights, upsertTopicWeights,
} from './ai.js'
import { discoverAnchorResources, setResourceChapterHint, suggestResourceChapterHints } from './syllabus-miner.js'

/** 请求体的默认上限。绝大多数迁移路由只收 ID／短字符串，64 KiB 够用且能挡住误发的巨载荷。 */
export const DEFAULT_BODY_BYTES = 64 * 1024

/**
 * AI 权重整科落地的上限。
 * 750 条 topic 的 Diff 实测 308 KB，留 6 倍余量；再大就不是权重而是误传的资源文件了。
 */
export const BULK_BODY_BYTES = 2 * 1024 * 1024

/**
 * 带体积上限的请求体读取：搬回宿主，`lib/index.js` 与 `scripts/serve-desk.mjs` 共用同一份。
 * 与宿主旧实现的两点差异都会影响调用方，别顺手改回去：
 * 1. 超限抛 `statusCode = 413`——宿主 `readBody` 外面那层 catch 按 `error.statusCode` 定状态码，
 *    没有 statusCode 会一律 400，调用方分不清「太大」和「格式错」。
 * 2. 空体给 `{}`、坏 JSON 抛错——宿主那层 400 之前一直是这个行为，前端按此写。
 *
 * @param {import('node:http').IncomingMessage} req
 * @param {number} [limit] 上限字节数，默认 {@link DEFAULT_BODY_BYTES}
 */
export async function readJsonBody(req, limit = DEFAULT_BODY_BYTES) {
  const chunks = []
  let total = 0
  for await (const chunk of req) {
    total += chunk.length
    if (total > limit) {
      const err = new Error(`请求体超过 ${limit} 字节`)
      err.statusCode = 413
      throw err
    }
    chunks.push(chunk)
  }
  const raw = Buffer.concat(chunks).toString('utf8')
  if (raw === '') return {}
  try {
    return JSON.parse(raw)
  } catch {
    throw new Error('请求体不是合法 JSON')
  }
}

/**
 * 明确只留在宿主层的路由（流式 / 长耗时导入），供对账脚本区分「故意差异」与
 * 「漏同步」。
 *
 * `import/status` 也归这一组：它读的是**宿主进程内存里**的任务表，而
 * `serve-desk.mjs` 是另一个进程、另有一份表。两边实现同名路由，是为了让前端
 * 只认一个协议；状态本身不可能跨进程共享，所以这属于「脚本应当忽略差异」的
 * 那一类，而不是漏同步。
 */
export const HOST_ONLY_ROUTES = Object.freeze(['ai/stream', 'import/commit', 'import/status'])

/** 只接受 POST 的路由：GET 命中即 405，避免宿主层静默落到 404 让调用方误判。 */
export const POST_ONLY_ROUTES = Object.freeze([
  'search/rebuild', 'audit', 'audit/by-group',
  'card/new', 'card/update', 'card/delete', 'grade', 'undo',
  'phase', 'subject/status', 'subjects/ensure',
  // 注意：`ai/weights` 自己就是 GET/POST 双方法的，不能列进来（列了 GET 会被 405）。
  'ai/weights/delete', 'ai/weights/draft', 'ai/weights/extract',
  'ai/weights/apply-diff', 'ai/weights/lock',
  'resources/chapter-hint', 'syllabus/suggest-chapters',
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
 *   readBody: (limit?: number) => Promise<any>,
 *   withStudyDb: (fn: (db: any) => any) => Promise<any>,
 *   withBothDbs: (fn: (ctx: { studyDb: any, searchDb: any, dataDir: string }) => any) => Promise<any>,
 * }} ctx
 */
export async function dispatchCoreRoute(ctx) {
  const { route, method, isRead, query, readBody, withStudyDb, withBothDbs, withVault, aiScope } = ctx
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
    const body = await readBody(512 * 1024)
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

    /* ── M2.2 / S2.2：AI 面（权重读 / 打星 / 草案 / 提取 / Diff / 锁定）──────
     这一组以前在 `lib/index.js` 与 `scripts/serve-desk.mjs` 各写一份，改一处
     漏一处；现在两个宿主都只从这里取，宿主层只剩 `ai/stream`（真流式）。
     `withVault` 由宿主注入（它才知道 vaultRoot 与 dataDir），`aiScope` 在
     夹具服务里是 null —— `aiStatus(null)` 就是要如实回答「没有模型」。 */

  if (route === 'ai/status' && isRead) {
    return { status: 200, payload: aiStatus(aiScope ?? null) }
  }

  if (route === 'ai/weights' && isRead) {
    const subjectId = query.get('subject') ?? ''
    if (!subjectId) return { status: 400, payload: { ok: false, error: '缺少 subject 参数' } }
    const phase = query.get('phase') ?? ''
    const weights = await withStudyDb((db) => listTopicWeights(db, { subjectId, phase }))
    return { status: 200, payload: { ok: true, weights } }
  }

  if (route === 'ai/weights' && isPost) {
    const body = await readBody(BULK_BODY_BYTES)
    const result = await withStudyDb((db) => {
      const written = upsertTopicWeights(db, {
        subjectId: String(body?.subjectId ?? ''),
        phase: String(body?.phase ?? ''),
        sourceType: 'manual',
        items: Array.isArray(body?.items) ? body.items : [],
      })
      // 手动打星 = 用户的明确表态。当场锁住，之后的 AI 覆盖不许动它。
      for (const id of written.ids ?? []) lockTopicWeight(db, { id, locked: true })
      return written
    })
    return { status: 200, payload: { ok: true, ...result } }
  }

  if (route === 'ai/weights/delete' && isPost) {
    const body = await readBody()
    const result = await withStudyDb((db) => deleteTopicWeights(db, body))
    return { status: 200, payload: { ok: true, ...result } }
  }

  if (route === 'ai/weights/draft' && isPost) {
    // 离线路径：课件/文本标题 → `manual` 行，等人来打星。不需要模型。
    const body = await readBody(512 * 1024)
    const result = await withVault((db, vctx) => draftWeightsFromOutline(db, {
      subjectId: String(body?.subjectId ?? ''),
      phase: String(body?.phase ?? ''),
      resourceId: body?.resourceId ? String(body.resourceId) : undefined,
      vaultRoot: vctx.vaultRoot,
      dataDir: vctx.dataDir,
      allowOverrideManual: body?.allowOverrideManual === true,
      dryRun: body?.dryRun === true,
    }))
    return { status: result.ok === false ? 400 : 200, payload: result }
  }

  if (route === 'ai/weights/extract' && isPost) {
    // 整科提取是若干次长模型调用；预演（dryRun）只回 Diff 不写库。
    const body = await readBody(512 * 1024)
    const result = await withVault((db, vctx) => extractTopicWeights(db, aiScope ?? null, {
      subjectId: String(body?.subjectId ?? ''),
      phase: String(body?.phase ?? ''),
      resourceId: body?.resourceId ? String(body.resourceId) : undefined,
      resourceIds: Array.isArray(body?.resourceIds) ? body.resourceIds.map(String) : undefined,
      userHint: body?.userHint === undefined ? '' : String(body.userHint),
      vaultRoot: vctx.vaultRoot,
      dataDir: vctx.dataDir,
      dryRun: body?.dryRun === true,
      allowOverrideManual: body?.allowOverrideManual === true,
    }))
    return { status: result.ok === false ? 400 : 200, payload: result }
  }

  if (route === 'ai/weights/apply-diff' && isPost) {
    // 已确认的 Diff 落地：一处事务，locked / manual 行默认不动。
    const body = await readBody(BULK_BODY_BYTES)
    const subjectId = String(body?.subjectId ?? '')
    const phase = String(body?.phase ?? '')
    const items = Array.isArray(body?.items) ? body.items : []
    const forced = String(body?.sourceType ?? '')
    const sourceType = forced === 'manual' || forced === 'ppt_extracted' ? forced : ''
    const result = await withStudyDb((db) => {
      const applied = applyWeightDiff(db, {
        subjectId,
        phase,
        items,
        allowOverrideManual: body?.allowOverrideManual === true,
        sourceType,
      })
      return applied
    })
    return { status: 200, payload: { ok: true, ...result } }
  }

  if (route === 'ai/weights/lock' && isPost) {
    const body = await readBody()
    const result = await withStudyDb((db) => lockTopicWeight(db, {
      id: String(body?.id ?? ''),
      locked: body?.locked,
    }))
    return { status: result.ok === false ? 404 : 200, payload: result }
  }

  if (route === 'resources/chapter-hint' && !isRead) {
    // 人工真源：一份资料属于哪一章。写 `manual`，自动匹配永不覆盖。
    const body = await readBody()
    const payload = await withVault((db) => {
      const r = setResourceChapterHint(db, {
        resourceId: body.resourceId ?? body.resource_id,
        chapterHint: body.chapterHint ?? body.chapter_hint,
      })
      return r.ok ? r : { ...r, error: r.reason }
    })
    return { status: payload.ok ? 200 : payload.code === 'NOT_FOUND' ? 404 : 400, payload }
  }

  if (route === 'syllabus/suggest-chapters' && !isRead) {
    // 本地确定性匹配给课件补章（离线可用）；`dryRun` 先看建议再落库。
    const body = await readBody()
    const subjectId = String(body.subjectId ?? body.subject_id ?? '')
    if (!subjectId) return { status: 400, payload: { ok: false, error: '缺少 subjectId' } }
    const payload = await withVault((db) => suggestResourceChapterHints(db, {
      subjectId,
      dryRun: body.dryRun === true,
      useLlm: body.useLlm === true,
    }))
    return { status: payload.ok ? 200 : 400, payload }
  }

  if (route === 'syllabus/sources' && isRead) {
    // 「这科的考纲是从哪几份资料推出来的」——前端在提取前先给用户看一眼。
    const subjectId = query.get('subject') ?? ''
    if (!subjectId) return { status: 400, payload: { ok: false, error: '缺少 subject 参数' } }
    const payload = await withVault((db, vctx) => {
      const sources = discoverAnchorResources(db, subjectId, { dataDir: vctx.dataDir })
      // 覆盖率：已锚定到单元的知识点 / 本科可考单元数。前端画顶部仪表条，
      // 并靠 `missing` 展开「还没覆盖的单元」一键补录。
      const phase = query.get('phase') ?? ''
      const units = db.prepare(`
        SELECT u.id AS unitId, u.title, u.resource_id AS resourceId
          FROM resource_units u
          JOIN resources r ON r.id = u.resource_id
         WHERE r.subject_id = ? AND r.status IN ('canonical','supplement')
           AND r.doc_role <> 'exam_sample'
      `).all(subjectId)
      const weightRows = phase
        ? db.prepare('SELECT unit_id FROM topic_weights WHERE subject_id = ? AND phase = ?').all(subjectId, phase)
        : db.prepare('SELECT unit_id FROM topic_weights WHERE subject_id = ?').all(subjectId)
      const anchored = new Set(weightRows.map((r) => String(r.unit_id ?? '')).filter((id) => id !== ''))
      const covered = units.filter((u) => anchored.has(String(u.unitId))).length
      return {
        ok: true,
        subjectId,
        sources,
        coverage: {
          phase,
          unitTotal: units.length,
          covered,
          ratio: units.length === 0 ? 0 : Number((covered / units.length).toFixed(4)),
          // missing 只回前 200 条（够画列表），但总数要单独给：否则「未覆盖 200 个」
          // 会让人以为只差 200 个。
          missingTotal: units.length - covered,
          missing: units
            .filter((u) => !anchored.has(String(u.unitId)))
            .slice(0, 200),
        },
        counts: {
          total: sources.length,
          byRole: sources.reduce((acc, s) => {
            acc[s.docRole] = (acc[s.docRole] ?? 0) + 1
            return acc
          }, {}),
        },
      }
    })
    return { status: 200, payload }
  }

  return null
}
