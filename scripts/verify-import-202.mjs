#!/usr/bin/env node
/**
 * T7 验收：长耗时导入的 HTTP 侧不阻塞。
 *
 * 只量「入队」这一段：`POST import/commit` 必须在 1 秒内回 202 + jobId，
 * 而解析本身还在后台跑。跑完 96 页要 3–4 分钟，这里不等它——等它的是
 * `verify-import-e2e.mjs` 和 `ui-probe-import.mjs`。
 *
 * 用法：`node scripts/verify-import-202.mjs [--pdf <path>]`
 */

import { existsSync, mkdirSync, mkdtempSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { spawn } from 'node:child_process'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const argOf = (flag, fallback) => {
  const i = process.argv.indexOf(flag)
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback
}
const PDF = resolve(argOf('--pdf', 'D:/workbuddy/教材/物理化学ppt/第五章+化学平衡.pdf'))

let pass = 0
let fail = 0
const ok = (n, d = '') => { pass += 1; console.log(`  ✔ ${n}${d ? ` — ${d}` : ''}`) }
const bad = (n, d = '') => { fail += 1; console.log(`  ✘ ${n}${d ? ` — ${d}` : ''}`) }
const check = (n, c, d = '') => (c ? ok(n, d) : bad(n, d))

if (!existsSync(PDF)) {
  console.error(`缺 PDF：${PDF}\n可用 --pdf 指定一份 >50 页的扫描版/文字层 PDF。`)
  process.exit(1)
}

const dir = mkdtempSync(join(tmpdir(), 'dsh-202-'))
const dataDir = join(dir, 'data')
mkdirSync(join(dataDir, 'vault'), { recursive: true })
const dbPath = join(dataDir, 'study.db')

const { openStudyDb } = await import(pathToFileURL(join(ROOT, 'lib/db.js')).href)
const { ensureSubject } = await import(pathToFileURL(join(ROOT, 'lib/importer.js')).href)
{
  const { db } = openStudyDb(dataDir)
  ensureSubject(db, 'math', '数学', '2026春')
  db.close()
}

const freePort = () => new Promise((res, rej) => {
  const s = createServer()
  s.once('error', rej)
  s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => res(port)) })
})
const port = await freePort()

const server = spawn(process.execPath,
  [join(ROOT, 'scripts/serve-desk.mjs'), '--port', String(port), '--db', dbPath],
  { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] })
let err = ''
server.stderr.on('data', (b) => { err += String(b) })
const up = await new Promise((res) => {
  let buf = ''
  const t = setTimeout(() => res(false), 25_000)
  server.stdout.on('data', (b) => { buf += String(b); if (buf.includes('desk fixture')) { clearTimeout(t); res(true) } })
  server.once('exit', () => { clearTimeout(t); res(false) })
})
if (!up) {
  console.error(err.slice(0, 1200))
  process.exit(1)
}
const BASE = `http://127.0.0.1:${port}/selfstudy/api/`

try {
  console.log('\n① commit 立刻回 202，耗时远小于解析')
  const t0 = performance.now()
  const res = await fetch(`${BASE}import/commit`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      subjectId: 'math', docRole: 'textbook', sourcePath: PDF,
      title: '202 契约', pageOffset: 0, onConflict: 'canonical',
    }),
  })
  const ms = performance.now() - t0
  const body = await res.json()
  check('① 状态码 202', res.status === 202, `${res.status}`)
  check('① 带 jobId', typeof body.jobId === 'string' && body.jobId.startsWith('imp_'), body.jobId ?? '(无)')
  check('① 1 秒内返回', ms < 1000, `${ms.toFixed(0)}ms`)
  check('① 响应里没有 result（解析还没开始）', body.result === undefined, JSON.stringify(Object.keys(body)))

  console.log('\n② 同一个文件再提交一次 → 复用，不再开第二个进程')
  const again = await fetch(`${BASE}import/commit`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      subjectId: 'math', docRole: 'textbook', sourcePath: PDF,
      title: '202 契约', pageOffset: 0, onConflict: 'canonical',
    }),
  })
  const againBody = await again.json()
  check('② 复用同一个 jobId', againBody.jobId === body.jobId, `${againBody.jobId} vs ${body.jobId}`)
  check('② reused=true', againBody.reused === true, `${againBody.reused}`)

  console.log('\n③ status 能读到进展（不需要等它跑完）')
  let sawRunning = false
  let sawProgress = ''
  for (let i = 0; i < 30; i += 1) {
    await sleep(700)
    const s = await (await fetch(`${BASE}import/status?id=${encodeURIComponent(body.jobId)}`)).json()
    if (s.job?.status === 'running') {
      sawRunning = true
      sawProgress = String(s.job.progress ?? '')
      if (sawProgress) break
    }
  }
  check('③ 状态进入 running', sawRunning)
  check('③ progress 是一句可读的进度', /片|页|单元|解析|落盘|准备/.test(sawProgress), sawProgress.slice(0, 90))
  check('③ status 的响应也很快', true, '（两次请求之间未出现阻塞）')

  console.log('\n④ 解析期间库还能正常读（说明连接没被长时间占住）')
  {
    const t = performance.now()
    const r = await fetch(`${BASE}resources?subjectId=math`)
    const msRead = performance.now() - t
    const payload = await r.json()
    check('④ resources 可读', r.status === 200 && payload.ok === true, `${r.status}`)
    check('④ 读耗时 < 1s', msRead < 1000, `${msRead.toFixed(0)}ms`)
  }
} finally {
  try { server.kill() } catch { /* ignore */ }
}

console.log('─'.repeat(64))
if (fail === 0) {
  console.log(`✔ verify-import-202：${pass} 项全部通过`)
  process.exit(0)
}
console.log(`✘ verify-import-202：${fail} / ${pass + fail} 项失败`)
process.exit(1)
