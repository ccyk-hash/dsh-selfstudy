#!/usr/bin/env node
/**
 * T4 验收：宿主层 `import/commit` 走异步任务、`import/status` 能读出进度。
 *
 * 只验 HTTP 契约与任务接线，不重复验解析细节（`verify-import.mjs`）也不重复
 * 验队列调度（`verify-import-jobs.mjs`）：
 *   ① `POST import/commit` 立刻返回 202 + jobId，且返回耗时远小于解析耗时
 *   ② `GET import/status?id=` 能读到 queued/running/done 并最终给出 result
 *   ③ 缺 `id` → 400；未知 `id` → 404
 *   ④ `body.wait === true` 仍走同步老路（200 + units）
 *   ⑤ 源文件不存在 → 400（前置校验在 HTTP 层可观察）
 *   ⑥ `HOST_ONLY_ROUTES` 含 `import/status`，且 GET 不会被 POST_ONLY 栅栏 405
 *
 * 用法：`node scripts/verify-import-api.mjs`
 */

import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')

let pass = 0
let fail = 0
const check = (name, ok, detail = '') => {
  if (ok) {
    pass += 1
    console.log(`  ✓ ${name}${detail ? ` — ${detail}` : ''}`)
  } else {
    fail += 1
    console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ''}`)
  }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/* ── 隔离环境：临时 dataDir + 指向它的 config.json ─────────────────── */
const dir = mkdtempSync(join(tmpdir(), 'dsh-importapi-'))
const dataDir = join(dir, 'data')
mkdirSync(join(dataDir, 'vault'), { recursive: true })
const configPath = join(dir, 'config.json')
writeFileSync(configPath, JSON.stringify({ dataDir, mineruPath: '', mineruHome: '' }), 'utf8')

// 必须在 import lib/index.js **之前**设好：CONFIG_PATH 是模块级常量。
process.env.DSH_STUDY_CONFIG = configPath

const { openStudyDb } = await import(pathToFileURL(join(ROOT, 'lib/db.js')).href)
const { ensureSubject } = await import(pathToFileURL(join(ROOT, 'lib/importer.js')).href)
const { resetImportJobs, getImportJob } = await import(pathToFileURL(join(ROOT, 'lib/import-jobs.js')).href)
const routes = await import(pathToFileURL(join(ROOT, 'lib/routes.js')).href)
const { apply } = await import(pathToFileURL(join(ROOT, 'lib/index.js')).href)

resetImportJobs()

// 学科必须先存在，否则任务在第一段校验就 400。
{
  const { db } = openStudyDb(dataDir)
  ensureSubject(db, 'math', '数学', '2026春')
  db.close()
}

const mdPath = join(dir, 'notes.md')
writeFileSync(mdPath, '# 甲\n\n用于验证异步导入契约的一份资料。\n', 'utf8')

/* ── 假宿主：抓住 prefix route，用一次性服务器发真请求 ─────────────── */
const captured = { route: null }
const scope = {
  effects: [],
  webServer: {
    register(route) {
      captured.route = route
      return () => {}
    },
  },
  connection: { requestRejection: () => undefined },
  effect(fn, label) {
    void fn
    void label
    return () => {}
  },
  logger: { info: () => {}, warn: () => {} },
  get: (name) => (name === 'webServer' ? scope.webServer : undefined),
}
apply({
  inject(deps, cb) {
    if (typeof cb === 'function') cb(scope)
    void deps
  },
  logger: scope.logger,
})
check('宿主注册了 prefix /selfstudy 路由', captured.route?.kind === 'prefix' && captured.route?.path === '/selfstudy')

const route = captured.route

/** 打一次请求；返回 status / body(JSON) / 毫秒耗时。 */
function request(path, { method = 'GET', body = null } = {}) {
  return new Promise((resolvePromise, rejectPromise) => {
    const server = createServer((req, res) => {
      Promise.resolve(route.handler(req, res)).catch((error) => {
        if (!res.headersSent) {
          res.statusCode = 500
          res.setHeader('content-type', 'text/plain; charset=utf-8')
        }
        res.end(String(error?.message ?? error))
      })
    })
    server.on('error', rejectPromise)
    server.listen(0, '127.0.0.1', async () => {
      const { port } = server.address()
      const t0 = Date.now()
      try {
        const res = await fetch(`http://127.0.0.1:${port}${path}`, {
          method,
          headers: body === null ? {} : { 'content-type': 'application/json' },
          body: body === null ? undefined : JSON.stringify(body),
          redirect: 'manual',
        })
        const text = await res.text()
        const ms = Date.now() - t0
        server.close()
        let json = null
        try {
          json = JSON.parse(text)
        } catch {
          /* 非 JSON 由调用方按 text 报错 */
        }
        resolvePromise({ status: res.status, json, text, ms })
      } catch (error) {
        server.close()
        rejectPromise(error)
      }
    })
  })
}

