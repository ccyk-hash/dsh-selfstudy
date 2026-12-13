#!/usr/bin/env node
/**
 * T4 真实端到端：拿 40 页扫描版 PDF 打真 MinerU，验收「提交立刻 202、轮询出进度」。
 *
 * 与 `verify-import-api.mjs` 的分工：那个用 md 夹具验 HTTP 契约（快、进 CI），
 * 这个用真扫描件验「分钟级解析不再绑住 HTTP」（慢、只在本机跑）。
 *
 * 用法：`node scripts/verify-import-e2e.mjs [--pdf <path>] [--timeout <秒>]`
 */

import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')

const argOf = (flag, fallback) => {
  const i = process.argv.indexOf(flag)
  return i !== -1 && process.argv[i + 1] ? process.argv[i + 1] : fallback
}

const pdfPath = resolve(argOf('--pdf', join(ROOT, 'fixtures', 'textbook-scan-40p.pdf')))
const budgetSec = Number(argOf('--timeout', '1800'))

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

// 真 MinerU 的位置从**当前生效的**指针文件里读，别在这里另写一份。
const LIVE_CONFIG = process.env.DSH_STUDY_CONFIG ?? join(process.env.USERPROFILE ?? '', '.dsh', 'dsh-study', 'config.json')
const live = JSON.parse((await import('node:fs')).readFileSync(LIVE_CONFIG, 'utf8'))
const mineruPath = String(live.mineruPath ?? '')
const mineruHome = String(live.mineruHome ?? process.env.MINERU_HOME ?? '')
if (mineruPath === '') {
  console.error(`✘ 指针文件没有 mineruPath：${LIVE_CONFIG}`)
  process.exit(1)
}

/* 隔离的 dataDir：真解析但不动用户的库。 */
const dir = mkdtempSync(join(tmpdir(), 'dsh-e2e-'))
const dataDir = join(dir, 'data')
mkdirSync(join(dataDir, 'vault'), { recursive: true })
const configPath = join(dir, 'config.json')
writeFileSync(configPath, JSON.stringify({ dataDir, mineruPath, mineruHome }), 'utf8')
process.env.DSH_STUDY_CONFIG = configPath

const { openStudyDb } = await import(pathToFileURL(join(ROOT, 'lib/db.js')).href)
const { ensureSubject } = await import(pathToFileURL(join(ROOT, 'lib/importer.js')).href)
const { apply } = await import(pathToFileURL(join(ROOT, 'lib/index.js')).href)

{
  const { db } = openStudyDb(dataDir)
  ensureSubject(db, 'math', '数学', '2026春')
  db.close()
}

const captured = { route: null }
const scope = {
  effects: [],
  webServer: { register(r) { captured.route = r; return () => {} } },
  connection: { requestRejection: () => undefined },
  effect() { return () => {} },
  logger: { info: () => {}, warn: () => {} },
  get: (n) => (n === 'webServer' ? scope.webServer : undefined),
}
apply({ inject: (d, cb) => (typeof cb === 'function' ? cb(scope) : undefined), logger: scope.logger })
const route = captured.route

// fetch（undici）按规范封了一批「bad port」，其中 5060/5061、6566、6665-6669、
// 6679、6697 都落在 Windows 的临时端口区间（49152-65535）里。这个脚本每次请求
// 都临时 listen(0)，跑到第几十次就可能正好撞上这些端口，fetch 直接抛
// `TypeError: fetch failed / cause: Error: bad port`，与被测代码毫无关系。
// 实测在扫描件 E2E 轮询到第 149s 时命中过。所以拿端口时要主动避开这张表。
const BAD_PORTS = new Set([1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79,
  87, 95, 101, 102, 103, 104, 109, 110, 111, 113, 115, 117, 119, 123, 135, 137, 139, 143, 161, 179,
  389, 427, 465, 512, 513, 514, 515, 526, 530, 531, 532, 540, 548, 554, 556, 563, 587, 601, 636, 989,
  990, 993, 995, 1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566, 6679, 6697, 10080])
for (let p = 6665; p <= 6669; p += 1) BAD_PORTS.add(p)

