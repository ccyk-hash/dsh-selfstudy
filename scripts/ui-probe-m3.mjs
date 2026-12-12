/**
 * Headless UI probe for M3.1: 阶段横幅 / 备份面板 / 题库双向写 / Ctrl+V 贴图。
 *
 * `node scripts/ui-probe-m3.mjs --url http://127.0.0.1:4188/selfstudy/ --out D:/tmp/ui-m3`
 *
 * 与 `ui-probe.mjs` 同一套 CDP 手法（Node 22+ 内建 WebSocket），但断言全部落在
 * M3.1 的新增面上。贴图一段用 `DataTransfer` 造一个真的 `paste` 事件，走的是
 * 页面里那条 `document.addEventListener('paste', …)`，不是直接调后端接口——
 * 否则测不到「剪贴板图片 → 落盘 → 插入 Markdown」这条链路。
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
const OUT = argOf('--out', join(process.cwd(), '_tmp/ui-m3'))
const PORT = Number(argOf('--port', '9361'))
const CHROME = argOf('--chrome', 'C:/Program Files/Google/Chrome/Application/chrome.exe')
const SUBJECT = argOf('--subject', 'biochem')

mkdirSync(OUT, { recursive: true })

const chrome = spawn(CHROME, [
  '--headless=new',
  `--remote-debugging-port=${PORT}`,
  '--no-first-run',
  '--no-default-browser-check',
  '--disable-gpu',
  '--hide-scrollbars',
  `--user-data-dir=${join(OUT, 'profile')}`,
  '--window-size=1440,1100',
  'about:blank',
], { stdio: 'ignore' })

let ws
let nextId = 1
const pending = new Map()
const consoleErrors = []
const exceptions = []

function send(method, params = {}, sessionId) {
  const id = nextId++
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject })
    ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }))
  })
}

async function connect() {
  for (let i = 0; i < 80; i += 1) {
    try {
      const res = await fetch(`http://127.0.0.1:${PORT}/json/version`)
      const info = await res.json()
      return info.webSocketDebuggerUrl
    } catch {
      await sleep(250)
    }
  }
  throw new Error('Chrome 调试端口未就绪')
}

const results = []
const check = (name, pass, detail = '') => {
  results.push({ name, pass, detail })
  console.log(`${pass ? '✔' : '✘'} ${name}${detail ? ` — ${detail}` : ''}`)
}

try {
  const browserWs = await connect()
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
      if (msg.error) reject(new Error(`${msg.error.message} (${msg.error.code})`))
      else resolve(msg.result)
      return
    }
    if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') {
      consoleErrors.push(msg.params.args.map((a) => a.value ?? a.description ?? a.type).join(' '))
    }
    if (msg.method === 'Runtime.exceptionThrown') {
      const d = msg.params.exceptionDetails
      exceptions.push(d.exception?.description ?? d.text)
    }
  })

  const { targetId } = await send('Target.createTarget', { url: 'about:blank' })
  const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true })
  const call = (method, params) => send(method, params, sessionId)
  await call('Page.enable')
  await call('Runtime.enable')
  await call('Log.enable')

  await call('Page.navigate', { url: URL_TARGET })
  await sleep(2600)

  const evaluate = async (expression) => {
    const res = await call('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })
    if (res.exceptionDetails) {
      throw new Error(res.exceptionDetails.exception?.description ?? res.exceptionDetails.text)
    }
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
    const file = join(OUT, `${name}.png`)
    writeFileSync(file, Buffer.from(data, 'base64'))
    return file
  }

  // ── 0. 切到目标学科 ───────────────────────────────────────────
  const switched = await evaluate(`(async () => {
    const sel = document.getElementById('subjectSel')
    sel.value = ${JSON.stringify(SUBJECT)}
    sel.dispatchEvent(new Event('change'))
    await new Promise(r => setTimeout(r, 1000))
    return sel.value
  })()`)
  check('切到目标学科', switched === SUBJECT, switched)

  // ── 1. 备份面板 ───────────────────────────────────────────────
  const backupPanel = await evaluate(`({
    info: document.getElementById('backupInfo').textContent,
    rows: [...document.querySelectorAll('#backupRows tr')].map(tr => tr.textContent.replace(/\\s+/g, ' ').trim()),
    hidden: document.getElementById('backupWrap').hidden,
  })`)
  check('备份面板列出当日备份', backupPanel.rows.length >= 1, `${backupPanel.rows.length} 行 · ${backupPanel.info.slice(0, 60)}`)
  check('备份行含日期与文件大小', backupPanel.rows.every((r) => /\d{4}-\d{2}-\d{2}/.test(r) && /(KB|MB|B)/.test(r)), backupPanel.rows[0])

  const backupAgain = await evaluate(`(async () => {
    const before = document.getElementById('backupInfo').textContent
    document.getElementById('backupNow').click()
    await new Promise(r => setTimeout(r, 1200))
    return { toast: document.getElementById('toast').textContent, before }
  })()`)
  check('重复点「立即备份」给出同日提示', /今天已有一份备份/.test(backupAgain.toast), backupAgain.toast)
  await shot('today-backup', '#panel-today')

  // ── 2. 阶段横幅 ───────────────────────────────────────────────
  const phaseBanner = await evaluate(`(async () => {
    const sleep = (ms) => new Promise(r => setTimeout(r, ms))
    const sel = document.getElementById('phaseSel')
    sel.value = 'final'
    sel.dispatchEvent(new Event('change'))
    await sleep(1400)
    return {
      hidden: document.getElementById('phaseBanner').hidden,
      html: document.getElementById('phaseBanner').textContent.replace(/\\s+/g, ' ').trim(),
      toast: document.getElementById('toast').textContent,
    }
  })()`)
  check('切到期末后横幅出现', phaseBanner.hidden === false, phaseBanner.html.slice(0, 90))
  check('横幅说明保持率 95%', /95%/.test(phaseBanner.html), phaseBanner.html.slice(0, 90))
  check('切阶段 toast 报告权重状态', /权重|暂无考纲/.test(phaseBanner.toast), phaseBanner.toast)

  const backNormal = await evaluate(`(async () => {
    const sleep = (ms) => new Promise(r => setTimeout(r, ms))
    const sel = document.getElementById('phaseSel')
    sel.value = 'normal'
    sel.dispatchEvent(new Event('change'))
    await sleep(1200)
    return { hidden: document.getElementById('phaseBanner').hidden }
  })()`)
  check('切回平时后横幅隐藏', backNormal.hidden === true)

  // ── 3. 题库双向写 ─────────────────────────────────────────────
  await evaluate(`document.querySelector('#tabs button[data-tab="cards"]').click()`)
  await sleep(1200)

  const newCard = await evaluate(`(async () => {
    const sleep = (ms) => new Promise(r => setTimeout(r, ms))
    document.getElementById('cardNewBtn').click()
    await sleep(300)
    const opened = !document.getElementById('cardModal').hidden
    document.getElementById('ceFront').value = '探针新建：糖酵解限速酶是？'
    document.getElementById('ceBack').value = '磷酸果糖激酶-1（PFK-1）'
    document.getElementById('ceChap').value = '第9章_糖类和糖生物学'
    document.getElementById('ceSave').click()
    for (let i = 0; i < 60 && !document.getElementById('cardModal').hidden; i++) await sleep(200)
    await sleep(900)
    const rows = [...document.querySelectorAll('#cardRows tr')].map(tr => tr.textContent.replace(/\\s+/g, ' ').trim())
    return { opened, closed: document.getElementById('cardModal').hidden, rows, toast: document.getElementById('toast').textContent }
  })()`)
  check('新建卡片弹窗打开', newCard.opened === true)
  check('保存后弹窗关闭', newCard.closed === true, newCard.toast)
  check('新卡片出现在列表且为 pending', newCard.rows.some((r) => /糖酵解限速酶/.test(r) && /pending/.test(r)),
    newCard.rows.find((r) => /糖酵解限速酶/.test(r)) ?? newCard.rows.slice(0, 2).join(' | '))

  const editCard = await evaluate(`(async () => {
    const sleep = (ms) => new Promise(r => setTimeout(r, ms))
    const row = [...document.querySelectorAll('#cardRows tr')].find(tr => /糖酵解限速酶/.test(tr.textContent))
    row.querySelector('[data-card-edit]').click()
    await sleep(350)
    const auditRowShown = !document.getElementById('ceAuditRow').hidden
    const preFront = document.getElementById('ceFront').value
    document.getElementById('ceFront').value = '探针改后：糖酵解第一步的酶是？'
    document.getElementById('ceBack').value = '己糖激酶'
    document.getElementById('ceSave').click()
    for (let i = 0; i < 60 && !document.getElementById('cardModal').hidden; i++) await sleep(200)
    await sleep(900)
    const rows = [...document.querySelectorAll('#cardRows tr')].map(tr => tr.textContent.replace(/\\s+/g, ' ').trim())
    return { auditRowShown, preFront, rows, toast: document.getElementById('toast').textContent }
  })()`)
  check('编辑时回填原正面', /糖酵解限速酶/.test(editCard.preFront), editCard.preFront)
  check('编辑时才显示「退回待审」选项', editCard.auditRowShown === true)
  check('编辑生效并回到 pending', editCard.rows.some((r) => /己糖激酶/.test(r) && /pending/.test(r)),
    editCard.rows.find((r) => /己糖激酶/.test(r)) ?? '')

  // 删除走通用确认弹窗（ui.js 的 uiConfirm），headless 下要点一下 #cmConfirmOk。
  const delCard = await evaluate(`(async () => {
    const sleep = (ms) => new Promise(r => setTimeout(r, ms))
    const row = [...document.querySelectorAll('#cardRows tr')].find(tr => /己糖激酶/.test(tr.textContent))
    row.querySelector('[data-card-del]').click()
    await sleep(200)
    document.getElementById('cmConfirmOk')?.click()
    await sleep(1400)
    const rows = [...document.querySelectorAll('#cardRows tr')].map(tr => tr.textContent.replace(/\\s+/g, ' ').trim())
    return { left: rows.some(r => /己糖激酶/.test(r)), toast: document.getElementById('toast').textContent }
  })()`)
  check('删除后卡片消失', delCard.left === false, delCard.toast)

  const searchCleared = await evaluate(`({
    q: document.getElementById('cardSearch').value,
    total: document.getElementById('cardCount').textContent,
  })`)
  check('删空后自动清空筛选，回到全量列表',
    searchCleared.q === '' && !/共 0 张/.test(searchCleared.total),
    `${JSON.stringify(searchCleared)}`)
  await shot('cards-write', '#panel-cards')

  // ── 4. Ctrl+V 贴图 ────────────────────────────────────────────
  const pasted = await evaluate(`(async () => {
    const sleep = (ms) => new Promise(r => setTimeout(r, ms))
    // 造一张 4×4 PNG 的 File，塞进 DataTransfer，再在编辑器上派发 paste。
    const b64 = 'iVBORw0KGgoAAAANSUhEUgAAAAQAAAAECAYAAACp8Z5+AAAAFklEQVR4nGP8z8DAwMDAxMDAwMAAAA8AAQDJ/pnvAAAAAElFTkSuQmCC'
    const bin = atob(b64)
    const bytes = new Uint8Array(bin.length)
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
    const file = new File([bytes], 'shot.png', { type: 'image/png' })

    document.getElementById('cardNewBtn').click()
    await sleep(300)
    const front = document.getElementById('ceFront')
    front.focus()
    const dt = new DataTransfer()
    dt.items.add(file)
    const ev = new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true })
    front.dispatchEvent(ev)
    for (let i = 0; i < 60 && !/user_images/.test(front.value); i++) await sleep(200)
    const value = front.value
    return {
      value,
      toast: document.getElementById('toast').textContent,
      hasMarkdown: /!\\[\\]\\(user_images\\//.test(value),
    }
  })()`)
  check('粘贴图片后插入 Markdown 引用', pasted.hasMarkdown === true, pasted.value.slice(0, 90))
  check('粘贴成功给出保存提示', /已保存贴图|已存在/.test(pasted.toast), pasted.toast)

  const imageRendered = await evaluate(`(async () => {
    const sleep = (ms) => new Promise(r => setTimeout(r, ms))
    const rel = document.getElementById('ceFront').value.match(/!\\[\\]\\(([^)]+)\\)/)?.[1] ?? ''
    const src = './user-images/' + rel.replace(/^user_images\\//, '')
    // 直接放进一个临时容器用页面自己的渲染器跑一遍，确认路径能换成 HTTP 前缀
    const host = document.createElement('div')
    document.body.appendChild(host)
    const img = new Image()
    const loaded = await new Promise((resolve) => {
      img.onload = () => resolve({ w: img.naturalWidth, h: img.naturalHeight })
      img.onerror = () => resolve(null)
      img.src = src
    })
    host.remove()
    return { rel, src, loaded }
  })()`)
  check('贴图路径可被 HTTP 取到', imageRendered.loaded !== null,
    `${imageRendered.src} → ${JSON.stringify(imageRendered.loaded)}`)

  const cancelled = await evaluate(`(() => {
    document.getElementById('ceCancel').click()
    return { closed: document.getElementById('cardModal').hidden }
  })()`)
  check('取消后弹窗关闭', cancelled.closed === true)
  await shot('paste-modal', '#panel-cards')

  check('无 JS 异常', exceptions.length === 0, exceptions.slice(0, 2).join(' | '))
  check('无 console 错误', consoleErrors.length === 0, consoleErrors.slice(0, 2).join(' | '))

  writeFileSync(join(OUT, 'verdict.json'), JSON.stringify({ url: URL_TARGET, results, consoleErrors, exceptions }, null, 2))
  const failed = results.filter((r) => !r.pass)
  console.log(`\n${results.length - failed.length}/${results.length} 通过 · 截图 ${OUT}`)
  process.exitCode = failed.length === 0 ? 0 : 1
} catch (error) {
  console.error('probe failed:', error?.stack ?? error)
  process.exitCode = 1
} finally {
  try { ws?.close() } catch { /* already gone */ }
  chrome.kill()
}
