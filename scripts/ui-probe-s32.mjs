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
  const call = (m, p) => send(m, p, sessionId)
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
  await call('Page.navigate', { url: URL_TARGET })
  await sleep(2600)

  const evaluate = async (expression) => {
    const res = await call('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })
    if (res.exceptionDetails) throw new Error(res.exceptionDetails.exception?.description ?? res.exceptionDetails.text)
    return res.result.value
  }
  // 长列表（600+ 条）会把整页拉成几万像素，所以按 maxH 截断，只留可读的一段。
  const shot = async (name, selector, maxH = 0) => {
    let clip
    if (selector) {
      const box = await evaluate(`(() => {
        const el = document.querySelector(${JSON.stringify(selector)})
        if (!el) return null
        const r = el.getBoundingClientRect()
        return { x: r.x, y: Math.max(0, r.y), width: r.width, height: r.height }
      })()`)
      if (box && box.width > 0) {
        clip = { ...box, scale: 1 }
        if (maxH > 0 && clip.height > maxH) clip.height = maxH
      }
    }
    const { data } = await call('Page.captureScreenshot', {
      format: 'png', captureBeyondViewport: true, ...(clip ? { clip } : {}),
    })
    writeFileSync(join(OUT, `${name}.png`), Buffer.from(data, 'base64'))
    console.log('saved', name)
  }
  // `position: fixed` 的弹窗用 clip 会在整页坐标系里截到错的位置，只能截视口。
  const shotViewport = async (name) => {
    const { data } = await call('Page.captureScreenshot', { format: 'png' })
    writeFileSync(join(OUT, `${name}.png`), Buffer.from(data, 'base64'))
    console.log('saved', name)
  }

  const overflow = async (label) => {
    const res = await evaluate(`(() => {
      const de = document.documentElement
      const bad = []
      for (const el of document.querySelectorAll('#panel-syllabus *')) {
        const r = el.getBoundingClientRect()
        if (r.width > 0 && r.right > de.clientWidth + 1) {
          bad.push({ cls: el.className || el.tagName, right: Math.round(r.right) })
        }
      }
      return { label: ${JSON.stringify('')}, scrollW: de.scrollWidth, clientW: de.clientWidth, bad: bad.slice(0, 6) }
    })()`)
    console.log(`[${label}] ${JSON.stringify(res)}`)
    return res
  }

  // 选学科 → 考纲页签
  await evaluate(`(async () => {
    const sleep = (ms) => new Promise(r => setTimeout(r, ms))
    const sel = document.getElementById('subjectSel')
    sel.value = ${JSON.stringify(SUBJECT)}
    sel.dispatchEvent(new Event('change'))
    await sleep(1200)
    document.querySelector('#tabs button[data-tab="syllabus"]').click()
    await sleep(1400)
  })()`)
  await shot('sy-desktop', '#panel-syllabus')
  const d1 = await overflow('desktop')

  // 展开提取设置
  await evaluate(`document.getElementById('syConfigToggle').click()`)
  await sleep(900)
  await shot('sy-config', '#panel-syllabus')
  const d2 = await overflow('desktop-config')

  // 未覆盖单元展开
  await evaluate(`(() => {
    const b = document.getElementById('syMissToggle')
    if (b && !b.hidden) b.click()
  })()`)
  await sleep(500)
  await shot('sy-coverage', '#panel-syllabus')
  const missInfo = await evaluate(`(() => ({
    items: document.querySelectorAll('#syMissList li').length,
    fillBtn: document.getElementById('syMissFill').textContent,
    first: document.querySelector('#syMissList li .mt')?.textContent?.slice(0, 24),
  }))()`)
  console.log('missing list:', JSON.stringify(missInfo))
  // 一键补录一条：应写库为 2 档
  await evaluate(`(() => {
    const b = document.querySelector('#syMissList button[data-fill]')
    if (b) b.click()
  })()`)
  await sleep(2200)
  const afterFill = await evaluate(`(() => ({
    toast: (document.getElementById('toast')?.textContent ?? '').trim(),
    cover: document.getElementById('syCoverText').textContent,
    count: document.getElementById('syCount').textContent,
  }))()`)
  console.log('after fill one:', JSON.stringify(afterFill))

  // 起草预览（离线，不写库）
  await evaluate(`document.getElementById('syDraft').click()`)
  await sleep(2500)
  const modalOpen = await evaluate(`!document.getElementById('syDiffModal').hidden`)
  await shot('sy-diff', '#syDiffModal')
  const d3 = await overflow('desktop-modal')
  const chosen = await evaluate(`document.getElementById('syDiffApply').textContent`)
  console.log('modal open:', modalOpen, '·', chosen)

  // 确认应用：只写巡检服务的临时库副本（serve-desk 把 study.db VACUUM 到 tmp）。
  await evaluate(`document.getElementById('syDiffApply').click()`)
  await sleep(2500)
  const applied = await evaluate(`({ modalHidden: document.getElementById('syDiffModal').hidden, rows: document.querySelectorAll('#syList .wrow').length, log: document.getElementById('syLog').textContent })`)
  console.log('applied:', JSON.stringify(applied))
  await shot('sy-applied', '#panel-syllabus')
  await shot('sy-rows', '#panel-syllabus .pane:nth-of-type(2)', 760)
  const more = await evaluate(`(() => {
    const b = document.querySelector('#syMore')
    return { hidden: b.hidden, label: b.textContent.trim() }
  })()`)
  console.log('more button:', JSON.stringify(more))

  // 锁定按钮与「理由」展开
  await evaluate(`(() => {
    const lock = document.querySelector('#syList .wact button[data-lock]')
    if (lock) lock.click()
    const why = document.querySelector('#syList .wact button[data-why]')
    if (why) why.click()
  })()`)
  await sleep(1200)
  await shot('sy-locked', '#panel-syllabus .pane:nth-of-type(2)', 460)

  // 「理由」单独展开（锁定的那行先后顺序：先锁再点理由会被重渲染冲掉）
  await evaluate(`(() => {
    const why = document.querySelector('#syList .wact button[data-why]')
    if (why) why.click()
  })()`)
  await sleep(500)
  const whyOpen = await evaluate(`(() => {
    const w = document.querySelector('#syList .wrow .why')
    return w ? { hidden: w.hidden, text: w.textContent.slice(0, 40) } : null
  })()`)
  console.log('reason toggle:', JSON.stringify(whyOpen))
  await shot('sy-reason', '#panel-syllabus .pane:nth-of-type(2)', 400)

  // 「原文」：应跳到资料页并定位到该单元的阅读器
  await evaluate(`(() => {
    const b = document.querySelector('#syList .wact button[data-open]')
    if (b) b.click()
  })()`)
  await sleep(2600)
  const jumped = await evaluate(`({
    tab: document.querySelector('#tabs button[aria-selected="true"]')?.dataset.tab,
    head: document.getElementById('unitHead').textContent,
    readerVisible: !document.getElementById('unitReader').hidden,
    readerText: (document.getElementById('unitReader').textContent ?? '').slice(0, 60),
  })`)
  console.log('jump to docs:', JSON.stringify(jumped))
  const toastText = await evaluate(`(document.getElementById('toast')?.textContent ?? '').trim()`)
  console.log('toast:', JSON.stringify(toastText))
  if (logs.length) console.log('console errors:\n' + logs.slice(-6).join('\n'))
  await shot('sy-jump', '#panel-docs', 620)
  await evaluate(`document.querySelector('#tabs button[data-tab="syllabus"]').click()`)
  await sleep(1200)

  // 筛选：只留「酶」
  await evaluate(`(() => {
    const f = document.getElementById('syFilter')
    f.value = '酶'
    f.dispatchEvent(new Event('input'))
  })()`)
  await sleep(600)
  const filtered = await evaluate(`({
    rows: document.querySelectorAll('#syList .wrow').length,
    count: document.getElementById('syCount').textContent,
  })`)
  console.log('filtered:', JSON.stringify(filtered))
  await shot('sy-filtered', '#panel-syllabus .pane:nth-of-type(2)', 700)

  // 移动端：先清掉筛选，再重新弹一次预览（弹窗是 fixed，只能截视口）
  await evaluate(`(() => {
    const f = document.getElementById('syFilter')
    f.value = ''
    f.dispatchEvent(new Event('input'))
  })()`)
  await call('Emulation.setDeviceMetricsOverride', {
    width: 390, height: 844, deviceScaleFactor: 2, mobile: true,
  })
  await sleep(700)
  await evaluate(`document.getElementById('syDraft').click()`)
  await sleep(2500)
  await shotViewport('sy-diff-mobile')
  const m2 = await overflow('mobile-modal')
  await evaluate(`(() => {
    const m = document.getElementById('syDiffModal')
    if (m && !m.hidden) document.getElementById('syDiffCancel').click()
  })()`)
  await sleep(400)
  await shot('sy-mobile', '#panel-syllabus')
  const m1 = await overflow('mobile')

  const summary = {
    desktop: { scrollW: d1.scrollW, clientW: d1.clientW, bad: d1.bad.length },
    desktopConfig: { scrollW: d2.scrollW, clientW: d2.clientW, bad: d2.bad.length },
    desktopModal: { scrollW: d3.scrollW, clientW: d3.clientW, bad: d3.bad.length },
    mobile: { scrollW: m1.scrollW, clientW: m1.clientW, bad: m1.bad.length },
    ok: d1.scrollW <= d1.clientW + 1 && d2.scrollW <= d2.clientW + 1 &&
      d3.scrollW <= d3.clientW + 1 && m1.scrollW <= m1.clientW + 1,
  }
  console.log('SUMMARY', JSON.stringify(summary))
  writeFileSync(join(OUT, 'summary.json'), JSON.stringify(summary, null, 2))
  if (!summary.ok) process.exitCode = 1
} catch (error) {
  console.error('probe failed:', error?.stack ?? error)
  process.exitCode = 1
} finally {
  try { ws?.close() } catch { /* gone */ }
  chrome.kill()
}
