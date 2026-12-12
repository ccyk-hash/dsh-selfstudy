/**
 * 页面横向溢出定位：给定标签页，列出越界元素（right > innerWidth + 1 或 scrollWidth 溢出）。
 *
 * `NO_PROXY="127.0.0.1,localhost" node scripts/find-overflow.mjs --url ... --tabs study,mistakes,exam --width 390`
 */
import { spawn } from 'node:child_process'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'

const args = process.argv.slice(2)
const argOf = (name, fallback) => {
  const i = args.indexOf(name)
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback
}
const URL_TARGET = argOf('--url', 'http://127.0.0.1:4189/selfstudy/')
const TABS = argOf('--tabs', 'study').split(',')
const WIDTH = Number(argOf('--width', '390'))
const PORT = Number(argOf('--port', '9450'))
const CHROME = argOf('--chrome', 'C:/Program Files/Google/Chrome/Application/chrome.exe')
const OUT = join(process.cwd(), '_tmp', 'overflow')
mkdirSync(OUT, { recursive: true })

const chrome = spawn(CHROME, [
  '--headless=new', `--remote-debugging-port=${PORT}`, '--no-first-run', '--no-default-browser-check',
  '--disable-gpu', '--hide-scrollbars', `--user-data-dir=${join(OUT, 'profile')}`, 'about:blank',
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

try {
  let browserWs = ''
  for (let i = 0; i < 80 && !browserWs; i += 1) {
    try {
      const info = await (await fetch(`http://127.0.0.1:${PORT}/json/version`)).json()
      browserWs = info.webSocketDebuggerUrl
    } catch { await sleep(250) }
  }
  ws = new WebSocket(browserWs)
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej })
  ws.onmessage = (msg) => {
    const data = JSON.parse(msg.data)
    if (data.id && pending.has(data.id)) {
      const p = pending.get(data.id)
      pending.delete(data.id)
      if (data.error) p.reject(new Error(data.error.message))
      else p.resolve(data.result)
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

  await send('Emulation.setDeviceMetricsOverride', { width: WIDTH, height: 844, deviceScaleFactor: 1, mobile: false }, sessionId)
  await send('Page.navigate', { url: URL_TARGET }, sessionId)
  await sleep(3000)

  for (const tab of TABS) {
    await evaluate(`document.querySelector('#tabs button[data-tab="${tab}"]')?.click()`)
    await sleep(900)
    const rows = await evaluate(`(() => {
      const iw = window.innerWidth
      const out = []
      for (const el of document.querySelectorAll('#view *')) {
        const r = el.getBoundingClientRect()
        if (r.width === 0) continue
        const overRight = Math.round(r.right - iw)
        const overScroll = el.scrollWidth - el.clientWidth
        if (overRight > 1 || overScroll > 1) {
          out.push({
            tag: el.tagName.toLowerCase(),
            id: el.id || '',
            cls: (el.className || '').toString().slice(0, 40),
            right: Math.round(r.right),
            width: Math.round(r.width),
            overRight,
            overScroll,
            text: (el.textContent || '').trim().slice(0, 24),
          })
        }
      }
      return { iw, docScroll: document.documentElement.scrollWidth, rows: out.slice(0, 25) }
    })()`)
    console.log(`\n== ${tab} inner=${rows.iw} doc=${rows.docScroll}`)
    for (const r of rows.rows) console.log(JSON.stringify(r))
  }
} finally {
  ws?.close()
  chrome.kill()
}
