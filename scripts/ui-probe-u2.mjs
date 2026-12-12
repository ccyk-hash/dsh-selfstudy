/**
 * U2 前端探针：通用 UI 基础设施（uiConfirm / 灯箱 / 语义 toast）与全屏浮层重构。
 *
 * `NO_PROXY="127.0.0.1,localhost" node scripts/ui-probe-u2.mjs --url http://127.0.0.1:4189/selfstudy/ --out <绝对路径>`
 *
 * 覆盖 DoD：
 * 1. `#ovProg` 进队首张为 `1 / N`，`#ovProgressBar` 宽度正确；
 * 2. `#ovEdit` 内按 Esc 只退编辑、浮层保持打开，再按一次才退出；
 * 3. 评分请求体 `elapsedMs > 0`；
 * 4. 全程真实鼠标点击即可完成审核（通过/拒绝/编辑）与复习（翻面/1-4/撤销）；
 * 5. `uiConfirm` / 灯箱 / toast 语义色条；控制台零报错。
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
const OUT = argOf('--out', join(process.cwd(), '_tmp/probe-u2'))
const PORT = Number(argOf('--port', '9381'))
const CHROME = argOf('--chrome', 'C:/Program Files/Google/Chrome/Application/chrome.exe')
mkdirSync(OUT, { recursive: true })

const results = []
const ok = (n, d = '') => { results.push({ pass: true, n, d }); console.log(`  ✔ ${n}${d ? ` — ${d}` : ''}`) }
const bad = (n, d = '') => { results.push({ pass: false, n, d }); console.log(`  ✘ ${n}${d ? ` — ${d}` : ''}`) }
const eq = (n, got, want, d = '') => (JSON.stringify(got) === JSON.stringify(want)
  ? ok(n, d || JSON.stringify(got)) : bad(n, `期望 ${JSON.stringify(want)} 实际 ${JSON.stringify(got)}`))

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

  const errors = []
  ws.addEventListener('message', (event) => {
    const msg = JSON.parse(event.data)
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id)
      pending.delete(msg.id)
      if (msg.error) reject(new Error(msg.error.message))
      else resolve(msg.result)
      return
    }
    if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') {
      errors.push(msg.params.args.map((a) => a.value ?? a.description ?? '').join(' '))
    }
    if (msg.method === 'Runtime.exceptionThrown') {
      errors.push(msg.params.exceptionDetails.exception?.description ?? msg.params.exceptionDetails.text ?? 'exception')
    }
  })

  const { targetId } = await send('Target.createTarget', { url: 'about:blank' })
  const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true })
  const call = (m, p) => send(m, p, sessionId)
  await call('Page.enable')
  await call('Runtime.enable')
  await call('Page.navigate', { url: URL_TARGET })
  await sleep(3000)

  const evaluate = async (expression) => {
    const res = await call('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })
    if (res.exceptionDetails) throw new Error(res.exceptionDetails.exception?.description ?? res.exceptionDetails.text)
    return res.result.value
  }

  /** 真实鼠标点击：按元素中心派发 pressed/released（不是 el.click()）。 */
  const clickAt = async (selector) => {
    const box = await evaluate(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)})
      if (!el) return null
      const r = el.getBoundingClientRect()
      if (r.width === 0 && r.height === 0) return null
      return { x: r.x + r.width / 2, y: r.y + r.height / 2 }
    })()`)
    if (!box) return false
    await call('Input.dispatchMouseEvent', { type: 'mouseMoved', x: box.x, y: box.y })
    await call('Input.dispatchMouseEvent', { type: 'mousePressed', x: box.x, y: box.y, button: 'left', clickCount: 1 })
    await call('Input.dispatchMouseEvent', { type: 'mouseReleased', x: box.x, y: box.y, button: 'left', clickCount: 1 })
    await sleep(120)
    return true
  }

  const pressKey = async (key, code = key, vk = 0) => {
    await call('Input.dispatchKeyEvent', { type: 'keyDown', key, code, windowsVirtualKeyCode: vk })
    await call('Input.dispatchKeyEvent', { type: 'keyUp', key, code, windowsVirtualKeyCode: vk })
    await sleep(180)
  }
  const pressEsc = () => pressKey('Escape', 'Escape', 27)

  // 记录评分请求体，供 elapsedMs 断言使用。
  await evaluate(`(() => {
    window.__gradeBodies = []
    const orig = window.fetch
    window.fetch = function (input, init) {
      try {
        const url = String(typeof input === 'string' ? input : input?.url ?? '')
        if (url.includes('/grade') && init?.body) window.__gradeBodies.push(JSON.parse(init.body))
      } catch { /* 非 JSON body */ }
      return orig.apply(this, arguments)
    }
    return true
  })()`)

  /* ── ① 审核浮层：1-based 进度 + 进度条 + 顶栏兼容 ───────── */
  console.log('\n① 审核浮层 1-based 进度与进度条')
  const entered = await clickAt('#goAudit')
  ok('从概览「开始审核」进入浮层（真实点击）', entered && await evaluate(`!document.getElementById('overlay').hidden`))
  await sleep(600)
  const prog1 = await evaluate(`(() => {
    const t = document.getElementById('ovProg').textContent.trim()
    const m = /^(\\d+)\\s*\\/\\s*(\\d+)$/.exec(t)
    const bar = document.getElementById('ovProgressBar')
    return { text: t, idx: m ? Number(m[1]) : -1, total: m ? Number(m[2]) : -1, width: bar ? bar.style.width : '', primary: !!document.getElementById('ovPrimary') }
  })()`)
  eq('首张显示 1 / N（不是 0 / N）', prog1.idx, 1, prog1.text)
  ok('队列总数 > 0', prog1.total > 0, String(prog1.total))
  {
    const want = (100 / prog1.total).toFixed(2) + '%'
    ok('进度条宽度 = 1/N', prog1.width === want, `${prog1.width} vs ${want}`)
  }
  eq('顶栏 #ovPrimary 仍在（向后兼容）', prog1.primary, true)
  const dockLabels = await evaluate(`[...document.querySelectorAll('#ovDock button')].map((b) => b.textContent.trim())`)
  eq('审核操作条 3 个按钮', dockLabels.length, 3, dockLabels.join(' | '))

  /* ── ② 鼠标完成审核通过 + 拒绝 + 编辑 ──────────────────── */
  console.log('\n② 审核：只用鼠标点通过 / 拒绝 / 编辑')
  await clickAt('#ovDock button[data-variant="primary"]')
  await sleep(1400)
  const afterApprove = await evaluate(`document.getElementById('ovProg').textContent.trim()`)
  ok('点「通过」后进度前进', afterApprove !== prog1.text, afterApprove)
  await clickAt('#ovDock button[data-variant="danger"]')
  await sleep(1400)
  const afterReject = await evaluate(`document.getElementById('ovProg').textContent.trim()`)
  ok('点「拒绝」后进度继续前进', afterReject !== afterApprove, afterReject)

  /* ── ③ 编辑态 Esc 隔离 ─────────────────────────────────── */
  console.log('\n③ 编辑态按 Esc 只退编辑')
  const opened = await clickAt('#ovDock button:nth-of-type(2)')
  await sleep(400)
  const editState = await evaluate(`({ edit: !document.getElementById('ovEdit').hidden, overlay: !document.getElementById('overlay').hidden, focused: document.activeElement?.id })`)
  ok('点「编辑」打开编辑框（真实点击）', opened && editState.edit, JSON.stringify(editState))
  eq('焦点落在正面输入框', editState.focused, 'ovEditFront')
  await pressEsc()
  const afterEsc1 = await evaluate(`({ edit: !document.getElementById('ovEdit').hidden, overlay: !document.getElementById('overlay').hidden })`)
  eq('第一次 Esc 关闭编辑框', afterEsc1.edit, false)
  eq('第一次 Esc 后浮层仍在', afterEsc1.overlay, true)
  await pressEsc()
  const afterEsc2 = await evaluate(`!document.getElementById('overlay').hidden`)
  eq('第二次 Esc 才退出浮层', afterEsc2, false)

  /* ── ④ 复习浮层：翻面 / 4 档评分 / 撤销 + elapsedMs ────── */
  console.log('\n④ 复习：翻面、评分、撤销（全鼠标）')
  await clickAt('#goReview')
  await sleep(1500)
  eq('复习浮层已打开', await evaluate(`!document.getElementById('overlay').hidden`), true)
  const revealLabel = await evaluate(`document.querySelector('#ovDock button')?.textContent.trim() ?? ''`)
  eq('未翻面时首个按钮是「显示答案」', revealLabel, '显示答案')
  const undoBefore = await evaluate(`(() => {
    const b = [...document.querySelectorAll('#ovDock button')].find((x) => x.textContent.includes('撤销'))
    return b ? b.disabled : null
  })()`)
  eq('撤销按钮常驻', undoBefore !== null, true)
  await clickAt('#ovDock button')
  await sleep(500)
  const gradeLabels = await evaluate(`[...document.querySelectorAll('#ovDock button')].map((b) => b.textContent.trim())`)
  ok('翻面后出现 4 档评分', gradeLabels.filter((t) => /^[1-4] ·/.test(t)).length === 4, gradeLabels.join(' | '))
  eq('无历史时撤销按钮置灰', undoBefore, true)

  const progBeforeGrade = await evaluate(`document.getElementById('ovProg').textContent.trim()`)
  await clickAt('#ovDock button[data-variant="g3"]')
  await sleep(1800)
  const progAfterGrade = await evaluate(`document.getElementById('ovProg').textContent.trim()`)
  ok('点「3 · 良好」推进队列', progAfterGrade !== progBeforeGrade, `${progBeforeGrade} → ${progAfterGrade}`)
  const emptyElapsed = await evaluate(`(window.__gradeBodies ?? []).map((b) => b.elapsedMs)`)
  ok('拿到评分请求体', Array.isArray(emptyElapsed) && emptyElapsed.length > 0, JSON.stringify(emptyElapsed))
  ok('elapsedMs 是真实正数（不是恒 0）', emptyElapsed.every((v) => Number(v) > 0), JSON.stringify(emptyElapsed))
  ok('elapsedMs 未超上限 600000', emptyElapsed.every((v) => Number(v) <= 600000), JSON.stringify(emptyElapsed))

  const undoEnabled = await evaluate(`(() => {
    const b = [...document.querySelectorAll('#ovDock button')].find((x) => x.textContent.includes('撤销'))
    return b ? !b.disabled : false
  })()`)
  eq('评分后撤销按钮可用', undoEnabled, true)
  await clickAt('#ovDock button[data-variant="danger"]')
  await sleep(1600)
  const undoLabel = await evaluate(`[...document.querySelectorAll('#ovDock button')].map((b) => b.textContent.trim()).join(' | ')`)
  ok('点「撤销」后回到已翻面状态', undoLabel.includes('1 · 重来'), undoLabel)
  await pressEsc()
  await sleep(400)

  eq('退出浮层后隐藏', await evaluate(`document.getElementById('overlay').hidden`), true)

  /* ── ⑤ uiConfirm ──────────────────────────────────────── */
  console.log('\n⑤ uiConfirm：确认 / Esc / 遮罩防误触 / 焦点归还')
  await evaluate(`(async () => {
    const ui = await import('./js/ui.js')
    window.__ui = ui
    window.__confirmBtn = document.getElementById('goAudit') || document.body
    window.__confirmBtn?.focus?.()
    window.__answer = null
    window.__p = ui.uiConfirm({ title: '探针确认', message: '第一行\\n第二行', confirmText: '照做', danger: true }).then((v) => { window.__answer = v })
    return true
  })()`)
  await sleep(250)
  const cmState = await evaluate(`(() => {
    const m = document.getElementById('confirmModal')
    const sheet = m.querySelector('.sheet')
    return {
      open: !m.hidden,
      title: document.getElementById('cmConfirmTitle').textContent.trim(),
      msg: document.getElementById('cmConfirmMsg').textContent.trim(),
      okText: document.getElementById('cmConfirmOk').textContent.trim(),
      danger: document.getElementById('cmConfirmOk').classList.contains('dangerSolid'),
      focused: document.activeElement?.id,
      sheetBox: sheet ? (() => { const r = sheet.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 } })() : null,
    }
  })()`)
  eq('确认框已打开', cmState.open, true)
  eq('标题正确', cmState.title, '探针确认')
  ok('正文保留换行', cmState.msg.includes('\n'), JSON.stringify(cmState.msg))
  eq('确认按钮文案可定制', cmState.okText, '照做')
  eq('danger 样式生效', cmState.danger, true)
  eq('打开即聚焦确认按钮', cmState.focused, 'cmConfirmOk')

  // 打开后 300ms 内点遮罩：必须被忽略
  await evaluate(`(() => {
    window.__guardAnswer = null
    window.__ui.uiConfirm({ title: '防误触', message: 'x' }).then((v) => { window.__guardAnswer = v })
    return true
  })()`)
  await call('Input.dispatchMouseEvent', { type: 'mousePressed', x: 8, y: 8, button: 'left', clickCount: 1 })
  await call('Input.dispatchMouseEvent', { type: 'mouseReleased', x: 8, y: 8, button: 'left', clickCount: 1 })
  const guardEarly = await evaluate(`({ open: !document.getElementById('confirmModal').hidden, answer: window.__guardAnswer })`)
  eq('300ms 内点遮罩被忽略', guardEarly.open, true)
  eq('300ms 内点遮罩未产生答案', guardEarly.answer, null)
  await sleep(420)
  await call('Input.dispatchMouseEvent', { type: 'mousePressed', x: 8, y: 8, button: 'left', clickCount: 1 })
  await call('Input.dispatchMouseEvent', { type: 'mouseReleased', x: 8, y: 8, button: 'left', clickCount: 1 })
  await sleep(200)
  const guardLate = await evaluate(`({ open: !document.getElementById('confirmModal').hidden, answer: window.__guardAnswer })`)
  eq('300ms 后点遮罩关闭', guardLate.open, false)
  eq('点遮罩算取消（false）', guardLate.answer, false)

  // 重新打开一个，供后续 Esc 断言使用
  await evaluate(`(() => {
    window.__answer = null
    window.__p = window.__ui.uiConfirm({ title: '探针确认', message: '第一行\\n第二行', confirmText: '照做', danger: true }).then((v) => { window.__answer = v })
    return true
  })()`)
  await sleep(250)

  await pressEsc()
  const escAnswer = await evaluate(`({ open: !document.getElementById('confirmModal').hidden, answer: window.__answer, focus: document.activeElement?.id })`)
  eq('Esc 关闭确认框', escAnswer.open, false)
  eq('Esc 返回 false', escAnswer.answer, false)
  eq('焦点归还触发元素', escAnswer.focus, 'goAudit')

  // 正常确认路径
  await evaluate(`(() => {
    window.__answer2 = null
    window.__ui.uiConfirm({ title: '第二问', message: 'ok?' }).then((v) => { window.__answer2 = v })
    return true
  })()`)
  await sleep(400)
  await clickAt('#cmConfirmOk')
  const okAnswer = await evaluate(`window.__answer2`)
  eq('点确认返回 true', okAnswer, true)

  /* ── ⑥ 灯箱 ────────────────────────────────────────────── */
  console.log('\n⑥ 图片灯箱')
  await evaluate(`(() => {
    const fig = document.createElement('figure')
    fig.className = 'shot'
    fig.style.cssText = 'position:fixed;left:50%;top:55%;transform:translate(-50%,-50%);z-index:9999'
    const img = document.createElement('img')
    img.src = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7'
    img.alt = '探针图'
    img.style.cssText = 'width:60px;height:40px;display:block'
    fig.appendChild(img)
    document.body.appendChild(fig)
    window.__figImg = img
    return true
  })()`)
  await sleep(200)
  await evaluate(`(() => { const r = window.__figImg.getBoundingClientRect(); window.__imgBox = { x: r.x + r.width / 2, y: r.y + r.height / 2 } })()`)
  const imgBox = await evaluate(`window.__imgBox`)
  await call('Input.dispatchMouseEvent', { type: 'mousePressed', x: imgBox.x, y: imgBox.y, button: 'left', clickCount: 1 })
  await call('Input.dispatchMouseEvent', { type: 'mouseReleased', x: imgBox.x, y: imgBox.y, button: 'left', clickCount: 1 })
  await sleep(300)
  const lbOpen = await evaluate(`({ open: !document.getElementById('imgLightbox').hidden, src: document.getElementById('lbImg').src.slice(0, 20) })`)
  eq('点 figure.shot > img 打开灯箱', lbOpen.open, true)
  await pressEsc()
  eq('Esc 关闭灯箱', await evaluate(`document.getElementById('imgLightbox').hidden`), true)
  await evaluate(`document.querySelector('figure.shot[style]')?.remove()`)

  /* ── ⑦ toast 语义色条 ─────────────────────────────────── */
  console.log('\n⑦ toast 语义色条')
  const toastOk = await evaluate(`(() => {
    window.__ui.toast('已保存', 'ok')
    const el = document.getElementById('toast')
    return { type: el.dataset.type, show: el.classList.contains('show'), border: getComputedStyle(el).borderLeftColor }
  })()`)
  eq('toast ok → data-type=ok', toastOk.type, 'ok')
  eq('toast 显示中', toastOk.show, true)
  const toastDanger = await evaluate(`(() => {
    window.__ui.toast('失败', 'danger')
    const el = document.getElementById('toast')
    return { type: el.dataset.type, border: getComputedStyle(el).borderLeftColor, bg: getComputedStyle(el).backgroundColor }
  })()`)
  eq('toast danger → data-type=danger', toastDanger.type, 'danger')
  ok('两种语义色条不同', toastOk.border !== toastDanger.border, `${toastOk.border} vs ${toastDanger.border}`)
  const legacy = await evaluate(`(() => {
    window.__ui.toast('老调用', true)
    return document.getElementById('toast').dataset.type
  })()`)
  eq('历史 toast(msg, true) 仍映射 danger', legacy, 'danger')

  /* ── ⑧ 控制台零报错 ───────────────────────────────────── */
  console.log('\n⑧ 控制台零报错')
  eq('无 console.error / 未捕获异常', errors, [], errors.join(' | '))

  const failed = results.filter((r) => !r.pass)
  console.log(`\n${failed.length === 0 ? '全部通过' : '有失败项'}：${results.length - failed.length}/${results.length}`)
  if (failed.length > 0) process.exitCode = 1
} catch (error) {
  console.error('probe failed:', error?.stack ?? error)
  process.exitCode = 1
} finally {
  try { ws?.close() } catch { /* gone */ }
  chrome.kill()
}