function request(path, { method = 'GET', body = null, attempt = 0 } = {}) {
  return new Promise((resolvePromise, rejectPromise) => {
    const server = createServer((req, res) => {
      Promise.resolve(route.handler(req, res)).catch((e) => {
        if (!res.headersSent) { res.statusCode = 500 }
        res.end(String(e?.message ?? e))
      })
    })
    server.on('error', rejectPromise)
    const listen = () => server.listen(0, '127.0.0.1', async () => {
      const { port } = server.address()
      if (BAD_PORTS.has(port) && attempt < 8) {
        // 撞到 fetch 黑名单端口：换一个，不拿它发请求。
        server.close(() => resolvePromise(request(path, { method, body, attempt: attempt + 1 })))
        return
      }
      const t0 = Date.now()
      try {
        const res = await fetch(`http://127.0.0.1:${port}${path}`, {
          method,
          headers: body === null ? {} : { 'content-type': 'application/json' },
          body: body === null ? undefined : JSON.stringify(body),
        })
        const text = await res.text()
        server.close()
        let json = null
        try { json = JSON.parse(text) } catch { /* 非 JSON */ }
        resolvePromise({ status: res.status, json, text, ms: Date.now() - t0 })
      } catch (error) {
        server.close()
        // 极小概率：listen 时端口还没进黑名单，但请求期间系统复用给它了。
        if (/bad port/i.test(String(error?.cause?.message ?? error?.message ?? '')) && attempt < 8) {
          resolvePromise(request(path, { method, body, attempt: attempt + 1 }))
          return
        }
        rejectPromise(error)
      }
    })
    listen()
  })
}

console.log(`  夹  具：${pdfPath}`)
console.log(`  MinerU：${mineruPath}`)
console.log(`  预算  ：${budgetSec}s`)

const commit = await request('/selfstudy/api/import/commit', {
  method: 'POST',
  body: { subjectId: 'math', docRole: 'textbook', sourcePath: pdfPath, onConflict: 'canonical', title: '扫描件E2E' },
})
check('① 提交立刻返回 202', commit.status === 202, `${commit.status} ${commit.ms}ms`)
check('① 响应耗时 < 1000ms', commit.ms < 1000, `${commit.ms}ms`)
const jobId = commit.json?.jobId ?? ''
check('① 带 jobId', jobId !== '', jobId)

/* ② 轮询：必须看到 queued/running 的中间态（证明解析确实发生在 HTTP 之外），
      并且能读到 progress / logs 的变化。 */
const seenStages = new Set()
const seenStatus = new Set()
const seenProgress = new Set()
let logsPeak = 0
let job = null
const deadline = Date.now() + budgetSec * 1000
let lastBeat = Date.now()
while (Date.now() < deadline) {
  const res = await request(`/selfstudy/api/import/status?id=${encodeURIComponent(jobId)}`)
  if (res.status !== 200) {
    job = { status: `http_${res.status}`, error: res.text.slice(0, 160) }
    break
  }
  job = res.json.job
  seenStages.add(job.stage)
  seenStatus.add(job.status)
  if (job.progress) seenProgress.add(job.progress)
  logsPeak = Math.max(logsPeak, job.logs?.length ?? 0)
  if (job.status === 'done' || job.status === 'error') break
  if (Date.now() - lastBeat > 10_000) {
    lastBeat = Date.now()
    console.log(`    … ${job.status}/${job.stage} · ${job.progress} · ${Math.round(job.elapsedMs / 1000)}s`)
  }
  await sleep(700)
}

check('② 轮询到终态', job?.status === 'done', `${job?.status} ${job?.error ?? ''}`)
// stage 是解析器的内部阶段（probe / mineru / write），不是 http 状态；
// 这里要证明的是「轮询确实看到过任务在跑」，所以看 status。
check('② 轮询期间 status 出现过 running', seenStatus.has('running'), [...seenStatus].join(','))
// 中间阶段取决于来源：扫描版是 probe→mineru→write，文字层是 probe→text→write。
// 统一断言「至少观测到一个既不是排队也不是终态的 stage」。
const MID = [...seenStages].filter((s) => !['queued', 'done', 'error'].includes(s))
check('② 轮询期间观测到中间 stage', MID.length > 0, [...seenStages].join(','))
check('② progress 至少变过 3 次', seenProgress.size >= 3, `${seenProgress.size} 种：${[...seenProgress].slice(0, 6).join(' | ')}`)
check('② 日志有积累', logsPeak >= 3, `${logsPeak} 条`)
check('② 落盘出单元', Number(job?.result?.units ?? 0) > 0, `units=${job?.result?.units}`)
check('② sourceFormat 走 MinerU', job?.result?.sourceFormat === 'pdf_mineru', String(job?.result?.sourceFormat))
check('② 解析耗时确实是分钟级（≥10s，证明同步必爆）', Number(job?.elapsedMs ?? 0) >= 10_000, `${Math.round(Number(job?.elapsedMs ?? 0) / 1000)}s`)

console.log('─'.repeat(64))
if (fail === 0) {
  console.log(`✔ verify-import-e2e：${pass} 项全部通过`)
  process.exit(0)
}
console.log(`✘ verify-import-e2e：${fail} / ${pass + fail} 项失败`)
process.exit(1)
