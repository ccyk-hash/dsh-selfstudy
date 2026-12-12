/**
 * U4.2 双视口零横向溢出核验：1280×800 与 390×844 下遍历 11 个面板。
 *
 * `NO_PROXY="127.0.0.1,localhost" node scripts/ui-probe-u4.mjs --url http://127.0.0.1:4189/selfstudy/ --out <绝对路径>`
 *
 * 覆盖 DoD：
 * 1. 每个面板 `document.documentElement.scrollWidth <= window.innerWidth`（容差 1px）；
 * 2. `.split` 单列折行后不产生横向滚动容器（容器 scrollWidth <= clientWidth + 1）；
 * 3. 窄屏下 `.odock` 按钮触控高度 >= 44px；
 * 4. 桌面态 `main` 底部仍有 >= 96px 安全区；
 * 5. 全程 console 无 error / 未捕获异常。
 */
import { spawn } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'

const args = process.argv.slice(2)
const argOf = (name, fallback) => {
  const i = args.indexOf(name)
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback
}
const URL_TARGET = argOf('--url', 'http://127.0.0.1:4189/selfstudy/')
const OUT = argOf('--out', join(process.cwd(), '_tmp/probe-u4'))
const PORT = Number(argOf('--port', '9416'))
const CHROME = argOf('--chrome', 'C:/Program Files/Google/Chrome/Application/chrome.exe')
mkdirSync(OUT, { recursive: true })

const results = []
const ok = (n, d = '') => { results.push({ pass: true, n, d }); console.log(`  ✔ ${n}${d ? ` — ${d}` : ''}`) }
const bad = (n, d = '') => { results.push({ pass: false, n, d }); console.log(`  ✘ ${n}${d ? ` — ${d}` : ''}`) }
const eq = (n, got, want, d = '') => (JSON.stringify(got) === JSON.stringify(want)
  ? ok(n, d || JSON.stringify(got)) : bad(n, `期望 ${JSON.stringify(want)} 实际 ${JSON.stringify(got)}`))

const TABS = ['today', 'audit', 'review', 'cards', 'docs', 'syllabus', 'study', 'mistakes', 'exam', 'stats', 'search']
const VIEWPORTS = [
  { name: '1280x800', width: 1280, height: 800 },
  { name: '390x844', width: 390, height: 844 },
]

const chrome = spawn(CHROME, [
  '--headless=new', `--remote-debugging-port=${PORT}`, '--no-first-run',
  '--no-default-browser-check', '--disable-gpu', '--hide-scrollbars',
  `--user-data-dir=${join(OUT, 'profile')}`, 'about:blank',
], { stdio: 'ignore' })

let ws
let nextId = 1
const pending = new Map()
const send = (method, params = {}, sessionId) => {
  const id = nextId++
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject })
    ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }))
  })
}

const consoleErrors = []

try {
  let browserWs = ''
  for (let i = 0; i < 80 && !browserWs; i += 1) {
    try {
      const info = await (await fetch(`http://127.0.0.1:${PORT}/json/version`)).json()
      browserWs = info.webSocketDebuggerUrl
    } catch { await sleep(250) }
  }
  if (!browserWs) throw new Error('chrome did not start')

  ws = new WebSocket(browserWs)
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej })
  ws.onmessage = (msg) => {
    const data = JSON.parse(msg.data)
    if (data.id && pending.has(data.id)) {
      const p = pending.get(data.id)
      pending.delete(data.id)
      if (data.error) p.reject(new Error(data.error.message))
      else p.resolve(data.result)
      return
    }
    if (data.method === 'Runtime.exceptionThrown') {
      consoleErrors.push(data.params.exceptionDetails.exception?.description ?? data.params.exceptionDetails.text)
    }
    if (data.method === 'Runtime.consoleAPICalled' && data.params.type === 'error') {
      consoleErrors.push(data.params.args.map((a) => a.value ?? a.description ?? a.type).join(' '))
    }
  }

  const { targetId } = await send('Target.createTarget', { url: 'about:blank' })
  const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true })
  await send('Runtime.enable', {}, sessionId)
  await send('Page.enable', {}, sessionId)

  const evaluate = async (expression) => {
    const out = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, sessionId)
    if (out.exceptionDetails) throw new Error(out.exceptionDetails.exception?.description ?? out.exceptionDetails.text)
    return out.result.value
  }

  for (const vp of VIEWPORTS) {
    console.log(`\n视口 ${vp.name}`)
    await send('Emulation.setDeviceMetricsOverride', {
      width: vp.width, height: vp.height, deviceScaleFactor: 1, mobile: false,
    }, sessionId)
    await send('Page.navigate', { url: URL_TARGET }, sessionId)
    await sleep(3200)

    for (const tab of TABS) {
      await evaluate(`document.querySelector('#tabs button[data-tab="${tab}"]')?.click()`)
      await sleep(700)
      const m = await evaluate(`(() => {
        const de = document.documentElement
        const splits = [...document.querySelectorAll('#view .split')].map((el) => ({
          over: el.scrollWidth - el.clientWidth,
          display: getComputedStyle(el).display,
        }))
        const dock = [...document.querySelectorAll('.odock button')].map((b) => b.getBoundingClientRect().height)
        const mainBottom = (() => {
          const main = document.querySelector('main')
          if (!main) return null
          const cs = getComputedStyle(main)
          return parseInt(cs.paddingBottom, 10) || 0
        })()
        return {
          docOver: de.scrollWidth - window.innerWidth,
          innerWidth: window.innerWidth,
          scrollWidth: de.scrollWidth,
          splits,
          dockMin: dock.length ? Math.min(...dock) : null,
          mainBottom,
        }
      })()`)

      eq(`${vp.name} · ${tab} 无横向溢出`, m.docOver <= 1, true, `scrollWidth ${m.scrollWidth} / inner ${m.innerWidth}`)
      const splitOver = m.splits.filter((s) => s.over > 1)
      eq(`${vp.name} · ${tab} .split 不横向滚动`, splitOver.length === 0, true, JSON.stringify(splitOver))
      if (vp.width >= 900) {
        eq(`${vp.name} · main 底部安全区 >= 96px`, m.mainBottom >= 96, true, `${m.mainBottom}px`)
      }
    }

    // `.odock` 触控高度：需要打开浮层才有按钮
    await evaluate(`document.querySelector('#goReview')?.click()`)
    await sleep(1400)
    const dock = await evaluate(`(() => {
      const btns = [...document.querySelectorAll('.odock button')]
      return { count: btns.length, min: btns.length ? Math.min(...btns.map((b) => b.getBoundingClientRect().height)) : null }
    })()`)
    if (dock.count) eq(`${vp.name} · .odock 按钮高度 >= 44px`, dock.min >= 44, true, `${dock.min}px / ${dock.count} 个`)
    else bad(`${vp.name} · .odock 按钮高度 >= 44px`, '浮层里没有 .odock 按钮')
    await evaluate(`document.querySelector('#ovExit')?.click()`)
    await sleep(600)
  }

  eq('控制台零报错', consoleErrors.length === 0, true, consoleErrors.slice(0, 3).join(' | '))
} catch (error) {
  bad('探针异常', error.message)
} finally {
  const passed = results.filter((r) => r.pass).length
  writeFileSync(join(OUT, 'result.json'), JSON.stringify({ results, passed, total: results.length }, null, 2), 'utf8')
  console.log(`\n${passed === results.length ? '全部通过' : '存在失败'}：${passed}/${results.length}`)
  ws?.close()
  chrome.kill()
  process.exitCode = passed === results.length ? 0 : 1
}
