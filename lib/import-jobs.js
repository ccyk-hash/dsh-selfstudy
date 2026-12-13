/**
 * M2.2 异步导入任务管理器：把「导入一本 PDF」从一次 HTTP 请求里搬出来。
 *
 * 为什么必须有这个文件：
 *
 * 1. **MinerU 是分钟级的**。一个 300 页扫描版 PDF 在本机要跑十几分钟，
 *    而 `POST /import/commit` 是同步调用 `commitImport`——浏览器早早超时，
 *    Node 那边还在跑，连接与 `study.db` 句柄一起被挂住（计划 §1 P0）。
 *    这里把执行搬进内存队列，HTTP 只负责「建任务 → 立刻返回 jobId」。
 *
 * 2. **解析期间不许持有数据库连接**。SQLite 单写者，长事务会把其它页面的
 *    写入全部堵死。所以任务分三段开合连接：校验段（短）→ 解析段（**无连接**）
 *    → 落盘段（短）。`prepareImport` / `parseImportSource` / `finalizeImport`
 *    就是为这个切法准备的。
 *
 * 3. **串行是硬要求**。`mineru-kit` 自己会吃满 CPU 与显存，两个 PDF 并行解析
 *    只会双双变慢并且互相抢临时目录。队列保证同一时刻只有一个 `running`。
 *
 * 4. **内存是有限的**。任务对象带 30 条日志与完整 `result`，跑一下午就能囤出
 *    几十兆。结束任务超过 20 个即按 `updatedAt` 回收最旧的。
 */

import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'

import {
  prepareImport, parseImportSource, finalizeImport,
} from './importer.js'

/** 每个任务保留的进度日志条数。 */
const MAX_LOGS = 30
/** 已结束任务的内存上限，超出按 `updatedAt` 升序回收。 */
const MAX_FINISHED = 20

/** @type {Map<string, any>} */
const jobs = new Map()
/** 模块级 Promise 链：同一时刻只允许一个任务真正在跑。 */
let chain = Promise.resolve()

/**
 * 进度文本 → `stage`。
 *
 * 只做保守推断：认不出来就保持上一段，宁可 stage 停一下，也不要把
 * 「PDF 共 6 页」误标成已经在写盘。
 *
 * @param {string} msg
 * @param {string} fallback
 */
function inferStage(msg, fallback) {
  if (/MinerU/i.test(msg)) return 'mineru'
  if (/落盘|写入|登记/.test(msg)) return 'write'
  if (/解析完成|DOCX|HTML|PDF 共/.test(msg)) return 'probe'
  return fallback
}

/**
 * 建任务的同步前置检查：这一步失败必须立刻抛给 HTTP，不能建出「注定失败」的任务。
 *
 * @param {any} db
 * @param {object} ctx - `{ vaultRoot, mineruPath, mineruHome }`
 * @param {object} opts
 */
function precheck(db, ctx, opts) {
  const sourcePath = String(opts.sourcePath ?? '')
  if (!sourcePath) {
    const error = new Error('缺少 sourcePath')
    error.statusCode = 400
    throw error
  }
  if (!existsSync(sourcePath)) {
    const error = new Error(`源文件不存在：${sourcePath}`)
    error.statusCode = 400
    throw error
  }

  try {
    return prepareImport(db, {
      ...opts,
      sourcePath,
      vaultRoot: ctx.vaultRoot,
      mineruPath: ctx.mineruPath,
      mineruHome: ctx.mineruHome,
    })
  } catch (error) {
    // 重复导入 / skip 冲突都是 409：调用方要能据此弹「版本治理」对话框。
    if (!error.statusCode) {
      error.statusCode = error.code === 'DUPLICATE_IMPORT' || error.code === 'CONFLICT_SKIPPED'
        ? 409
        : 400
    }
    throw error
  }
}

/** 回收最旧的已结束任务，保证内存不随运行时长单调增长。 */
function collectGarbage() {
  const finished = [...jobs.values()].filter((j) => j.status === 'done' || j.status === 'error')
  if (finished.length <= MAX_FINISHED) return
  finished
    .sort((a, b) => a.updatedAt - b.updatedAt)
    .slice(0, finished.length - MAX_FINISHED)
    .forEach((j) => jobs.delete(j.id))
}

/**
 * 真正执行一个任务。三段式：短连接校验 → 无连接解析 → 短连接落盘。
 *
 * @param {any} job
 */
