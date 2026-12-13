#!/usr/bin/env node
/**
 * M2.2 异步导入任务管理器验收脚本。
 *
 * 只验任务层的调度语义，不重复验解析细节（那是 `verify-import.mjs` 的活）：
 *   ① 建任务立刻返回 jobId，且 HTTP 侧的「慢」与任务无关
 *   ② 同参数二次提交 → reused: true 且 jobId 一致
 *   ③ 两个不同 PDF 并发 → 第二个保持 queued，直到第一个结束
 *   ④ 进度日志上限 30 条
 *   ⑤ 已结束任务超过 20 个按 updatedAt 回收
 *   ⑥ 前置检查：源文件不存在 → 400；重复导入 → 409
 *   ⑦ 解析阶段没有持有 study.db 连接
 *
 * 用法：`node scripts/verify-import-jobs.mjs [--fast]`
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { openStudyDb } from '../lib/db.js'
import { ensureSubject } from '../lib/importer.js'
import {
  startImportJob, getImportJob, listImportJobs, resetImportJobs,
} from '../lib/import-jobs.js'

const FAST = process.argv.includes('--fast')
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

/** 等任务结束（或超时）。 */
async function waitJob(jobId, timeoutMs = 180_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const job = getImportJob(jobId)
    if (!job) return null
    if (job.status === 'done' || job.status === 'error') return job
    await sleep(120)
  }
  return getImportJob(jobId)
}

const dir = mkdtempSync(join(tmpdir(), 'dsh-importjobs-'))
const dataDir = join(dir, 'data')
const vaultRoot = join(dataDir, 'vault')
mkdirSync(vaultRoot, { recursive: true })
// 三个小 md：解析是毫秒级的，队列语义才跑得动。
const mdA = join(dir, 'a.md')
const mdB = join(dir, 'b.md')
const mdC = join(dir, 'c.md')
writeFileSync(mdA, '# 甲\n\n第一份资料。\n', 'utf8')
writeFileSync(mdB, '# 乙\n\n第二份资料。\n', 'utf8')
writeFileSync(mdC, '# 丙\n\n第三份资料。\n', 'utf8')

const { db } = openStudyDb(dataDir)
ensureSubject(db, 'math', '数学', '2026春')

/** 连接计数：证明解析阶段没占着库。 */
let openCount = 0
let liveCount = 0
let liveDuringParse = 0

const openVault = async () => {
  openCount += 1
  liveCount += 1
  const { db: conn } = openStudyDb(dataDir)
  let closed = false
  return {
    db: conn,
    vaultRoot,
    mineruPath: '',
    mineruHome: '',
    close: () => {
      if (closed) return
      closed = true
      liveCount -= 1
      try {
        conn.close()
      } catch {
        /* 二次关闭不值得报 */
      }
    },
  }
}

const baseOpts = (sourcePath, title) => ({
  subjectId: 'math', docRole: 'notes', sourcePath, title, pageOffset: 0, onConflict: 'canonical',
})

console.log('▶ ① 建任务立即返回')
const t0 = Date.now()
const r1 = await startImportJob(baseOpts(mdA, '甲'), { openVault })
const submitMs = Date.now() - t0
check('① startImportJob 在 1s 内返回', submitMs < 1000, `${submitMs}ms`)
check('② 返回 jobId 形如 imp_<12位>', /^imp_[0-9a-f-]{12}$/.test(r1.jobId), r1.jobId)
check('③ 首次不复用', r1.reused === false, String(r1.reused))

console.log('\n▶ ② 同参数去重')
const r2 = await startImportJob(baseOpts(mdA, '甲'), { openVault })
check('④ 二次提交 reused: true', r2.reused === true, String(r2.reused))
check('⑤ 二次提交 jobId 一致', r2.jobId === r1.jobId, `${r1.jobId} vs ${r2.jobId}`)

