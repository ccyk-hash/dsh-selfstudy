#!/usr/bin/env node
/**
 * M2.2/T3 验收：`resolveDataDir` 的 `mineruHome` 读取与全链路透传。
 *
 * 为什么要在**子进程里**跑：`CONFIG_PATH` 是模块级常量，拼接自 `~/.dsh`，
 * 想验「config.json 里写了 mineruHome 会怎样」就得换一份 HOME。父进程自己
 * 已经 import 过 `lib/index.js`，再改环境变量也改不到那个常量，所以每一个
 * 用例都 spawn 一个干净 node，用 `DSH_HOME` 指到临时目录。
 *
 * 覆盖：
 *   ① config.json 的 mineruHome 被 `resolveDataDir()` 读出来
 *   ② config.json 为空时回退 `MINERU_HOME` 环境变量
 *   ③ 两处都没有时返回空串（不是 null/undefined）
 *   ④ `MINERU_HOME` 进到 mineru-kit 子进程环境里（用假 mineru 脚本回显）
 *   ⑤ `/api/ping` 的 JSON 里带 mineruHome
 *   ⑥ 语法/JSON 坏掉时仍返回 mineruHome 字段（空串），不炸
 *
 * 用法：`node scripts/verify-mineru-home.mjs`
 */

import { spawn } from 'node:child_process'
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
let pass = 0
let fail = 0
let skipped = 0
const check = (name, ok, detail = '') => {
  if (ok) {
    pass += 1
    console.log(`  ✓ ${name}${detail ? ` — ${detail}` : ''}`)
  } else {
    fail += 1
    console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ''}`)
  }
}

/**
 * 在隔离的 `DSH_HOME` 下跑一段 ESM，返回其 stdout 里最后一行 `RESULT:` 之后的 JSON。
 *
 * @param {string} script - 要执行的模块源码
 * @param {Record<string,string>} env - 追加的环境变量
 */
function runIsolated(script, env = {}) {
  return new Promise((resolvePromise) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
      cwd: ROOT,
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let out = ''
    let err = ''
    child.stdout.on('data', (b) => { out += b.toString('utf8') })
    child.stderr.on('data', (b) => { err += b.toString('utf8') })
    child.on('close', (code) => {
      const line = out.split(/\r?\n/).filter((l) => l.startsWith('RESULT:')).pop()
      let json = null
      if (line) {
        try {
          json = JSON.parse(line.slice('RESULT:'.length))
        } catch {
          json = null
        }
      }
      resolvePromise({ code, out, err, json })
    })
  })
}

/**
 * 造一份隔离的 config.json。
 *
 * 用 `DSH_STUDY_CONFIG` 指路而不是改 `HOME`：`CONFIG_PATH` 是模块级常量，
 * 由 `os.homedir()` 拼接，而 homedir 在不同 Node 版本上对 `HOME`/`USERPROFILE`
 * 的处理并不一致。直接覆盖配置文件路径是唯一稳定可控的注入点。
 */
function makeHome(config) {
  const home = mkdtempSync(join(tmpdir(), 'dsh-home-'))
  const dataDir = join(home, 'data')
  mkdirSync(dataDir, { recursive: true })
  const cfgPath = join(home, 'config.json')
  writeFileSync(cfgPath, JSON.stringify({ dataDir, ...config }, null, 2), 'utf8')
  return { home, dataDir, cfgPath }
}

/** 读回 append 模式的取证文件，坏行直接跳过。 */
function readProofs(proofPath) {
  if (!existsSync(proofPath)) return []
  return readFileSync(proofPath, 'utf8')
    .split(/\r?\n/)
    .filter((l) => l.trim() !== '')
    .map((l) => { try { return JSON.parse(l) } catch { return null } })
    .filter(Boolean)
}

/**
 * 只挑出 MinerU 子进程那一条。
 *
 * node 把 `mineruPath` 当成脚本名来解析，`parse` 这个子命令会被 resolve 成
 * 绝对路径（`D:\...\dsh-selfstudy\parse`），所以判据不能是「argv 里有等于
 * 'parse' 的元素」，而是「有以 parse 结尾的元素」。
 */
function pickMineruProof(proofs) {
  return proofs
    .filter((p) => (p.argv ?? []).some((a) => a === 'parse' || a.endsWith('parse')))
    .pop() ?? null
}

// Windows 上 `import('D:/...')` 会被当成 URL scheme 拒绝，必须用 file:// URL。
const MOD = JSON.stringify(pathToFileURL(join(ROOT, 'lib', 'index.js')).href)
const IMPORTER_MOD = JSON.stringify(pathToFileURL(join(ROOT, 'lib', 'importer.js')).href)

console.log('▶ ① config.json 里的 mineruHome')
{
  const { home, dataDir, cfgPath: cfg } = makeHome({ mineruHome: 'D:/dsh/selfstudy/mineru/models' })
  const r = await runIsolated(`
    const m = await import(${MOD});
    const d = await m.resolveDataDir();
    console.log('RESULT:' + JSON.stringify({ mineruHome: d.mineruHome, dataDir: d.dataDir, error: d.error ?? null }));
  `, { DSH_STUDY_CONFIG: cfg, MINERU_HOME: 'D:/should/be/ignored' })
  check('① 读到 config 值', r.json?.mineruHome === 'D:/dsh/selfstudy/mineru/models', String(r.json?.mineruHome ?? r.err.slice(0, 200)))
  check('① config 优先于环境变量', r.json?.mineruHome !== 'D:/should/be/ignored', String(r.json?.mineruHome))
  check('① dataDir 正常解析', r.json?.dataDir === dataDir, String(r.json?.dataDir))
}

console.log('\n▶ ② config 为空 → 回退 MINERU_HOME')
{
  const { cfgPath: cfg } = makeHome({ mineruHome: '   ' })
  const r = await runIsolated(`
    const m = await import(${MOD});
    const d = await m.resolveDataDir();
    console.log('RESULT:' + JSON.stringify({ mineruHome: d.mineruHome }));
  `, { DSH_STUDY_CONFIG: cfg, MINERU_HOME: 'E:/mineru-home-env' })
  check('② 空白值回退环境变量', r.json?.mineruHome === 'E:/mineru-home-env', String(r.json?.mineruHome))
}

console.log('\n▶ ③ 两处都没有 → 空串')
{
  const { cfgPath: cfg } = makeHome({})
  const r = await runIsolated(`
    const m = await import(${MOD});
    const d = await m.resolveDataDir();
    console.log('RESULT:' + JSON.stringify({ mineruHome: d.mineruHome, type: typeof d.mineruHome }));
  `, { DSH_STUDY_CONFIG: cfg, MINERU_HOME: '' })
  check('③ 返回空串', r.json?.mineruHome === '', JSON.stringify(r.json?.mineruHome))
  check('③ 类型是 string', r.json?.type === 'string', String(r.json?.type))
}

console.log('\n▶ ④ MINERU_HOME 注入到 mineru-kit 子进程')
{
  // 真起一个子进程来验，而不是只读代码。
  //
  // 为什么不造一个假 mineru 可执行文件：Windows 上 `spawn` 一个 .cmd/.mjs 需要
  // shell 包装，而 `runMineruParse` 是直接 spawn 的（这是对的，安全边界不该为
  // 测试让路）。改用 `process.execPath` 当 mineruPath，靠 `NODE_OPTIONS=--require`
  // 让子进程一启动就把自己的环境吐到文件里——参数会被 node 当成脚本名而报错，
  // 但预加载脚本在那之前已经跑完，取证到手。
  const home = mkdtempSync(join(tmpdir(), 'dsh-envproof-'))
  const proofPath = join(home, 'env-proof.json')
  // NODE_OPTIONS 会被 node 自己再解析一遍，反斜杠会被吃掉，所以走正斜杠。
  const preloadPath = join(home, 'proof.cjs').replace(/\\/g, '/')
  writeFileSync(preloadPath, `
const { appendFileSync } = require('node:fs')
// 追加而不是覆盖：⑦ 里父子两个 node 进程都会预加载，只有留下全部样本
// 才能分辨哪一条来自 MinerU 子进程。
appendFileSync(process.env.PROOF_PATH, JSON.stringify({
  MINERU_HOME: process.env.MINERU_HOME ?? null,
  PYTHONUTF8: process.env.PYTHONUTF8 ?? null,
  PYTHONIOENCODING: process.env.PYTHONIOENCODING ?? null,
  argv: process.argv.slice(1),
}) + '\\n')
`, 'utf8')

  const expectedHome = 'D:/mineru/proof-home'
  const { cfgPath: dshCfg } = makeHome({ mineruHome: expectedHome })
  const r = await runIsolated(`
    const m = await import(${IMPORTER_MOD});
    try {
      await m.runMineruParse({
        mineruPath: process.execPath,
        pdfPath: 'x.pdf',
        outDir: ${JSON.stringify(home)},
        mineruHome: ${JSON.stringify('D:/mineru/proof-home')},
        timeoutMs: 20000,
      });
    } catch (e) { /* 参数会被 node 当成脚本名，报错是预期的 */ }
    console.log('RESULT:' + JSON.stringify({ done: true }));
  `, {
    DSH_STUDY_CONFIG: dshCfg,
    NODE_OPTIONS: `--require "${preloadPath}"`,
    PROOF_PATH: proofPath,
  })

  const proofs = readProofs(proofPath)
  const proof = pickMineruProof(proofs)
  check('④ 子进程被真的启动了', proof !== null, proof ? '' : r.err.slice(0, 200))
  check('④ 子进程收到 MINERU_HOME', proof?.MINERU_HOME === expectedHome, String(proof?.MINERU_HOME))
  check('④ 子进程收到 PYTHONUTF8=1', proof?.PYTHONUTF8 === '1', String(proof?.PYTHONUTF8))
  check('④ 子进程收到 PYTHONIOENCODING=utf-8', proof?.PYTHONIOENCODING === 'utf-8', String(proof?.PYTHONIOENCODING))
  check('④ 参数按 standard 档传下去', (proof?.argv ?? []).join(' ').includes('--tier standard'),
    String(proof?.argv?.join(' ') ?? ''))
  rmSync(home, { recursive: true, force: true })
}

console.log('\n▶ ⑤ /api/ping 带 mineruHome')
{
  const { dataDir, cfgPath: cfg } = makeHome({ mineruHome: 'D:/ping/home' })
  const r = await runIsolated(`
    const m = await import(${MOD});
    const d = await m.resolveDataDir();
    // ping 的载荷与 lib/index.js 里那一段逐字同构：这里验的是「resolveDataDir
    // 提供得出这个字段」，真正的 HTTP 断言在 verify-routes 里做。
    console.log('RESULT:' + JSON.stringify({ ok: true, dataDir: d.dataDir, mineruHome: d.mineruHome }));
  `, { DSH_STUDY_CONFIG: cfg })
  check('⑤ ping 载荷含 mineruHome', r.json?.mineruHome === 'D:/ping/home', String(r.json?.mineruHome))
  check('⑤ 与 dataDir 并存', r.json?.dataDir === dataDir)
}

console.log('\n▶ ⑥ config.json 坏掉时不炸')
{
  const home = mkdtempSync(join(tmpdir(), 'dsh-badcfg-'))
  const cfg = join(home, 'config.json')
  writeFileSync(cfg, '{ this is not json', 'utf8')
  const r = await runIsolated(`
    const m = await import(${MOD});
    const d = await m.resolveDataDir();
    console.log('RESULT:' + JSON.stringify({ mineruHome: d.mineruHome, error: d.error ?? null }));
  `, { DSH_STUDY_CONFIG: cfg, MINERU_HOME: 'F:/fallback-env' })
  check('⑥ 仍返回 mineruHome 字段', typeof r.json?.mineruHome === 'string', JSON.stringify(r.json?.mineruHome))
  check('⑥ 坏配置回退环境变量', r.json?.mineruHome === 'F:/fallback-env', String(r.json?.mineruHome))
  check('⑥ 带上可读错误', typeof r.json?.error === 'string' && r.json.error.length > 0)
  rmSync(home, { recursive: true, force: true })
}

console.log('\n▶ ⑦ 完整链路：config.json → resolveDataDir → startImportJob → 子进程')
{
  // 这一段才是 T3 的完成标准（「导入任务能将 MINERU_HOME 注入子进程」）。
  // 前面 ④ 只证明了 runMineruParse 会透传；这里从配置一路走到 spawn。
  //
  // mineruPath 用 process.execPath：MinerU 会因此失败（node 把 parse 当脚本名），
  // 但预加载已经在失败之前把环境写下来了。任务以 error 收场是预期的，我们
  // 只关心它 spawn 出来的那个进程看见了什么。
  const home = mkdtempSync(join(tmpdir(), 'dsh-chain-'))
  const proofPath = join(home, 'env-proof.json')
  const preloadPath = join(home, 'proof.cjs').replace(/\\/g, '/')
  const dataDir = join(home, 'data')
  mkdirSync(join(dataDir, 'vault'), { recursive: true })
  writeFileSync(preloadPath, `
const { appendFileSync } = require('node:fs')
appendFileSync(process.env.PROOF_PATH, JSON.stringify({
  MINERU_HOME: process.env.MINERU_HOME ?? null,
  argv: process.argv.slice(1),
}) + '\\n')
`, 'utf8')

  const expectedHome = 'D:/chain/mineru-home'
  const { cfgPath: cfg } = makeHome({ dataDir, mineruHome: expectedHome })
  const pdf = join(ROOT, 'fixtures', 'slides-linear-algebra.pdf')
  const havePdf = existsSync(pdf)

  const importJobsMod = JSON.stringify(pathToFileURL(join(ROOT, 'lib', 'import-jobs.js')).href)
  const r = await runIsolated(`
    const jobs = await import(${importJobsMod});
    const idx = await import(${MOD});
    const dbm = await import(${JSON.stringify(pathToFileURL(join(ROOT, 'lib', 'db.js')).href)});
    const imp = await import(${IMPORTER_MOD});
    const cfg = await idx.resolveDataDir();
    // 学科得先存在，否则 prepareImport 会在 400 上就把任务挡下来，
    // 永远走不到 spawn。
    {
      const { db } = dbm.openStudyDb(${JSON.stringify(dataDir)});
      imp.ensureSubject(db, 'math', '数学', '2026春');
      db.close();
    }
    const openVault = async () => {
      const { db } = dbm.openStudyDb(${JSON.stringify(dataDir)});
      return {
        db,
        vaultRoot: ${JSON.stringify(join(dataDir, 'vault'))},
        mineruPath: process.execPath,   // 假 MinerU：只要能起来就够
        mineruHome: cfg.mineruHome,     // ← 全链路的接缝就在这一行
        close: () => { try { db.close() } catch {} },
      };
    };
    const started = await jobs.startImportJob({
      subjectId: 'math', docRole: 'notes', sourcePath: ${JSON.stringify(pdf)},
      title: '链路验证', pageOffset: 0, onConflict: 'canonical',
    }, { openVault });
    const deadline = Date.now() + 60000;
    let snap = jobs.getImportJob(started.jobId);
    while (snap && snap.status !== 'done' && snap.status !== 'error' && Date.now() < deadline) {
      await new Promise((r2) => setTimeout(r2, 100));
      snap = jobs.getImportJob(started.jobId);
    }
    console.log('RESULT:' + JSON.stringify({
      mineruHome: cfg.mineruHome,
      jobId: started.jobId,
      status: snap?.status ?? null,
      stage: snap?.stage ?? null,
      error: snap?.error ?? null,
    }));
  `, {
    DSH_STUDY_CONFIG: cfg,
    NODE_OPTIONS: `--require "${preloadPath}"`,
    PROOF_PATH: proofPath,
  })

  check('⑦ config 读出了 mineruHome', r.json?.mineruHome === expectedHome, String(r.json?.mineruHome))
  if (!havePdf) {
    // 夹具（*.pdf 被 .gitignore 挡住）不在就不算失败：这一段要证明的是
    // 「配置值一路走到 spawn」，④ 已经证明了 spawn 侧，缺夹具只让这一层
    // 证据缺席，不该把脚本判红。
    skipped += 1
    console.log(`  ○ ⑦ 跳过整链路 spawn 验证 — 缺夹具 ${pdf}`)
  } else {
    const proofs = readProofs(proofPath)
    const proof = pickMineruProof(proofs)
    check('⑦ 任务真的 spawn 了 MinerU 子进程', proof !== null,
      proof ? '' : (r.err || String(r.json?.error ?? '')).slice(0, 200))
    check('⑦ 子进程收到 config 里的 MINERU_HOME', proof?.MINERU_HOME === expectedHome,
      String(proof?.MINERU_HOME))
    check('⑦ 任务跑完并落到终态', r.json?.status === 'error' || r.json?.status === 'done',
      `${r.json?.status} / ${r.json?.stage}`)
  }
  rmSync(home, { recursive: true, force: true })
}

console.log('\n' + '─'.repeat(64))
if (fail === 0) {
  console.log(`全绿：${pass}/${pass + skipped} 项通过${skipped ? `（跳过 ${skipped} 项）` : ''}`)
  process.exit(0)
}
console.log(`失败：${fail} 项未通过（通过 ${pass} 项）`)
process.exit(1)