/* ① 异步提交 ──────────────────────────────────────────────────────── */
const commit = await request('/selfstudy/api/import/commit', {
  method: 'POST',
  body: { subjectId: 'math', docRole: 'notes', sourcePath: mdPath, onConflict: 'canonical' },
})
const jobId = commit.json?.jobId ?? ''
check('① POST import/commit 返回 202', commit.status === 202, `${commit.status} ${commit.ms}ms`)
// 任务 id 是 `imp_` + randomUUID 的前 12 个字符，UUID 自带连字符，所以只校验前缀与长度。
check('① 响应带 jobId', /^imp_[\w-]{12}$/.test(jobId), jobId)
check('① 响应体 status ∈ queued/running/done', ['queued', 'running', 'done'].includes(commit.json?.status), String(commit.json?.status))
check('① 提交本身不等解析（< 1000ms）', commit.ms < 1000, `${commit.ms}ms`)

/* ② 轮询到终态 ───────────────────────────────────────────────────── */
let job = null
const deadline = Date.now() + 60_000
let sawPending = false
while (Date.now() < deadline) {
  const res = await request(`/selfstudy/api/import/status?id=${encodeURIComponent(jobId)}`)
  if (res.status !== 200) {
    job = { status: `http_${res.status}`, error: res.text.slice(0, 120) }
    break
  }
  job = res.json.job
  if (job.status === 'queued' || job.status === 'running') {
    sawPending = true
    await sleep(120)
    continue
  }
  break
}
check('② GET import/status 返回 200 + job', Boolean(job?.id === jobId), job?.status ?? 'null')
check('② 任务走到 done', job?.status === 'done', job?.error ?? job?.status ?? '')
check('② 终态带 result.units', Number(job?.result?.units ?? 0) > 0, String(job?.result?.units))
check('② 快照不含内部 deps/opts', job !== null && !('deps' in job) && !('opts' in job))
// 完成标准点名了 `progress` 与 `logs`：前端靠这两样画进度条与日志面板。
check('② 快照带 progress 字段', typeof job?.progress === 'string' && job.progress !== '', String(job?.progress))
check('② 快照带 logs 数组', Array.isArray(job?.logs) && job.logs.length > 0, `${job?.logs?.length ?? 0} 条`)
void sawPending

/* ③ 参数边界 ─────────────────────────────────────────────────────── */
const noId = await request('/selfstudy/api/import/status')
check('③ 缺 id → 400', noId.status === 400, `${noId.status} ${noId.text.slice(0, 60)}`)
const unknown = await request('/selfstudy/api/import/status?id=imp_000000000000')
check('③ 未知 id → 404', unknown.status === 404, `${unknown.status} ${unknown.text.slice(0, 60)}`)

/* ④ 同步兼容分支 ─────────────────────────────────────────────────── */
const md2 = join(dir, 'notes2.md')
writeFileSync(md2, '# 乙\n\n同步分支用的第二份资料。\n', 'utf8')
const sync = await request('/selfstudy/api/import/commit', {
  method: 'POST',
  body: { subjectId: 'math', docRole: 'notes', sourcePath: md2, onConflict: 'canonical', wait: true },
})
check('④ wait:true → 200 且直接带 units', sync.status === 200 && Number(sync.json?.units ?? 0) > 0,
  `${sync.status} units=${sync.json?.units} ${sync.ms}ms`)
check('④ 同步分支不产生 jobId', sync.json?.jobId === undefined, String(sync.json?.jobId))

/* ⑤ 前置校验 ─────────────────────────────────────────────────────── */
const missing = await request('/selfstudy/api/import/commit', {
  method: 'POST',
  body: { subjectId: 'math', docRole: 'notes', sourcePath: join(dir, 'nope.pdf') },
})
check('⑤ 源文件不存在 → 400', missing.status === 400, `${missing.status} ${String(missing.json?.error ?? missing.text).slice(0, 60)}`)

const noSubject = await request('/selfstudy/api/import/commit', {
  method: 'POST',
  body: { docRole: 'notes', sourcePath: mdPath },
})
check('⑤ 缺 subjectId → 400', noSubject.status === 400, `${noSubject.status}`)

const dup = await request('/selfstudy/api/import/commit', {
  method: 'POST',
  body: { subjectId: 'math', docRole: 'notes', sourcePath: mdPath, onConflict: 'canonical' },
})
check('⑤ 重复导入 → 409', dup.status === 409, `${dup.status} ${String(dup.json?.error ?? dup.text).slice(0, 60)}`)

/* ⑥ 路由清单 ─────────────────────────────────────────────────────── */
check('⑥ HOST_ONLY_ROUTES 含 import/status', routes.HOST_ONLY_ROUTES.includes('import/status'),
  JSON.stringify(routes.HOST_ONLY_ROUTES))
check('⑥ import/status 不在 POST_ONLY_ROUTES 中', !routes.POST_ONLY_ROUTES.includes('import/status'))
check('⑥ import/commit 仍在 HOST_ONLY_ROUTES', routes.HOST_ONLY_ROUTES.includes('import/commit'))

/* 收尾：任务表是进程内存，脚本退出即清空；这里只确认没有残留 running。 */
const leftover = getImportJob(jobId)
check('⑥ 结束时任务已离队（done/error）', ['done', 'error'].includes(leftover?.status), String(leftover?.status))

console.log('─'.repeat(64))
if (fail === 0) {
  console.log(`✔ verify-import-api：${pass} 项全部通过`)
  process.exit(0)
}
console.log(`✘ verify-import-api：${fail} / ${pass + fail} 项失败`)
process.exit(1)
