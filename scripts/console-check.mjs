/**
 * 快速控制台体检：起一个 headless Chrome，打开页面，抓 window.onerror / console.error / 资源 404。
 *
 * `NO_PROXY="127.0.0.1,localhost" node scripts/console-check.mjs --url <url> [--port 9430]`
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
const PORT = Number(argOf('--port', '9430'))
const CHROME = argOf('--chrome', 'C:/Program Files/Google/Chrome/Application/chrome.exe')
const OUT = join(process.cwd(), '_tmp', 'console-check')
mkdirSync(OUT, { recursive: true })

const chrome = spawn(CHROME, [
  '--headless=new', `--remote-debugging-port=${PORT}`, '--no-first-run',
  '--no-default-browser-check', '--disable-gpu', '--hide-scrollbars',
  `--user-data-dir=${join(OUT, 'profile')}`, '--window-size=1440,1100', 'about:blank',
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

const events = []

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
      const d = data.params.exceptionDetails
      events.push(`EXCEPTION ${d.exception?.description ?? d.text}`)
    }
    if (data.method === 'Runtime.consoleAPICalled' && ['error', 'warning'].includes(data.params.type)) {
      events.push(`console.${data.params.type} ${data.params.args.map((a) => a.value ?? a.description ?? a.type).join(' ')}`)
    }
    if (data.method === 'Log.entryAdded' && ['error', 'warning'].includes(data.params.entry.level)) {
      events.push(`log.${data.params.entry.level} ${data.params.entry.text} ${data.params.entry.url ?? ''}`)
    }
  }

  const { targetId } = await send('Target.createTarget', { url: 'about:blank' })
  const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true })
  await send('Runtime.enable', {}, sessionId)
  await send('Log.enable', {}, sessionId)
  await send('Page.enable', {}, sessionId)
  await send('Page.navigate', { url: URL_TARGET }, sessionId)
  await sleep(3500)
  const out = await send('Runtime.evaluate', {
    expression: `JSON.stringify({ ready: document.readyState, tabs: document.querySelectorAll('#tabs button').length, cards: !!document.querySelector('#panel-cards') })`,
    returnByValue: true,
  }, sessionId)
  console.log('page:', out.result.value)
  console.log(events.length ? events.join('\n') : 'clean: 无 error/warning')
} finally {
  ws?.close()
  chrome.kill()
}
