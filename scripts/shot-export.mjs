/**
 * 数据逃生舱截图：`node scripts/shot-export.mjs --url ... --out _tmp/shot/export.png`
 *
 * 只读：只切到「今日」页并滚动到导出区块，不点任何导出按钮（点按钮会真下载文件）。
 */
import { spawn } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'

const args = process.argv.slice(2)
const argOf = (n, d) => { const i = args.indexOf(n); return i >= 0 && args[i + 1] ? args[i + 1] : d }
const URL_TARGET = argOf('--url', 'http://127.0.0.1:4199/selfstudy/')
const OUT = resolve(argOf('--out', join(process.cwd(), '_tmp/shot/export.png')))
const PORT = Number(argOf('--port', '9391'))
const CHROME = argOf('--chrome', 'C:/Program Files/Google/Chrome/Application/chrome.exe')
const WIDTH = Number(argOf('--width', '1440'))
const HEIGHT = Number(argOf('--height', '1000'))
mkdirSync(dirname(OUT), { recursive: true })

const chrome = spawn(CHROME, [
  '--headless=new', `--remote-debugging-port=${PORT}`, '--no-first-run', '--disable-gpu',
  '--hide-scrollbars', '--force-device-scale-factor=1',
  // profile 目录按端口分开：同一 profile 被另一个 Chrome 占用时，新实例会静默退出，
  // 调试端口起不来，随后 fetch /json/version 拿不到 ws 地址，报 "Invalid URL"。
  `--user-data-dir=${join(dirname(OUT), `profile-${PORT}`)}`, `--window-size=${WIDTH},${HEIGHT}`, 'about:blank',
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
    try { browserWs = (await (await fetch(`http://127.0.0.1:${PORT}/json/version`)).json()).webSocketDebuggerUrl }
    catch { await sleep(250) }
  }
  ws = new WebSocket(browserWs)
  await new Promise((res, rej) => {
    ws.addEventListener('open', res, { once: true })
    ws.addEventListener('error', rej, { once: true })
  })
  ws.addEventListener('message', (event) => {
    const msg = JSON.parse(event.data)
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id)
      pending.delete(msg.id)
      if (msg.error) reject(new Error(msg.error.message)); else resolve(msg.result)
    }
  })
  const { targetId } = await send('Target.createTarget', { url: 'about:blank' })
  const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true })
  const call = (m, p) => send(m, p, sessionId)
  await call('Page.enable')
  await call('Runtime.enable')
  await call('Emulation.setDeviceMetricsOverride', { width: WIDTH, height: HEIGHT, deviceScaleFactor: 1, mobile: false })
  await call('Page.navigate', { url: URL_TARGET })
  await sleep(2800)
  const run = async (expr) => {
    const res = await call('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true })
    if (res.exceptionDetails) throw new Error(res.exceptionDetails.exception?.description ?? res.exceptionDetails.text)
    return res.result.value
  }
  await run(`document.querySelector('#tabs button[data-tab="today"]').click()`)
  await sleep(900)
  // 滚到导出区块，让「数据逃生舱」标题落在视口顶部附近。
  await run(`(() => {
    const h = [...document.querySelectorAll('h2')].find((el) => el.textContent.includes('数据逃生舱'))
    if (h) h.scrollIntoView({ block: 'center' })
    return h ? h.textContent : null
  })()`)
  await sleep(600)
  const shot = await call('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false })
  writeFileSync(OUT, Buffer.from(shot.data, 'base64'))
  console.log(`saved ${OUT}`)
} finally {
  try { ws?.close() } catch { /* gone */ }
  chrome.kill()
}
