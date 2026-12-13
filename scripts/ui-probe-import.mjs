#!/usr/bin/env node
/**
 * T6 浏览器实测：真的点一次「检查并导入」，看 `#impLog` 在页面上怎么走。
 *
 * 与 `verify-import-ui.mjs` 的分工：那个用 DOM 桩验证逻辑分支（重试预算、错误
 * 文案），跑得快、可进 CI；这个用真 Chrome 验证「浏览器里确实是这样」，只做
 * 一次，用来确认桩没有撒谎——尤其是 `fetch` 相对路径、`type="button"` 之类
 * 只在真 DOM 里才暴露的差异。
 *
 * 用法：`node scripts/ui-probe-import.mjs [--keep]`
 */

import { spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const args = process.argv.slice(2)
const argOf = (name, fallback) => {
  const i = args.indexOf(name)
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback
}
const CHROME = argOf('--chrome', 'C:/Program Files/Google/Chrome/Application/chrome.exe')
const KEEP = args.includes('--keep')

let pass = 0
let fail = 0
const ok = (n, d = '') => { pass += 1; console.log(`  ✔ ${n}${d ? ` — ${d}` : ''}`) }
const bad = (n, d = '') => { fail += 1; console.log(`  ✘ ${n}${d ? ` — ${d}` : ''}`) }
const check = (n, c, d = '') => (c ? ok(n, d) : bad(n, d))

/* ── 临时库 ── */
const dir = mkdtempSync(join(tmpdir(), 'dsh-ui-probe-'))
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

/**
 * 源文件：默认造一份带空格+中文+「+」号的 md（快，验路径清洗）；
 * 传 `--pdf <path>` 则用真 PDF —— 只有超过 `SLICE_PAGES`(50) 页的 PDF 才会
 * 出现「第 1/4 片」这种多片文案，也才轮询得到真正的长耗时。
 */
const PDF = argOf('--pdf', '')
/** 一份比 md 更大的源，让轮询至少能跑到两次，看得出「导入中（Ns）」在动。 */
const srcMd = join(dir, '第三章 热力学+第二定律.md')
writeFileSync(srcMd, [
  '# 第三章 热力学第二定律',
  '',
  '## 3.1 卡诺循环',
  '',
  '卡诺循环由两个等温过程和两个绝热过程组成，其热效率 η = 1 − T₂/T₁。',
  '',
  '## 3.2 熵与克劳修斯不等式',
  '',
  '∮ δQ/T ≤ 0，等号仅对可逆循环成立。',
  '',
  '## 3.3 亥姆霍兹与吉布斯自由能',
  '',
  'A = U − TS，G = H − TS；恒温恒压下 G 判据给出过程方向。',
  '',
].join('\n'), 'utf8')
const SOURCE = PDF || srcMd

const freePort = () => new Promise((res, rej) => {
  const s = createServer()
  s.once('error', rej)
  s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => res(port)) })
})
const port = await freePort()
const CDP_PORT = await freePort()

const server = spawn(process.execPath,
  [join(ROOT, 'scripts/serve-desk.mjs'), '--port', String(port), '--db', sourceDb],
  { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] })
let srvErr = ''
server.stderr.on('data', (b) => { srvErr += String(b) })
const up = await new Promise((res) => {
  let buf = ''
  const t = setTimeout(() => res(false), 25_000)
  server.stdout.on('data', (b) => { buf += String(b); if (buf.includes('desk fixture')) { clearTimeout(t); res(true) } })
  server.once('exit', () => { clearTimeout(t); res(false) })
})
if (!up) {
  console.error(srvErr.slice(0, 1500))
  process.exit(1)
}
const BASE = `http://127.0.0.1:${port}/selfstudy/`

/* ── Chrome ── */
const shots = join(ROOT, '_tmp/shots-import')
mkdirSync(shots, { recursive: true })
const chrome = spawn(CHROME, [
  '--headless=new', `--remote-debugging-port=${CDP_PORT}`, '--no-first-run',
  '--no-default-browser-check', '--disable-gpu', '--hide-scrollbars',
  `--user-data-dir=${join(shots, 'profile')}`, '--window-size=1280,900', 'about:blank',
], { stdio: 'ignore' })

let ws
let nextId = 1
const pending = new Map()
const send = (method, params = {}, sessionId) => {
  const id = nextId++
  return new Promise((res, rej) => {
    pending.set(id, { res, rej })
    ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }))
  })
}

