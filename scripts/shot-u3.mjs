/**
 * U3 视觉取证：今日折叠块、审核行内三键、自学工具条、阅读器吸顶条、检索框、骨架屏。
 * node scripts/shot-u3.mjs --url http://127.0.0.1:4189/selfstudy/ --out <abs>
 */
import { spawn } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'

const args = process.argv.slice(2)
const argOf = (n, d) => { const i = args.indexOf(n); return i >= 0 && args[i + 1] ? args[i + 1] : d }
const URL_TARGET = argOf('--url', 'http://127.0.0.1:4189/selfstudy/')
const OUT = argOf('--out', join(process.cwd(), '_tmp/shot-u3'))
const PORT = Number(argOf('--port', '9421'))
const CHROME = argOf('--chrome', 'C:/Program Files/Google/Chrome/Application/chrome.exe')
mkdirSync(OUT, { recursive: true })

const chrome = spawn(CHROME, [
  '--headless=new', `--remote-debugging-port=${PORT}`, '--no-first-run',
  '--no-default-browser-check', '--disable-gpu', '--hide-scrollbars',
  `--user-data-dir=${join(OUT, 'profile')}`, '--window-size=1440,980', 'about:blank',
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
  await new Promise((res, rej) => {
    ws.addEventListener('open', res, { once: true })
    ws.addEventListener('error', rej, { once: true })
  })
  ws.addEventListener('message', (e) => {
    const msg = JSON.parse(e.data)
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
  await call('Emulation.setDeviceMetricsOverride', { width: 1440, height: 980, deviceScaleFactor: 1, mobile: false })
  await call('Page.navigate', { url: URL_TARGET })
  await sleep(3200)

  const evaluate = async (expression) => {
    const res = await call('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })
    if (res.exceptionDetails) throw new Error(res.exceptionDetails.exception?.description ?? res.exceptionDetails.text)
    return res.result.value
  }
  const setTheme = async (scheme) => {
    await call('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: scheme }] })
    await sleep(400)
  }
  const shot = async (name) => {
    const { data } = await call('Page.captureScreenshot', { format: 'png' })
    const file = join(OUT, `${name}.png`)
    writeFileSync(file, Buffer.from(data, 'base64'))
    console.log('shot', file)
  }
  const click = async (sel) => {
    const box = await evaluate(`(() => { const el = document.querySelector(${JSON.stringify(sel)}); if (!el) return null
      const r = el.getBoundingClientRect(); if (!r.width && !r.height) return null
      return { x: r.x + r.width / 2, y: r.y + r.height / 2 } })()`)
    if (!box) return false
    await call('Input.dispatchMouseEvent', { type: 'mouseMoved', x: box.x, y: box.y })
    await call('Input.dispatchMouseEvent', { type: 'mousePressed', x: box.x, y: box.y, button: 'left', clickCount: 1 })
    await call('Input.dispatchMouseEvent', { type: 'mouseReleased', x: box.x, y: box.y, button: 'left', clickCount: 1 })
    await sleep(400)
    return true
  }

  for (const scheme of ['light', 'dark']) {
    await setTheme(scheme)

    // ① 今日：维护块默认收起
    await evaluate(`document.querySelector('#tabs button[data-tab="today"]').click()`)
    await sleep(900)
    await evaluate(`(() => { const d = document.getElementById('todayMaint'); if (d) d.open = false; return true })()`)
    await sleep(300)
    await shot(`${scheme}-today-collapsed`)

    // ② 审核预览：行内 ✓/✕/✎
    await evaluate(`(async () => {
      const subjectId = document.getElementById('subjectSel')?.value || ''
      await fetch('./api/card/new', { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ subjectId, front: '取证卡 ' + Date.now(), back: '取证背面', kind: 'fact', tags: 'shot', audit: 'pending' }) })
      return true
    })()`)
    await evaluate(`document.querySelector('#tabs button[data-tab="audit"]').click()`)
    await sleep(1200)
    await shot(`${scheme}-audit-rowops`)

    // ③ 复习预览：模糊与揭晓
    await evaluate(`document.querySelector('#tabs button[data-tab="review"]').click()`)
    await sleep(900)
    await shot(`${scheme}-review-blurred`)
    await click('#reviewPreview .spoiler')
    await shot(`${scheme}-review-revealed`)

    // ④ 自学工具条：三个抽屉
    await evaluate(`document.querySelector('#tabs button[data-tab="study"]').click()`)
    await sleep(1200)
    await evaluate(`(() => {
      if (!document.querySelector('#treeList .tbody:not([hidden]) .tunit')) document.querySelector('#treeList .thead')?.click()
      return true
    })()`)
    await sleep(400)
    await evaluate(`document.querySelector('#treeList .tbody:not([hidden]) .tunit')?.click()`)
    await sleep(1600)
    await click('#lesToolTabs button[data-tool="ask"]')
    await sleep(400)
    await shot(`${scheme}-study-ask`)
    await click('#lesToolTabs button[data-tool="feyn"]')
    await sleep(400)
    await shot(`${scheme}-study-feyn`)
    await click('#lesToolsHide')
    await sleep(300)

    // ⑤ 阅读器吸顶工具条
    await evaluate(`document.querySelector('#tabs button[data-tab="docs"]').click()`)
    await sleep(1200)
    await evaluate(`document.querySelector('#resList li, #resList .ritem, #resList > *')?.click()`)
    await sleep(1200)
    await evaluate(`document.querySelector('#unitList li[data-unit]')?.click()`)
    await sleep(1200)
    await shot(`${scheme}-reader-bar`)
    await evaluate(`(() => { const r = document.getElementById('unitReader'); if (r) { r.scrollTop = Math.round((r.scrollHeight - r.clientHeight) * 0.5); r.dispatchEvent(new Event('scroll')) } return true })()`)
    await sleep(400)
    await shot(`${scheme}-reader-scrolled`)

    // ⑥ 检索框：清空按钮 + 结果
    await evaluate(`document.querySelector('#tabs button[data-tab="search"]').click()`)
    await sleep(600)
    await evaluate(`(() => { const i = document.getElementById('seQuery'); i.value = '葡萄糖'; i.dispatchEvent(new Event('input', { bubbles: true })); return true })()`)
    await sleep(900)
    await shot(`${scheme}-search-wrap`)

    // ⑦ 骨架屏（清掉已加载缓存后切到题库）
    await evaluate(`document.querySelector('#tabs button[data-tab="cards"]').click()`)
    await sleep(1500)
    await shot(`${scheme}-cards`)
  }

  // 清理取证卡
  await evaluate(`(async () => {
    const res = await fetch('./api/cards?q=取证卡&audit=pending')
    const data = await res.json()
    for (const c of (data.cards ?? [])) {
      await fetch('./api/card/delete', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ cardId: c.id }) })
    }
    return true
  })()`)
} catch (error) {
  console.error('shot failed:', error?.stack ?? error)
  process.exitCode = 1
} finally {
  try { ws?.close() } catch { /* gone */ }
  chrome.kill()
}
