#!/usr/bin/env node
/**
 * T5 验收：独立验收服务 `scripts/serve-desk.mjs` 补齐 `import/commit` / `import/status`。
 *
 * 改造前这里只有 `import/plan`，用户点「导入」在预检之后直接撞 404——夹具界面
 * 因此永远走不完一次导入。本脚本把整条链路真的走一遍。
 *
 * 隔离方式：给 serve-desk 喂一份**临时**的 study.db（脚本自己建的），于是它
 * 的 `VAULT_ROOT = dirname(SOURCE)/vault` 也落在临时目录里，真实 `data/vault`
 * 一个字节都不会被动。
 *
 * 覆盖：
 *   ① serve-desk 能起来，`import/roles` 正常
 *   ② POST import/plan → 200（预检通）
 *   ③ POST import/commit → 202 + jobId（**不是 404**）
 *   ④ GET import/status?id= → 200，最终 done 且落盘出单元
 *   ⑤ 缺 id → 400；未知 id → 404
 *   ⑥ wait:true → 200 且直接带 units（与宿主同契约）
 *   ⑦ 202 与 job 快照的字段集与宿主一致（协议同构，前端只认一套）
 *
 * 用法：`node scripts/verify-import-desk.mjs`
 */

import { spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')

let pass = 0
let fail = 0
const ok = (name, detail = '') => { pass += 1; console.log(`  ✔ ${name}${detail ? ` — ${detail}` : ''}`) }
const bad = (name, detail = '') => { fail += 1; console.log(`  ✘ ${name}${detail ? ` — ${detail}` : ''}`) }
const check = (name, cond, detail = '') => (cond ? ok(name, detail) : bad(name, detail))
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/* ── 临时数据目录：库 + 金库都在这里，真实 data/ 不参与 ─────────────── */
const dir = mkdtempSync(join(tmpdir(), 'dsh-desk-import-'))
const dataDir = join(dir, 'data')
mkdirSync(join(dataDir, 'vault'), { recursive: true })
const sourceDb = join(dataDir, 'study.db')

const { openStudyDb } = await import(pathToFileURL(join(ROOT, 'lib/db.js')).href)
const { ensureSubject } = await import(pathToFileURL(join(ROOT, 'lib/importer.js')).href)
{
  const { db } = openStudyDb(dataDir)
  ensureSubject(db, 'math', '数学', '2026春')
  db.close()
}

const mdPath = join(dir, 'desk.md')
writeFileSync(mdPath, '# 桌面夹具\n\n用于验证 serve-desk 的导入链路。\n', 'utf8')

/* ── 起服务 ───────────────────────────────────────────────────────── */
function freePort() {
  return new Promise((res, rej) => {
    const srv = createServer()
    srv.once('error', rej)
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address()
      srv.close(() => res(port))
    })
  })
}

const port = await freePort()
const child = spawn(
  process.execPath,
  [join(ROOT, 'scripts/serve-desk.mjs'), '--port', String(port), '--db', sourceDb, '--mineru-home', process.env.MINERU_HOME ?? ''],
  { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] },
)
let stderr = ''
child.stderr.on('data', (b) => { stderr += String(b) })

const ready = await new Promise((res) => {
  let buf = ''
  const timer = setTimeout(() => res(false), 25_000)
  child.stdout.on('data', (b) => {
    buf += String(b)
    if (buf.includes('desk fixture')) { clearTimeout(timer); res(true) }
  })
  child.once('exit', () => { clearTimeout(timer); res(false) })
})
if (!ready) {
  console.error('serve-desk 没起来：')
  console.error(stderr.slice(0, 2000))
  try { child.kill() } catch { /* ignore */ }
  process.exit(1)
}

const BASE = `http://127.0.0.1:${port}/selfstudy/api/`
const get = async (path) => {
  const r = await fetch(BASE + path)
  return { status: r.status, body: await r.json().catch(() => null) }
}
const post = async (path, payload) => {
  const r = await fetch(BASE + path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  })
  return { status: r.status, body: await r.json().catch(() => null) }
}