try {
  let browserWs = ''
  for (let i = 0; i < 80 && !browserWs; i += 1) {
    try {
      const info = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/version`)).json()
      browserWs = info.webSocketDebuggerUrl
    } catch { await sleep(250) }
  }
  ws = new WebSocket(browserWs)
  await new Promise((res, rej) => {
    ws.addEventListener('open', res, { once: true })
    ws.addEventListener('error', rej, { once: true })
  })
  const pageErrors = []
  ws.addEventListener('message', (event) => {
    const msg = JSON.parse(event.data)
    if (msg.id && pending.has(msg.id)) {
      const { res, rej } = pending.get(msg.id)
      pending.delete(msg.id)
      if (msg.error) rej(new Error(msg.error.message))
      else res(msg.result)
      return
    }
    if (msg.method === 'Runtime.exceptionThrown') {
      pageErrors.push(String(msg.params?.exceptionDetails?.exception?.description
        ?? msg.params?.exceptionDetails?.text ?? ''))
    }
    if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') {
      pageErrors.push((msg.params.args ?? []).map((a) => a.value ?? a.description ?? '').join(' '))
    }
  })

  const { targetId } = await send('Target.createTarget', { url: 'about:blank' })
  const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true })
  const call = (m, p) => send(m, p, sessionId)
  await call('Page.enable')
  await call('Runtime.enable')
  await call('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false })

  // 探针不能挂死：页面里任何 await 不落定（典型是 `img.decode()` 对一张永远
  // pending 的图片返回的 promise 永不 settle），CDP 的 awaitPromise 就永远不
  // 回包，整个脚本静默卡住 —— 这种「卡住」比失败更难查，所以这里给死限。
  const evaluate = async (expr, { timeoutMs = 30_000 } = {}) => {
    const r = await Promise.race([
      call('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true }),
      sleep(timeoutMs).then(() => { throw new Error(`evaluate 超时 ${timeoutMs}ms：${expr.slice(0, 80)}`) }),
    ])
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text)
    return r.result.value
  }
  const shot = async (name) => {
    const { data } = await call('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false })
    writeFileSync(join(shots, `${name}.png`), Buffer.from(data, 'base64'))
    return join(shots, `${name}.png`)
  }

  await call('Page.navigate', { url: BASE })
  await sleep(2000)

  console.log('\n① 页面起来，且资料页签可切换')
  {
    const info = await evaluate(`(() => ({
      ready: document.readyState,
      tabs: [...document.querySelectorAll('nav button, .tabs button')].map(b => b.textContent.trim()),
      hasImpGo: !!document.getElementById('impGo'),
    }))()`)
    check('① readyState=complete', info.ready === 'complete', info.ready)
    check('① 有「检查并导入」按钮', info.hasImpGo)
    check('① 能切到「资料」页签', info.tabs.includes('资料'), info.tabs.join(' / '))
  }

  console.log('\n② 切页签 → 填带引号的中文+「+」号路径 → 点导入')
  await evaluate(`(() => {
    const btn = [...document.querySelectorAll('nav button, .tabs button')]
      .find((b) => b.textContent.trim() === '资料')
    btn?.click()
  })()`)
  await sleep(900)

  // 「导入中（Ns）」是会被覆盖的当前状态行，页面里只留最后一条。所以要在
  // 写入处拦截，而不是轮询读最终值。
  //
  // 一开始用 MutationObserver，结果 `预检完成` 那行整个丢了：observer 的回调是
  // 微任务，`预检完成` → `提交导入任务` 两次写入几乎无间隔，回调只跑一次、读到
  // 的是后者的值。改成在元素实例上盖一层 textContent setter，每次赋值都记账，
  // 不会被合并。
  await evaluate(`(() => {
    window.__log = []
    const el = document.getElementById('impLog')
    let v = el.textContent
    window.__log.push({ t: Date.now(), text: v })
    Object.defineProperty(el, 'textContent', {
      configurable: true,
      get() { return v },
      set(next) {
        v = String(next)
        window.__log.push({ t: Date.now(), text: v })
      },
    })
  })()`)

  const quoted = `"${SOURCE}"`
  await evaluate(`(() => {
    document.getElementById('impPath').value = ${JSON.stringify(quoted)}
    document.getElementById('impTitle').value = ''
    document.getElementById('impGo').click()
  })()`)

  // 等到日志出现 ✔ 或 ✘。真 PDF 一片约 3 分钟，192 页 4 片要十几分钟，
  // 所以上限按源类型给：md 秒级，PDF 给足 45 分钟。
  const WAIT_S = PDF ? 2700 : 120
  let final = ''
  for (let i = 0; i < WAIT_S; i += 1) {
    await sleep(1000)
    final = await evaluate(`document.getElementById('impLog').textContent`)
    if (final.includes('✔') || final.includes('✘')) break
  }

  const history = await evaluate(`window.__log`)
  check('② 没有因引号报「源文件不存在」', !history.some((h) => h.text.includes('源文件不存在')),
    (history.find((h) => h.text.includes('源文件不存在'))?.text ?? 'unset').slice(0, 60))
  check('② 预检通过', history.some((h) => h.text.includes('预检完成')),
    (history.find((h) => h.text.includes('预检完成'))?.text ?? '').slice(0, 80))
  check('② 导入成功收尾', final.includes('✔ 完成'), final.split('\n')[0].slice(0, 90))

  const progressLines = history.filter((h) => h.text.includes('导入中（'))
  check('② 轮询文案在页面上真的刷新过', progressLines.length >= 1, `${progressLines.length} 次`)
  if (progressLines.length >= 2) {
    const gap = progressLines[1].t - progressLines[0].t
    check('② 节拍接近 1.5s', gap >= 1000 && gap <= 3000, `${gap}ms`)
    check('② 文案里带着服务端进度', /导入中（\d+s）：/.test(progressLines.at(-1).text),
      progressLines.at(-1).text.replace(/\n/g, '⏎').slice(0, 80))
  } else {
    ok('② 节拍检查跳过（任务太快，没等到第二次轮询）', `${progressLines.length} 次`)
  }

  console.log('\n③ 导入完成后列表自动刷新')
  await sleep(1200)
  {
    const res = await evaluate(`(() => {
      const items = [...document.querySelectorAll('#resList li')]
      return { n: items.length, texts: items.map(li => li.textContent.trim().slice(0, 40)) }
    })()`)
    check('③ 资料列表出现新条目', res.n > 0, JSON.stringify(res.texts))
  }

  console.log('\n⑤ 单元可正常阅读（点开单元，正文与图片都真的加载出来）')
  {
    // 「导入完成」不等于「能读」：单元 markdown 在库里记着路径，正文靠
    // /selfstudy/vault/ 静态路由去取，图片靠 markdown 里的相对路径再取一次。
    // 只有真的点开、真的等图片解码完，才说明这条链路没断。
    //
    // 注意别把「这个单元没有标题」当成缺陷：扫描版/PPT 转出来的首页往往只有
    // 一个封面标题甚至纯文字，「有标题层级」是要在整份资料里成立，不是在第
    // 一个单元上成立。所以这里逐个点开前几个单元，把结构证据取并集。
    const readUnit = async (idx) => {
      await evaluate(`(() => {
        const li = document.querySelectorAll('#unitList li')[${idx}]
        li?.click()
      })()`)
      await sleep(1200)
      return evaluate(`(async () => {
        const reader = document.getElementById('unitReader')
        if (!reader || reader.hidden) return { open: false }
        const body = reader.querySelector('.rbody')
        const imgs = body ? [...body.querySelectorAll('img')] : []
        // 正文图片是 loading="lazy"（render.js:92 / md-render.js:107 都这么建元素）：
        // 视口外根本不发请求，complete 永远 false。而且滚动容器不一定是
        // #unitReader 本身（CSS 可能让 .rbody 或文档滚动），写 reader.scrollTop
        // 有可能完全不动 —— 实测就是这么卡住的：图一张没进视口，0/2「仍在加载」。
        // scrollIntoView 不假设谁是滚动容器，一路把祖先前滚到位，最稳。
        for (const im of imgs) {
          im.scrollIntoView({ block: 'center' })
          await new Promise((r) => setTimeout(r, 120))
        }
        // 有截止时间的轮询，不用 img.decode()：decode() 对一张请求永远挂着的图
        // 返回的 promise 永不 settle，会把整个探针拖死（实测静默卡了 30 分钟）。
        const waitAll = async (ms) => {
          const deadline = Date.now() + ms
          while (imgs.some((im) => !im.complete) && Date.now() < deadline) {
            await new Promise((r) => setTimeout(r, 100))
          }
        }
        await waitAll(6000)
        // 还剩没落定的：显式把 lazy 改成 eager 并重挂 src，把「图片本身能不能取到
        // 并解码」和「有没有滚到视口」这两件事分开。真坏图在这一步仍然会 0 宽。
        let forced = 0
        if (imgs.some((im) => !im.complete)) {
          for (const im of imgs.filter((x) => !x.complete)) {
            forced += 1
            im.loading = 'eager'
            const src = im.getAttribute('src')
            im.removeAttribute('src')
            im.setAttribute('src', src)
          }
          await waitAll(6000)
        }
        return {
          open: true,
          title: reader.querySelector('.rtitle')?.textContent ?? '',
          chars: (body?.textContent ?? '').trim().length,
          headings: body ? body.querySelectorAll('h1,h2,h3,h4').length : 0,
          blocks: body ? body.querySelectorAll('p,li,table,pre,blockquote').length : 0,
          imgTotal: imgs.length,
          imgOk: imgs.filter((im) => im.naturalWidth > 0).length,
          imgPending: imgs.filter((im) => !im.complete).length,
          forced,
          badSrcs: imgs.filter((im) => im.complete && im.naturalWidth === 0)
            .map((im) => im.getAttribute('src')).slice(0, 3),
          hasProgress: !!reader.querySelector('#unitProgress'),
          progressText: reader.querySelector('#unitProgress')?.textContent ?? '',
        }
      })()`)
    }

    const unitCount = await evaluate(`document.querySelectorAll('#unitList li').length`)
    const sampleCount = Math.min(3, Math.max(1, unitCount))
    const reads = []
    for (let i = 0; i < sampleCount; i++) reads.push(await readUnit(i))

    const first = reads[0]
    check('⑤ 阅读器打开', first.open === true)
    check('⑤ 正文非空', reads.some((r) => r.chars > 40),
      reads.map((r) => `${r.chars}字`).join(' / '))
    check('⑤ 正文被解析成块级结构', reads.some((r) => r.blocks > 0),
      reads.map((r) => r.blocks).join(' / '))
    check('⑤ 资料里有标题层级渲染', reads.some((r) => r.headings >= 1),
      `${sampleCount} 个单元里最多 ${Math.max(...reads.map((r) => r.headings))} 个 h`)
    check('⑤ 有阅读进度条', first.hasProgress, first.progressText)

    const imgTotal = reads.reduce((n, r) => n + r.imgTotal, 0)
    const imgOk = reads.reduce((n, r) => n + r.imgOk, 0)
    const bad = reads.flatMap((r) => r.badSrcs)
    if (imgTotal > 0) {
      const pending = reads.reduce((n, r) => n + r.imgPending, 0)
      check('⑤ 正文图片全部加载成功', imgOk === imgTotal,
        `${imgOk}/${imgTotal}${pending ? ` 仍在加载 ${pending}` : ''}${bad.length ? ` 坏图：${bad.join(', ')}` : ''}`)
    } else {
      ok('⑤ 抽检的单元无正文图片（无裁图）', '跳过图片检查')
    }
    console.log(`   抽检 ${sampleCount}/${unitCount} 个单元：${reads.map((r) => `「${String(r.title).slice(0, 12)}」${r.chars}字/${r.headings}标题/${r.imgTotal}图`).join('，')}`)
  }

  console.log('\n④ 控制台无未捕获异常')
  {
    const real = pageErrors.filter((e) => e && !/favicon/i.test(e))
    check('④ 无 page error', real.length === 0, real.slice(0, 2).map((e) => e.split('\n')[0]).join(' | '))
  }

  const p1 = await shot('after-import')
  console.log(`\n截图：${p1}`)
} finally {
  try { chrome.kill() } catch { /* ignore */ }
  try { server.kill() } catch { /* ignore */ }
  if (!KEEP) {
    // 临时库在 os.tmpdir 下，系统会回收；这里只清截图 profile 之外的东西。
  }
}

console.log('─'.repeat(64))
if (fail === 0) {
  console.log(`✔ ui-probe-import：${pass} 项全部通过`)
  process.exit(0)
}
console.log(`✘ ui-probe-import：${fail} / ${pass + fail} 项失败`)
process.exit(1)
