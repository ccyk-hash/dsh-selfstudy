#!/usr/bin/env node
/**
 * T6 验收：前端导入链路（路径清洗 / 异步提交 / 容错轮询 / 错误文案）。
 *
 * 做法：给 `web/js/` 下一整套 DOM 桩，然后**真的**导入控制器模块，再让它对着
 * 一个跑在临时库上的 serve-desk 发请求。这样验的不是"代码长什么样"，而是
 * "点下按钮之后前端的行为"——包括轮询节拍、重试预算、日志文案。
 *
 * 覆盖：
 *   ① cleanSourcePath：引号 / 全角引号 / BOM / 零宽字符 / 空白
 *   ② 粘一段带引号的路径能完整跑通预检与导入（md 的完成标准之一）
 *   ③ 提交后进入轮询，`#impLog` 每 1.5s 刷新「导入中（Ns）：…」
 *   ④ 任务 done → 日志出现 ✔ 完成，并刷新资料列表
 *   ⑤ 任务 error → 抛出任务自己的错误文案，不是笼统的「导入失败」
 *   ⑥ 轮询网络中断 1–2 次能自愈；连续 3 次才向上抛
 *   ⑦ api.js 把 `TypeError: Failed to fetch` 翻成可操作提示
 *   ⑧ 同步老契约（直接回 units）仍能收尾
 *
 * 用法：`node scripts/verify-import-ui.mjs`
 */

import { spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const BASE_LIKE = 'http://127.0.0.1/'

let pass = 0
let fail = 0
const ok = (name, detail = '') => { pass += 1; console.log(`  ✔ ${name}${detail ? ` — ${detail}` : ''}`) }
const bad = (name, detail = '') => { fail += 1; console.log(`  ✘ ${name}${detail ? ` — ${detail}` : ''}`) }
const check = (name, cond, detail = '') => (cond ? ok(name, detail) : bad(name, detail))

/* ────────────────────────── DOM 桩 ────────────────────────── */

/**
 * 通用元素桩。控制器在模块加载期就会 `$('ovExit').addEventListener(...)`，
 * 所以每个 id 都得返回一个能挂监听、能存值的对象；`value` / `textContent`
 * 直接读写，测试要观测的就是它们。
 */
function makeEl(id) {
  const listeners = new Map()
  return {
    id,
    value: '',
    textContent: '',
    innerHTML: '',
    hidden: false,
    disabled: false,
    checked: false,
    className: '',
    dataset: {},
    style: { setProperty() {}, removeProperty() {}, getPropertyValue: () => '' },
    classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
    addEventListener(type, fn) { listeners.set(type, fn) },
    removeEventListener() {},
    click() { listeners.get('click')?.({ preventDefault() {} }) },
    appendChild() {},
    querySelector: () => null,
    querySelectorAll: () => [],
    focus() {},
    scrollIntoView() {},
    getBoundingClientRect: () => ({ top: 0, left: 0, width: 0, height: 0 }),
    setAttribute() {},
    removeAttribute() {},
    closest: () => null,
    dispatchEvent() {},
    listeners,
  }
}

const els = new Map()
/**
 * `#impLog` 的写入历史。
 *
 * 轮询文案是「当前状态」，每次都会被下一行覆盖——只读最终 `textContent` 会漏掉
 * 中间发生过的重试提示与进度行。所以这里用一个 setter 把每次写入都记下来，
 * 断言才看得到「用户当时到底看见过什么」。
 */
const logHistory = []
function recordLogWrites(el) {
  let value = ''
  Object.defineProperty(el, 'textContent', {
    configurable: true,
    get() { return value },
    set(next) {
      value = String(next)
      logHistory.push(value)
    },
  })
}
const elOf = (id) => {
  if (!els.has(id)) {
    const el = makeEl(id)
    if (id === 'impLog') recordLogWrites(el)
    els.set(id, el)
  }
  return els.get(id)
}

const store = new Map()
globalThis.localStorage = {
  getItem: (k) => (store.has(k) ? store.get(k) : null),
  setItem: (k, v) => store.set(k, String(v)),
  removeItem: (k) => store.delete(k),
}
globalThis.document = {
  getElementById: elOf,
  querySelector: () => null,
  querySelectorAll: () => [],
  createElement: (tag) => makeEl(tag),
  addEventListener() {},
  body: makeEl('body'),
  documentElement: makeEl('html'),
}
globalThis.window = globalThis
// app.js 在模块加载期就挂 `resize` / `hashchange` 等全局监听，所以 window 也
// 得像个元素一样可监听——它不是 document，两边的桩不能共用一份。
globalThis.addEventListener = () => {}
globalThis.removeEventListener = () => {}
globalThis.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} })
globalThis.location = { hash: '', pathname: '/', search: '', href: BASE_LIKE }
globalThis.history = { replaceState() {}, pushState() {} }
// Node 24 自带只读的 `navigator`，不要去覆盖它。
globalThis.getComputedStyle = () => ({ getPropertyValue: () => '' })
globalThis.IntersectionObserver = class { observe() {} unobserve() {} disconnect() {} }
globalThis.MutationObserver = class { observe() {} disconnect() {} }
globalThis.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} }
// render.js 在模块加载期就画一次 SMILES，缺了它 app.js 直接崩在 import 阶段。
globalThis.SmilesDrawer = {
  SvgDrawer: class { draw() { return '' } },
  parse: (smiles, onOk) => onOk?.({}),
}
globalThis.katex = { renderToString: () => '' }
globalThis.DOMPurify = { sanitize: (h) => h }
globalThis.requestAnimationFrame = (fn) => setTimeout(fn, 0)
globalThis.HTMLElement = class {}
globalThis.CustomEvent = class { constructor(t, o) { this.type = t; Object.assign(this, o) } }

