/**
 * 一次性 UI 探针：S3.2 考纲工作台在 1280×800 / 390×844 下的排版体检。
 *
 * `node scripts/ui-probe-s32.mjs --url http://127.0.0.1:4191/ --out D:/tmp/shots-s32`
 *
 * 只读：切页签、展开「提取设置」、点「按证据起草」弹预览，**不点确认应用**。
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

const URL_TARGET = argOf('--url', 'http://127.0.0.1:4191/')
const OUT = argOf('--out', join(process.cwd(), '_tmp/shots-s32'))
const PORT = Number(argOf('--port', '9377'))
const CHROME = argOf('--chrome', 'C:/Program Files/Google/Chrome/Application/chrome.exe')
const SUBJECT = argOf('--subject', 'biochem')

mkdirSync(OUT, { recursive: true })

const chrome = spawn(CHROME, [
  '--headless=new', `--remote-debugging-port=${PORT}`, '--no-first-run',
  '--no-default-browser-check', '--disable-gpu', '--hide-scrollbars',
  `--user-data-dir=${join(OUT, 'profile')}`, '--window-size=1280,800', 'about:blank',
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
  const call = (m, pp) => send(m, pp, sessionId)
  await call('Page.enable')
  await call('Runtime.enable')
  const logs = []
  ws.addEventListener('message', (event) => {
    const msg = JSON.parse(event.data)
    if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') {
      logs.push((msg.params.args ?? []).map((a) => a.value ?? a.description ?? '').join(' '))
    }
    if (msg.method === 'Runtime.exceptionThrown') {
      logs.push(String(msg.params?.exceptionDetails?.exception?.description ?? msg.params?.exceptionDetails?.text ?? ''))
    }
  })
  const evaluate = async (expression) => {
    const res = await call('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })
    if (res.exceptionDetails) throw new Error(res.exceptionDetails.exception?.description ?? res.exceptionDetails.text)
    return res.result.value
  }
  await call('Emulation.setDeviceMetricsOverride',
    { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false })
  await call('Page.navigate', { url: URL_TARGET })
  await sleep(1800)

  const shot = async (name, sel) => {
    const box = await evaluate(`(() => {
      const el = document.querySelector(${JSON.stringify(sel)})
      if (!el) return null
      el.scrollIntoView({ block: 'center' })
      const r = el.getBoundingClientRect()
      return { x: r.x + scrollX, y: r.y + scrollY, width: r.width, height: r.height }
    })()`)
    if (!box) { console.log('MISS', name, sel); return }
    const { data } = await call('Page.captureScreenshot', {
      format: 'png',
      clip: { x: box.x, y: box.y, width: Math.max(1, box.width), height: Math.max(1, box.height), scale: 1 },
      captureBeyondViewport: true,
    })
    writeFileSync(join(OUT, `${name}.png`), Buffer.from(data, 'base64'))
    console.log('saved', name)
  }

  // 切到「资料」页签
  await evaluate(`(() => {
    const btn = [...document.querySelectorAll('.tabs button, nav button')]
      .find((b) => b.textContent.trim() === '资料')
    btn?.click()
  })()`)
  await sleep(1200)

  const info = await evaluate(`(() => {
    const sel = document.getElementById('resChapterHint')
    const btn = document.getElementById('resAutoChapter')
    return {
      hasSelect: !!sel,
      options: sel ? sel.options.length : 0,
      value: sel ? sel.value : '',
      hasButton: !!btn,
      unitHead: document.getElementById('unitHead')?.textContent ?? '',
      overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    }
  })()`)
  console.log('INFO', JSON.stringify(info))
  await shot('docs-chapter', '#panel-docs')

  // 选「第 5 章」→ 后端应落 manual
  const changed = await evaluate(`(async () => {
    const sel = document.getElementById('resChapterHint')
    const before = document.getElementById('unitHead')?.textContent ?? ''
    sel.value = 'ch05'
    sel.dispatchEvent(new Event('change', { bubbles: true }))
    await new Promise((r) => setTimeout(r, 1200))
    return { before, after: document.getElementById('unitHead')?.textContent ?? '', log: document.getElementById('impLog')?.textContent ?? '' }
  })()`)
  console.log('CHANGE', JSON.stringify(changed))
  await shot('docs-chapter-saved', '#panel-docs')
  await shot('docs-vault-header', '#resAutoChapter')
  const hdr = await evaluate(`(() => {
    const btn = document.getElementById('resAutoChapter')
    const cb = document.getElementById('resArchived')
    const r = btn ? btn.getBoundingClientRect() : null
    return { text: btn?.textContent ?? '', w: r ? Math.round(r.width) : 0, visible: !!btn && r.width > 0, archived: !!cb }
  })()`)
  console.log('HEADER', JSON.stringify(hdr))
  console.log('CONSOLE_ERRORS', JSON.stringify(logs))
} finally {
  try { ws?.close() } catch { /* gone */ }
  chrome.kill()
}
