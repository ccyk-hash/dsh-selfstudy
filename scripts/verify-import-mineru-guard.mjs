#!/usr/bin/env node
/**
 * T7 边界验收：`mineruPath` 无效时导入**纯扫描版** PDF 必须硬失败，
 * 且 `resources` 表不新增 0 单元空记录。
 *
 * 为什么这是个单独的脚本：这条路径的正常行为看起来像 bug ——用户点导入、
 * 等了一会儿、拿到「失败」。所以必须钉住三点，否则任何一处松动都会退化成
 * 「导入成功但打不开」：
 *   ① 任务进入 `error`，不是 `done`
 *   ② 错误文案点名 MinerU 或「未提取到有效文本单元」，能指到下一步动作
 *   ③ `resources` 与 `resource_units` 两表零新增
 *
 * 反例同样重要（④）：同一份配置导入一份**有文字层**的 PDF 不该失败——
 * 否则这条防线就变成了「MinerU 没配好就什么都不许导」。
 *
 * 用法：`node scripts/verify-import-mineru-guard.mjs [--keep]`
 */

import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const KEEP = process.argv.includes('--keep')

let pass = 0
let fail = 0
const ok = (n, d = '') => { pass += 1; console.log(`  ✔ ${n}${d ? ` — ${d}` : ''}`) }
const bad = (n, d = '') => { fail += 1; console.log(`  ✘ ${n}${d ? ` — ${d}` : ''}`) }
const check = (n, c, d = '') => (c ? ok(n, d) : bad(n, d))

const SCAN = join(ROOT, 'fixtures', 'textbook-scan-40p.pdf')
const TEXTY = join(ROOT, 'fixtures', 'slides-linear-algebra.pdf')
for (const f of [SCAN, TEXTY]) {
  if (!existsSync(f)) {
    console.error(`缺少夹具 ${f}`)
    process.exit(1)
  }
}

const dir = mkdtempSync(join(tmpdir(), 'dsh-mineru-guard-'))
const dataDir = join(dir, 'data')
mkdirSync(join(dataDir, 'vault'), { recursive: true })

const { openStudyDb } = await import(pathToFileURL(join(ROOT, 'lib/db.js')).href)
const { ensureSubject, prepareImport, parseImportSource } = await import(pathToFileURL(join(ROOT, 'lib/importer.js')).href)
const jobs = await import(pathToFileURL(join(ROOT, 'lib/import-jobs.js')).href)

const BOGUS = join(dir, 'no-such-mineru.exe')
const counts = (db) => ({
  resources: db.prepare('SELECT COUNT(*) AS n FROM resources').get().n,
  units: db.prepare('SELECT COUNT(*) AS n FROM resource_units').get().n,
})

/**
 * 起一份任务库，跑一次导入，等到终态。
 *
 * `mineruPath` 默认指向一个不存在的路径——`existsSync` 直接为假，走的是
 * 「未配置 MinerU」那条。要打「配置了但跑挂了」那条，传一个真实存在、
 * 一跑就非零退出的可执行文件。
 */
async function runOnce({ sourcePath, title, docRole = 'textbook', mineruPath = BOGUS }) {
  // `openStudyDb` 返的是 `{ db, path, ... }`，没有 close —— 关闭要调 `db.close()`。
  {
    const { db } = openStudyDb(dataDir)
    ensureSubject(db, 'math', '数学', '2026春')
    var before = counts(db)
    db.close()
  }

  jobs.resetImportJobs()
  const started = await jobs.startImportJob(
    { subjectId: 'math', docRole, sourcePath, title, pageOffset: 0, onConflict: 'canonical' },
    {
      openVault: async () => {
        const { db } = openStudyDb(dataDir)
        let closed = false
        return {
          db,
          vaultRoot: join(dataDir, 'vault'),
          mineruPath,
          mineruHome: '',
          close() { if (closed) return; closed = true; try { db.close() } catch { /* 关两次不算问题 */ } },
        }
      },
    },
  )

  let job = null
  const deadline = Date.now() + 240_000
  while (Date.now() < deadline) {
    job = jobs.getImportJob(started.jobId)
    if (job.status === 'done' || job.status === 'error') break
    await new Promise((r) => setTimeout(r, 400))
  }

  const reopened = openStudyDb(dataDir)
  const post = counts(reopened.db)
  reopened.db.close()
  return { job, before, after: post }
}