/* ───────────────────── 临时库 + serve-desk ───────────────────── */

const dir = mkdtempSync(join(tmpdir(), 'dsh-ui-import-'))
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
  [join(ROOT, 'scripts/serve-desk.mjs'), '--port', String(port), '--db', sourceDb],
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

const BASE = `http://127.0.0.1:${port}/selfstudy/`

/** 把 `./api/...` 这种相对地址接到夹具服务上，其余原样交给真 fetch。 */
const realFetch = globalThis.fetch
let fetchHooks = []
globalThis.fetch = async (input, init) => {
  for (const hook of fetchHooks) {
    const hit = await hook(input, init)
    if (hit !== undefined) return hit
  }
  const url = typeof input === 'string' && input.startsWith('./')
    ? new URL(input, BASE).href
    : input
  return realFetch(url, init)
}

/* ────────────────────────── 加载前端 ────────────────────────── */

const apiMod = await import(pathToFileURL(join(ROOT, 'web/js/api.js')).href)
const ui = await import(pathToFileURL(join(ROOT, 'web/js/controllers/docs-syllabus-study.js')).href)
const { state } = await import(pathToFileURL(join(ROOT, 'web/js/state.js')).href)
state.subjectId = 'math'

try {
  console.log('\n① 路径清洗')
  {
    const { cleanSourcePath } = ui
    const cases = [
      ['D:\\work\\book.pdf', 'D:\\work\\book.pdf'],
      ['"D:\\work\\book.pdf"', 'D:\\work\\book.pdf'],
      ["'D:\\work\\book.pdf'", 'D:\\work\\book.pdf'],
      ['“D:\\work\\book.pdf”', 'D:\\work\\book.pdf'],
      ['  "D:\\work\\book.pdf"  ', 'D:\\work\\book.pdf'],
      ['\uFEFFD:\\work\\book.pdf', 'D:\\work\\book.pdf'],
      ['D:\\work\\\u200Bbook.pdf', 'D:\\work\\book.pdf'],
      ['', ''],
      [null, ''],
    ]
    let good = 0
    for (const [input, want] of cases) {
      const got = cleanSourcePath(input)
      if (got === want) good += 1
      else console.log(`      · ${JSON.stringify(input)} → ${JSON.stringify(got)}，期望 ${JSON.stringify(want)}`)
    }
    check('① 9 种输入全部清洗正确', good === cases.length, `${good}/${cases.length}`)
  }

  console.log('\n② 带引号路径跑通预检 + 导入')
  {
    const p = join(dir, 'quoted.md')
    writeFileSync(p, '# 带引号的路径\n\n从资源管理器「复制为路径」粘出来的那种。\n', 'utf8')
    elOf('impPath').value = `"${p}"`
    elOf('impRole').value = 'notes'
    elOf('impTitle').value = ''
    elOf('impOffset').value = '0'
    elOf('impLog').textContent = ''

    await ui.runImport()
    const log = elOf('impLog').textContent
    check('② 预检未因引号报「源文件不存在」', !log.includes('源文件不存在'), log.split('\n')[0])
    check('② 日志出现完成行', log.includes('✔ 完成'), (log.split('\n').find((l) => l.includes('✔')) ?? '').slice(0, 90))
  }

  console.log('\n③ 轮询刷新「导入中（Ns）：…」')
  {
    // 用一个可控的假任务：先 queued 两次，再 done。观察 impLog 的中间文案。
    const seen = []
    fetchHooks = [async (input) => {
      if (!String(input).includes('import/status')) return undefined
      seen.push(elOf('impLog').textContent)
      const n = seen.length
      const job = n <= 2
        ? { id: 'imp_x', status: 'running', stage: 'mineru', progress: `MinerU 解析第 1/2 片（${n}）`, logs: [] }
        : { id: 'imp_x', status: 'done', stage: 'done', progress: '完成', logs: [], result: { units: 4, images: 1, version: 1, elapsedMs: 12345 } }
      return new Response(JSON.stringify({ ok: true, job }), { status: 200, headers: { 'content-type': 'application/json' } })
    }, async (input) => {
      if (!String(input).includes('import/commit')) return undefined
      return new Response(JSON.stringify({ ok: true, jobId: 'imp_x', status: 'running', reused: false }),
        { status: 202, headers: { 'content-type': 'application/json' } })
    }]

    const p2 = join(dir, 'poll.md')
    writeFileSync(p2, '# 轮询\n\n文案观测。\n', 'utf8')
    elOf('impPath').value = p2
    elOf('impLog').textContent = ''
    const t0 = Date.now()
    await ui.runImport()
    fetchHooks = []
    const inProgress = seen.filter((s) => s.includes('导入中（'))
    check('③ 观测到「导入中（Ns）」文案', inProgress.length >= 2, inProgress.map((s) => s.replace(/\n/g, '⏎')).join(' | '))
    check('③ 文案带当前切片进度', inProgress.some((s) => s.includes('MinerU 解析第 1/2 片')), (inProgress[0] ?? '').slice(0, 80))
    check('③ 文案带秒数', /导入中（\d+s）/.test(inProgress[0] ?? ''), (inProgress[0] ?? '').slice(0, 40))
    check('③ 节拍约 1.5s（3 次轮询 ≈ 3s）', Date.now() - t0 >= 2500, `${Date.now() - t0}ms`)
  }

  console.log('\n④ 任务 error → 报任务自己的原因')
  {
    fetchHooks = [async (input) => {
      if (String(input).includes('import/status')) {
        const job = { id: 'imp_e', status: 'error', stage: 'mineru', progress: '失败', logs: [], error: 'MinerU 解析失败：找不到 mineru-kit.exe' }
        return new Response(JSON.stringify({ ok: true, job }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      if (String(input).includes('import/commit')) {
        return new Response(JSON.stringify({ ok: true, jobId: 'imp_e', status: 'running' }), { status: 202, headers: { 'content-type': 'application/json' } })
      }
      return undefined
    }]
    const p3 = join(dir, 'err.md')
    writeFileSync(p3, '# 失败\n\n。\n', 'utf8')
    elOf('impPath').value = p3
    elOf('impLog').textContent = ''
    await ui.runImport()
    fetchHooks = []
    const log = elOf('impLog').textContent
    check('④ 日志带出 MinerU 的具体原因', log.includes('找不到 mineru-kit.exe'), log.replace(/\n/g, '⏎').slice(0, 120))
    check('④ 不是笼统的「导入失败」', !/^✘ 导入失败$/m.test(log))
  }

  console.log('\n⑤ 轮询重试预算')
  {
    let calls = 0
    fetchHooks = [async (input) => {
      if (String(input).includes('import/status')) {
        calls += 1
        // 前两次断网，第三次成功 → 应当自愈
        if (calls <= 2) throw new TypeError('Failed to fetch')
        const job = { id: 'imp_r', status: 'done', stage: 'done', progress: '完成', logs: [], result: { units: 2, images: 0, version: 1, elapsedMs: 900 } }
        return new Response(JSON.stringify({ ok: true, job }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      if (String(input).includes('import/commit')) {
        return new Response(JSON.stringify({ ok: true, jobId: 'imp_r', status: 'running' }), { status: 202, headers: { 'content-type': 'application/json' } })
      }
      return undefined
    }]
    const p4 = join(dir, 'retry.md')
    writeFileSync(p4, '# 重试\n\n。\n', 'utf8')
    elOf('impPath').value = p4
    elOf('impLog').textContent = ''
    await ui.runImport()
    fetchHooks = []
    const log = elOf('impLog').textContent
    check('⑤ 两次断网后自愈并完成', log.includes('✔ 完成'), log.replace(/\n/g, '⏎').slice(0, 140))
    // 重试提示是「当下状态」，会被随后的完成行覆盖；要证明用户看见过它，
    // 只能查写入历史。
    const retried = logHistory.filter((l) => l.includes('轮询中断'))
    check('⑤ 中断期间有可见提示', retried.length === 2, retried.map((l) => l.slice(0, 50)).join(' | '))
    check('⑤ 提示里标了第几次重试', retried.some((l) => l.includes('（1/3）')) && retried.some((l) => l.includes('（2/3）')),
      retried.map((l) => (l.match(/（\d\/3）/) ?? [''])[0]).join(','))
  }

  console.log('\n⑥ 连续 3 次断网才放弃')
  {
    let calls = 0
    fetchHooks = [async (input) => {
      if (String(input).includes('import/status')) {
        calls += 1
        throw new TypeError('Failed to fetch')
      }
      if (String(input).includes('import/commit')) {
        return new Response(JSON.stringify({ ok: true, jobId: 'imp_f', status: 'running' }), { status: 202, headers: { 'content-type': 'application/json' } })
      }
      return undefined
    }]
    const p5 = join(dir, 'giveup.md')
    writeFileSync(p5, '# 放弃\n\n。\n', 'utf8')
    elOf('impPath').value = p5
    elOf('impLog').textContent = ''
    await ui.runImport()
    fetchHooks = []
    const log = elOf('impLog').textContent
    check('⑥ 恰好尝试 3 次', calls === 3, `${calls} 次`)
    check('⑥ 最终报连接中断', log.includes('后端连接中断') || log.includes('✘'), log.replace(/\n/g, '⏎').slice(-120))
  }

  console.log('\n⑦ api.js 网络错误文案')
  {
    let message = ''
    try {
      await apiMod.api('nothing', {})
    } catch (e) {
      message = e.message
    }
    // 上面那条会真的发到夹具服务并 404，属于 HTTP 层错误 → 透传后端文案。
    check('⑦ HTTP 层错误不走网络文案', !message.includes('后端连接中断'), message.slice(0, 60))

    const savedHooks = fetchHooks
    fetchHooks = [async () => { throw new TypeError('Failed to fetch') }]
    let netMsg = ''
    try {
      await apiMod.api('import/status?id=x')
    } catch (e) {
      netMsg = e.message
    }
    fetchHooks = savedHooks
    check('⑦ TypeError 被翻成可操作提示', netMsg.includes('后端连接中断') && netMsg.includes('Failed to fetch'), netMsg)
    check('⑦ 提示里给了下一步', /请确认服务正在运行或刷新重试/.test(netMsg), netMsg.slice(0, 60))
  }

  console.log('\n⑧ 同步老契约兼容')
  {
    fetchHooks = [async (input) => {
      if (String(input).includes('import/commit')) {
        return new Response(JSON.stringify({ ok: true, units: 7, images: 2, version: 3, elapsedMs: 4200 }),
          { status: 200, headers: { 'content-type': 'application/json' } })
      }
      return undefined
    }]
    const p6 = join(dir, 'sync.md')
    writeFileSync(p6, '# 同步\n\n。\n', 'utf8')
    elOf('impPath').value = p6
    elOf('impLog').textContent = ''
    await ui.runImport()
    fetchHooks = []
    const log = elOf('impLog').textContent
    check('⑧ 直接读 units/version', log.includes('v3') && log.includes('7 单元'), log.replace(/\n/g, '⏎').slice(0, 100))
  }
} finally {
  try { child.kill() } catch { /* ignore */ }
}

console.log('─'.repeat(64))
if (fail === 0) {
  console.log(`✔ verify-import-ui：${pass} 项全部通过`)
  process.exit(0)
}
console.log(`✘ verify-import-ui：${fail} / ${pass + fail} 项失败`)
process.exit(1)