console.log('\n▶ ③ 并发串行')
// 一个故意慢的 openVault，把第一个任务钉在 running 上，好观察第二个的 queued。
let slowGate = null
const slowOpenVault = async () => {
  const ctx = await openVault()
  if (slowGate) await slowGate
  return ctx
}
slowGate = sleep(600)
const j1 = await startImportJob(baseOpts(mdB, '乙'), { openVault: slowOpenVault })
const j2 = await startImportJob(baseOpts(mdC, '丙'), { openVault: slowOpenVault })
const snap2 = getImportJob(j2.jobId)
check('⑥ 第二个任务是 queued', snap2.status === 'queued', snap2.status)
check('⑦ 第一个任务是 running', getImportJob(j1.jobId).status === 'running', getImportJob(j1.jobId).status)
slowGate = null

const doneB = await waitJob(j1.jobId)
const doneC = await waitJob(j2.jobId)
check('⑧ 两个任务都完成', doneB.status === 'done' && doneC.status === 'done', `${doneB.status}/${doneC.status}`)
check('⑨ 串行：丙的 startedAt 不早于乙的结束',
  doneC.startedAt >= doneB.startedAt + doneB.elapsedMs - 200,
  `B start=${doneB.startedAt} elapsed=${doneB.elapsedMs} C start=${doneC.startedAt}`)

console.log('\n▶ ④ 日志上限')
const longLog = getImportJob(j1.jobId)
check('⑩ 日志 ≤ 30 条', longLog.logs.length <= 30, `${longLog.logs.length} 条`)
check('⑪ 结果里带 resourceId', typeof longLog.result?.resourceId === 'string', String(longLog.result?.resourceId))

console.log('\n▶ ⑤ 前置检查')
let missingStatus = 0
try {
  await startImportJob(baseOpts(join(dir, 'nope.md'), '缺失'), { openVault })
} catch (error) {
  missingStatus = error.statusCode ?? 0
}
check('⑫ 源文件不存在 → statusCode 400', missingStatus === 400, String(missingStatus))

let dupStatus = 0
let dupCode = ''
try {
  await startImportJob(baseOpts(mdA, '甲改名'), { openVault })
} catch (error) {
  dupStatus = error.statusCode ?? 0
  dupCode = String(error.code ?? '')
}
check('⑬ 重复导入 → statusCode 409', dupStatus === 409, `${dupStatus}/${dupCode}`)
check('⑭ 重复导入 errorCode = DUPLICATE_IMPORT', dupCode === 'DUPLICATE_IMPORT', dupCode)

console.log('\n▶ ⑥ 解析期不持连接')
resetImportJobs()
liveDuringParse = 0
const probe = setInterval(() => {
  liveDuringParse = Math.max(liveDuringParse, liveCount)
}, 20)
const mdD = join(dir, 'd.md')
writeFileSync(mdD, '# 丁\n\n第四份资料。\n', 'utf8')
const j3 = await startImportJob(baseOpts(mdD, '丁'), { openVault: openVault })
const doneD = await waitJob(j3.jobId)
clearInterval(probe)
check('⑮ 任务成功', doneD.status === 'done', `${doneD.status}/${doneD.error ?? ''}`)
// 同一时刻最多允许 1 个连接：说明连开三段的连接不重叠，解析段真的关掉了。
check('⑯ 同时存活连接数始终 ≤ 1', liveDuringParse <= 1, `峰值 ${liveDuringParse}`)
check('⑰ 至少开了 2 次连接（校验段 + 落盘段）', openCount >= 2, `${openCount} 次`)

console.log('\n▶ ⑦ 内存回收')
resetImportJobs()
const many = []
for (let i = 0; i < 24; i += 1) {
  const p = join(dir, `many-${i}.md`)
  writeFileSync(p, `# 批量 ${i}\n\n用于验证内存回收。\n`, 'utf8')
  many.push(await startImportJob(baseOpts(p, `批量${i}`), { openVault }))
}
for (const m of many) await waitJob(m.jobId)
const alive = listImportJobs()
check('⑱ 已结束任务数 ≤ 20', alive.length <= 20, `${alive.length} 个`)

db.close()
rmSync(dir, { recursive: true, force: true })

console.log('\n' + '─'.repeat(64))
if (fail === 0) {
  console.log(`全绿：${pass}/${pass} 项通过`)
  process.exit(0)
}
console.log(`失败：${fail} 项未通过（通过 ${pass} 项）`)
process.exit(1)