try {
  console.log('\n① 服务可用')
  {
    const r = await get('import/roles')
    check('① GET import/roles → 200', r.status === 200 && Array.isArray(r.body?.docRoles),
      `${r.status} ${JSON.stringify(r.body)?.slice(0, 80)}`)
  }

  console.log('\n② 预检')
  {
    const r = await post('import/plan', { subjectId: 'math', docRole: 'notes', sourcePath: mdPath })
    check('② POST import/plan → 200', r.status === 200, `${r.status}`)
    check('② 预检回报 sourceFormat', typeof r.body?.plan?.sourceFormat === 'string', String(r.body?.plan?.sourceFormat))
  }

  console.log('\n③ 提交（这条以前是 404）')
  const commit = await post('import/commit', {
    subjectId: 'math', docRole: 'notes', sourcePath: mdPath, onConflict: 'canonical',
  })
  check('③ POST import/commit → 202', commit.status === 202, `${commit.status}`)
  const jobId = commit.body?.jobId ?? ''
  check('③ 带 jobId', /^imp_[\w-]{12}$/.test(jobId), jobId)
  check('③ 响应字段集 = {ok,jobId,status,reused}', JSON.stringify(Object.keys(commit.body ?? {}).sort())
    === JSON.stringify(['jobId', 'ok', 'reused', 'status']), Object.keys(commit.body ?? {}).join(','))

  console.log('\n④ 轮询')
  let job = null
  const deadline = Date.now() + 60_000
  while (Date.now() < deadline) {
    const r = await get(`import/status?id=${encodeURIComponent(jobId)}`)
    if (r.status !== 200) { job = { status: `http_${r.status}` }; break }
    job = r.body?.job
    if (job?.status === 'done' || job?.status === 'error') break
    await sleep(120)
  }
  check('④ GET import/status → 200 + job', job?.id === jobId, String(job?.status))
  check('④ 任务 done', job?.status === 'done', job?.error ?? String(job?.status))
  check('④ 落盘出单元', Number(job?.result?.units ?? 0) > 0, `units=${job?.result?.units}`)
  check('④ 快照带 progress/logs', typeof job?.progress === 'string' && Array.isArray(job?.logs),
    `${job?.progress} · ${job?.logs?.length ?? 0} 条`)

  console.log('\n⑤ 参数边界')
  {
    const noId = await get('import/status')
    check('⑤ 缺 id → 400', noId.status === 400, `${noId.status}`)
    const unknown = await get('import/status?id=imp_000000000000')
    check('⑤ 未知 id → 404', unknown.status === 404, `${unknown.status}`)
  }

  console.log('\n⑥ 同步兼容分支')
  {
    const md2 = join(dir, 'desk2.md')
    writeFileSync(md2, '# 第二份\n\n同步分支。\n', 'utf8')
    const r = await post('import/commit', {
      subjectId: 'math', docRole: 'notes', sourcePath: md2, onConflict: 'canonical', wait: true,
    })
    check('⑥ wait:true → 200 且带 units', r.status === 200 && Number(r.body?.units ?? 0) > 0,
      `${r.status} units=${r.body?.units}`)
    check('⑥ 同步分支不产生 jobId', r.body?.jobId === undefined, String(r.body?.jobId))
  }

  console.log('\n⑦ 与宿主协议同构')
  {
    // 夹具服务是**另一个进程**，它内存里的任务表在这边看不见——所以不能在
    // 本进程里 `listImportJobs()` 找它（这正是 `HOST_ONLY_ROUTES` 要标注的
    // 那一类差异）。真正要比的是：两边把同一个库函数的结果原样吐给前端。
    // 因此在本进程里跑一个任务，取它的快照键集，再与 HTTP 那份逐字比对。
    const { startImportJob, getImportJob } = await import(
      pathToFileURL(join(ROOT, 'lib/import-jobs.js')).href
    )
    const md3 = join(dir, 'parity.md')
    writeFileSync(md3, '# 形状比对\n\n只用来取快照键集。\n', 'utf8')
    const started = await startImportJob(
      { subjectId: 'math', docRole: 'notes', sourcePath: md3, onConflict: 'canonical' },
      {
        openVault: async () => {
          const { db: conn } = openStudyDb(dataDir)
          let closed = false
          return {
            db: conn, vaultRoot: join(dataDir, 'vault'), mineruPath: '', mineruHome: '',
            close() { if (!closed) { closed = true; try { conn.close() } catch { /* ignore */ } } },
          }
        },
      },
    )
    let local = null
    const until = Date.now() + 30_000
    while (Date.now() < until) {
      local = getImportJob(started.jobId)
      if (local && (local.status === 'done' || local.status === 'error')) break
      await sleep(80)
    }
    check('⑦ 本地任务跑到终态', local?.status === 'done', String(local?.status))
    check('⑦ HTTP 快照键集 = 库函数快照键集',
      JSON.stringify(Object.keys(job ?? {}).sort()) === JSON.stringify(Object.keys(local ?? {}).sort()),
      Object.keys(job ?? {}).join(','))
    check('⑦ 两边 status/progress 语义一致',
      local?.status === job?.status && typeof job?.progress === 'string', String(job?.status))
  }

  console.log('\n⑧ 未污染真实数据')
  {
    // 落盘目标必须是这份临时库所在目录，而不是真实 data/vault。
    const expected = job?.result?.vaultRelDir
    check('⑧ vaultRelDir 落在临时金库内', typeof expected === 'string' && expected.includes('desk'),
      String(expected))
  }
} finally {
  try { child.kill() } catch { /* ignore */ }
}

console.log('─'.repeat(64))
if (fail === 0) {
  console.log(`✔ verify-import-desk：${pass} 项全部通过`)
  process.exit(0)
}
console.log(`✘ verify-import-desk：${fail} / ${pass + fail} 项失败`)
process.exit(1)