async function execute(job) {
  const { opts, deps } = job
  const push = (msg) => {
    const text = String(msg ?? '').trim()
    if (!text) return
    job.progress = text
    job.stage = inferStage(text, job.stage)
    job.updatedAt = Date.now()
    job.logs.push(text)
    if (job.logs.length > MAX_LOGS) job.logs.splice(0, job.logs.length - MAX_LOGS)
  }

  job.status = 'running'
  job.startedAt = Date.now()
  job.updatedAt = job.startedAt
  job.stage = 'probe'
  push('任务开始')

  try {
    // ── 第一段：开短连接做校验（任务已在入队前查过一次，这里只是给任务
    //    自己一个可重放的上文；两次校验之间的改动会被这里挡下）───────────
    let prep
    {
      const ctx = await deps.openVault()
      try {
        prep = prepareImport(ctx.db, {
          ...opts,
          vaultRoot: ctx.vaultRoot,
          mineruPath: ctx.mineruPath,
          mineruHome: ctx.mineruHome,
          onProgress: push,
        })
      } finally {
        await ctx.close()
      }
    }

    // ── 第二段：解析。**此刻没有任何数据库连接被持有。** ────────────────
    const source = await parseImportSource({ ...prep, opts: { ...prep.opts, onProgress: push } })

    // ── 第三段：重新开连接，落盘 + 登记 ────────────────────────────────
    job.stage = 'write'
    push('开始落盘')
    {
      const ctx = await deps.openVault()
      try {
        job.result = await finalizeImport(ctx.db, prep, source)
      } finally {
        await ctx.close()
      }
    }

    job.status = 'done'
    job.stage = 'done'
    job.elapsedMs = Date.now() - job.startedAt
    job.updatedAt = Date.now()
    push(`完成：${job.result?.units ?? 0} 个单元`)
  } catch (error) {
    job.status = 'error'
    job.stage = 'error'
    job.error = String(error?.message ?? error)
    job.errorCode = error?.code ?? null
    job.elapsedMs = Date.now() - job.startedAt
    job.updatedAt = Date.now()
    push(`失败：${job.error}`)
  } finally {
    collectGarbage()
  }
}

/**
 * 建一个导入任务并排进串行队列。
 *
 * @param {object} opts - `{ subjectId, docRole, sourcePath, title, pageOffset, onConflict }`
 * @param {{ openVault: () => Promise<{ db:any, close: () => any, vaultRoot:string, mineruPath:string, mineruHome:string }> }} deps
 * @returns {Promise<{ jobId: string, status: string, reused: boolean }>}
 */
export async function startImportJob(opts, deps) {
  if (typeof deps?.openVault !== 'function') {
    throw new Error('startImportJob 缺少 deps.openVault')
  }
  const subjectId = String(opts?.subjectId ?? '')
  const docRole = String(opts?.docRole ?? '')
  const sourcePath = String(opts?.sourcePath ?? '')
  const onConflict = String(opts?.onConflict ?? 'canonical')
  const dedupeKey = `${subjectId}|${docRole}|${sourcePath}|${onConflict}`

  // 去重先于校验：同一份 PDF 被连点两次时，第二次不必再去查库。
  for (const job of jobs.values()) {
    if (job.status !== 'queued' && job.status !== 'running') continue
    if (job.dedupeKey !== dedupeKey) continue
    return { jobId: job.id, status: job.status, reused: true }
  }

  {
    const ctx = await deps.openVault()
    try {
      precheck(ctx.db, ctx, { ...opts, sourcePath })
    } finally {
      await ctx.close()
    }
  }

  const now = Date.now()
  const job = {
    id: `imp_${randomUUID().slice(0, 12)}`,
    dedupeKey,
    status: 'queued',
    stage: 'queued',
    progress: '已排队',
    logs: [],
    startedAt: now,
    updatedAt: now,
    elapsedMs: null,
    result: null,
    error: null,
    errorCode: null,
    opts: {
      ...opts,
      subjectId,
      docRole,
      sourcePath,
      onConflict,
      // `onProgress` 由任务自己注入，绝不让调用方的回调活过请求生命周期。
      onProgress: undefined,
    },
    deps,
  }
  job.logs.push('已排队')
  jobs.set(job.id, job)

  chain = chain.then(() => execute(job)).catch(() => {
    /* execute 自己已经记过错误；链不能被单个任务打断 */
  })

  return { jobId: job.id, status: job.status, reused: false }
}

/**
 * 读任务快照。返回的是纯数据，不含 `deps` / `opts` 这类内部引用。
 *
 * @param {string} jobId
 * @returns {object|null}
 */
export function getImportJob(jobId) {
  const job = jobs.get(String(jobId ?? ''))
  if (!job) return null
  const running = job.status === 'running'
  return {
    id: job.id,
    dedupeKey: job.dedupeKey,
    status: job.status,
    stage: job.stage,
    progress: job.progress,
    logs: [...job.logs],
    startedAt: job.startedAt,
    updatedAt: job.updatedAt,
    elapsedMs: running ? Date.now() - job.startedAt : job.elapsedMs,
    result: job.result,
    error: job.error,
    errorCode: job.errorCode,
    subjectId: job.opts.subjectId,
    docRole: job.opts.docRole,
    title: job.opts.title ?? '',
    sourcePath: job.opts.sourcePath,
  }
}

/** 列出内存里的全部任务（调试与验收用）。 */
export function listImportJobs() {
  return [...jobs.keys()].map((id) => getImportJob(id))
}

/** 清空任务表并重置串行链——只给脚本级验收用，运行中的服务不需要它。 */
export function resetImportJobs() {
  jobs.clear()
  chain = Promise.resolve()
}