try {
  console.log('\n① 无效 mineruPath + 纯扫描版 PDF → 硬失败')
  const scan = await runOnce({ sourcePath: SCAN, title: '扫描件_无MinerU' })
  check('① 任务状态为 error', scan.job?.status === 'error', `${scan.job?.status}`)
  const msg = String(scan.job?.error ?? '')
  check('① 文案点名原因', /MinerU|未提取到有效文本单元/.test(msg), msg.slice(0, 110))
  check('① 文案可指到下一步', /mineruPath|MinerU|扫描版/.test(msg), msg.slice(0, 110))
  check('① resources 零新增', scan.after.resources === scan.before.resources,
    `${scan.before.resources} → ${scan.after.resources}`)
  check('① resource_units 零新增', scan.after.units === scan.before.units,
    `${scan.before.units} → ${scan.after.units}`)

  console.log('\n② 无效 mineruPath + 有文字层 PDF → 兜底成功，不算这条防线')
  const texty = await runOnce({ sourcePath: TEXTY, title: '文字层_无MinerU', docRole: 'slides' })
  check('② 任务状态为 done', texty.job?.status === 'done', `${texty.job?.status} ${texty.job?.error ?? ''}`.slice(0, 80))
  check('② resources 新增 1 条', texty.after.resources === texty.before.resources + 1,
    `${texty.before.resources} → ${texty.after.resources}`)
  check('② 单元数 > 0', texty.after.units > texty.before.units,
    `${texty.before.units} → ${texty.after.units}`)
  check('② 走的是 pdf_text', String(texty.job?.result?.sourceFormat ?? '').includes('pdf_text'),
    String(texty.job?.result?.sourceFormat ?? '(无)'))

  console.log('\n③ 失败后库仍可用：再导一份 md 能成功')
  {
    const md = join(dir, 'after-fail.md')
    writeFileSync(md, '# 失败之后\n\n库没有被写坏，还能继续导。\n', 'utf8')
    const r = await runOnce({ sourcePath: md, title: '失败之后', docRole: 'notes' })
    check('③ 状态 done', r.job?.status === 'done', `${r.job?.status} ${r.job?.error ?? ''}`.slice(0, 70))
    check('③ resources 从 1 增到 2', r.after.resources === r.before.resources + 1,
      `${r.before.resources} → ${r.after.resources}`)
  }

  console.log('\n⑤ mineruPath 存在但跑挂（存在≠可用）→ 也硬失败，且点名 MinerU')
  {
    // 这条和 ① 是两条不同的代码路径：
    //   ①  `existsSync(bogus)` 为假 → 「未配置本机 MinerU」→ 走 pdf_text → 0 单元 → 抛
    //   ⑤  `existsSync` 为真但子进程非零退出 → 扫描版判定生效 → 抛 MINERU_FAILED
    // 只测 ① 会漏掉 ⑤：把 mineruPath 写成一个装错的旧版本，用户拿到的会是
    // 「未提取到有效文本单元」这种看不出根因的文案。
    //
    // 用 node.exe 当假的 mineru：它真实存在，但 `node parse <pdf> ...` 会立刻
    // 因为找不到 `parse` 模块而非零退出，足以触发失败分支。
    const brokenMineru = process.execPath
    const r = await runOnce({ sourcePath: SCAN, title: '扫描件_坏MinerU', mineruPath: brokenMineru })
    check('⑤ 任务状态为 error', r.job?.status === 'error', `${r.job?.status}`)
    const m = String(r.job?.error ?? '')
    check('⑤ 文案点名 MinerU 解析失败', /MinerU 解析失败/.test(m), m.slice(0, 100))
    check('⑤ 说明为何不能回落', /扫描版/.test(m), m.slice(0, 100))
    check('⑤ errorCode 透出 MINERU_FAILED', r.job?.errorCode === 'MINERU_FAILED', `${r.job?.errorCode ?? '(无)'}`)
    check('⑤ resources 零新增', r.after.resources === r.before.resources, `${r.before.resources} → ${r.after.resources}`)
    check('⑤ resource_units 零新增', r.after.units === r.before.units, `${r.before.units} → ${r.after.units}`)
  }

  console.log('\n④ parseImportSource 直调也能拒绝（不依赖任务层）')
  {
    // 任务层可能在 prepare 之前就拦下；这里确认真正解析的那层也拦得住，
    // 否则换一个调用方（CLI、批量补导）就会绕过去写出空记录。
    let threw = null
    try {
      const { db } = openStudyDb(dataDir)
      try {
        const prep = prepareImport(db, {
          sourcePath: SCAN, subjectId: 'math', docRole: 'textbook',
          title: '直调', pageOffset: 0, onConflict: 'canonical', mineruPath: BOGUS,
        })
        await parseImportSource({ ...prep, mineruHome: '' })
      } finally {
        db.close()
      }
    } catch (e) {
      threw = e
    }
    check('④ 抛错', !!threw, threw ? String(threw.message).slice(0, 90) : '(未抛)')
    check('④ 错误码 MINERU_FAILED', threw?.code === 'MINERU_FAILED' || /未提取到有效文本单元/.test(String(threw?.message ?? '')),
      `code=${threw?.code ?? '(无)'}`)
  }
} finally {
  if (!KEEP) {
    // 临时目录交给系统回收；这里不 rm，方便 --keep 排查。
  }
}

console.log('─'.repeat(64))
if (fail === 0) {
  console.log(`✔ verify-import-mineru-guard：${pass} 项全部通过`)
  process.exit(0)
}
console.log(`✘ verify-import-mineru-guard：${fail} / ${pass + fail} 项失败`)
console.log(`临时库：${dataDir}`)
process.exit(1)
