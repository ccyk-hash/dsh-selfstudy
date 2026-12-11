/**
 * 一次性截图脚本：给 M4.1 交付说明抓统计页的几张图。
 *
 * `node scripts/shot-m4.mjs --url http://127.0.0.1:4188/selfstudy/ --out D:/tmp/shots-m4`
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

const URL_TARGET = argOf('--url', 'http://127.0.0.1:4188/selfstudy/')
const OUT = argOf('--out', join(process.cwd(), '_tmp/shots-m4'))
const PORT = Number(argOf('--port', '9373'))
const CHROME = argOf('--chrome', 'C:/Program Files/Google/Chrome/Application/chrome.exe')

mkdirSync(OUT, { recursive: true })

const chrome = spawn(CHROME, [
  '--headless=new', `--remote-debugging-port=${PORT}`, '--no-first-run',
  '--no-default-browser-check', '--disable-gpu', '--hide-scrollbars',
  `--user-data-dir=${join(OUT, 'profile')}`, '--window-size=1440,1400', 'about:blank',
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
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true })
    ws.addEventListener('error', reject, { once: true })
  })
  ws.addEventListener('message', (event) => {
    const msg = JSON.parse(event.data)
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id)
      pending.delete(msg.id)
      if (msg.error) reject(new Error(msg.error.message))
      else resolve(msg.result)
    }
  })

  const { targetId } = await send('Target.createTarget', { url: 'about:blank' })
  const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true })
  const call = (m, p) => send(m, p, sessionId)
  await call('Page.enable')
  await call('Runtime.enable')
  await call('Page.navigate', { url: URL_TARGET })
  await sleep(2600)

  const evaluate = async (expression) => {
    const res = await call('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })
    if (res.exceptionDetails) throw new Error(res.exceptionDetails.exception?.description ?? res.exceptionDetails.text)
    return res.result.value
  }
  const shot = async (name, selector) => {
    let clip
    if (selector) {
      const box = await evaluate(`(() => {
        const el = document.querySelector(${JSON.stringify(selector)})
        if (!el) return null
        const r = el.getBoundingClientRect()
        return { x: r.x, y: r.y, width: r.width, height: r.height }
      })()`)
      if (box && box.width > 0) clip = { ...box, scale: 1 }
    }
    const { data } = await call('Page.captureScreenshot', {
      format: 'png', captureBeyondViewport: true, ...(clip ? { clip } : {}),
    })
    writeFileSync(join(OUT, `${name}.png`), Buffer.from(data, 'base64'))
    console.log('saved', name)
  }

  // 选一个有考纲权重的学科，再进统计页
  await evaluate(`(async () => {
    const sleep = (ms) => new Promise(r => setTimeout(r, ms))
    const sel = document.getElementById('subjectSel')
    sel.value = 'biochem'
    sel.dispatchEvent(new Event('change'))
    await sleep(1000)
  })()`)

  await evaluate(`document.querySelector('#tabs button[data-tab="stats"]').click()`)
  await sleep(1400)
  await shot('stats-all', '#panel-stats')

  await evaluate(`document.getElementById('stScopeOne').click()`)
  await sleep(1200)
  await shot('stats-subject', '#panel-stats')

  // 移动端宽度：确认四张图不横向溢出
  await call('Emulation.setDeviceMetricsOverride', {
    width: 390, height: 844, deviceScaleFactor: 2, mobile: true,
  })
  await sleep(600)
  await evaluate(`document.getElementById('stScopeAll').click()`)
  await sleep(1200)
  const overflow = await evaluate(`(() => {
    const de = document.documentElement
    return { scrollW: de.scrollWidth, clientW: de.clientWidth }
  })()`)
  console.log('mobile overflow check', JSON.stringify(overflow))
  await shot('stats-mobile', '#panel-stats')

  console.log('done →', OUT)
} catch (error) {
  console.error('shot failed:', error?.stack ?? error)
  process.exitCode = 1
} finally {
  try { ws?.close() } catch { /* gone */ }
  chrome.kill()
}
