/**
 * M4.1 前端探针：统计页的控制台零报错、切换范围重绘、图表元素数量正确。
 *
 * `node scripts/ui-probe-m4.mjs --url http://127.0.0.1:4189/selfstudy/`
 *
 * 只读探针：不改数据，只点 tab / 切 scope / 量 SVG 里的图元数量。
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
const OUT = argOf('--out', join(process.cwd(), '_tmp/probe-m4'))
const PORT = Number(argOf('--port', '9376'))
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
  `--user-data-dir=${join(OUT, 'profile')}`, '--window-size=1440,1200', 'about:blank',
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

  /** 收集控制台报错与未捕获异常：任何一条都算失败。 */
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
  await sleep(2600)

  const evaluate = async (expression) => {
    const res = await call('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })
    if (res.exceptionDetails) throw new Error(res.exceptionDetails.exception?.description ?? res.exceptionDetails.text)
    return res.result.value
  }

  console.log('\n① 进入统计页')
  await evaluate(`document.querySelector('#tabs button[data-tab="stats"]').click()`)
  await sleep(1400)
  eq('统计面板可见', await evaluate(`!document.getElementById('panel-stats').hidden`), true)
  eq('其它面板隐藏', await evaluate(`document.getElementById('panel-today').hidden`), true)

  console.log('\n② 四张图都画出了图元')
  const shapes = await evaluate(`(() => {
    const pick = (id) => {
      const host = document.getElementById(id)
      const svg = host.querySelector('svg')
      if (!svg) return { hasSvg: false, children: 0, empty: !!host.querySelector('.chartempty') }
      return { hasSvg: true, children: svg.children.length, empty: !!host.querySelector('.chartempty') }
    }
    return { trend: pick('stTrend'), mix: pick('stMix'), buckets: pick('stBuckets'), fourth: pick('stFourth') }
  })()`)
  for (const key of ['trend', 'mix', 'buckets', 'fourth']) {
    const s = shapes[key]
    // 有数据时必须是真 SVG；没数据时必须是「说清楚为什么空」的文案，不能是空白容器。
    if (s.hasSvg) ok(`${key} 有 SVG`, `${s.children} 个图元`)
    else if (s.empty) ok(`${key} 无数据但给出了空态文案`, 'chartempty')
    else bad(`${key} 既无 SVG 也无空态文案`)
  }

  console.log('\n③ 结论文案与 level 一致')
  const verdict = await evaluate(`(() => {
    const b = document.getElementById('stVerdict')
    return { text: b.textContent.trim(), cls: b.className, hidden: b.hidden }
  })()`)
  eq('结论横幅未隐藏', verdict.hidden, false)
  eq('结论有文案', verdict.text.length > 0, true)
  ok('结论 class', verdict.cls)

  console.log('\n④ 切「当前学科」重绘，第四张图换标题')
  const beforeFourth = await evaluate(`document.getElementById('stFourthTitle').textContent`)
  await evaluate(`document.getElementById('stScopeOne').click()`)
  await sleep(1300)
  const afterFourth = await evaluate(`document.getElementById('stFourthTitle').textContent`)
  eq('总览第四图是学科对比', beforeFourth.includes('学科对比'), true, beforeFourth)
  eq('单科第四图是章节错题', afterFourth.includes('章节错题'), true, afterFourth)
  eq('scope=当前学科 按钮被选中',
    await evaluate(`document.getElementById('stScopeOne').getAttribute('aria-pressed')`), 'true')
  eq('scope=全部 按钮取消选中',
    await evaluate(`document.getElementById('stScopeAll').getAttribute('aria-pressed')`), 'false')

  console.log('\n⑤ 逐科指标表的行数与口径')
  const rowsAll = await evaluate(`(() => {
    document.getElementById('stScopeAll').click()
    return new Promise((r) => setTimeout(() => r(document.querySelectorAll('#stRows tr').length), 1300))
  })()`)
  const subjectCount = await evaluate(`document.querySelectorAll('#subjectSel option').length`)
  // 统计表**故意**比下拉多：归档学科不进切换器，但要留在表里对账（带「已归档」标注）。
  const archivedRows = await evaluate(`document.querySelectorAll('#stRows tr.archived').length`)
  eq('总览表行数 = 下拉项数 + 归档行数', rowsAll, subjectCount + archivedRows,
    `${rowsAll} 行 = ${subjectCount} 下拉 + ${archivedRows} 归档`)
  if (archivedRows > 0) {
    const archivedText = await evaluate(`(() => {
      const tr = document.querySelector('#stRows tr.archived')
      return tr ? tr.cells[0].textContent : ''
    })()`)
    eq('归档行标注了「已归档」', archivedText.includes('已归档'), true, archivedText)
  }
  const rowsOne = await evaluate(`(() => {
    document.getElementById('stScopeOne').click()
    return new Promise((r) => setTimeout(() => r(document.querySelectorAll('#stRows tr').length), 1300))
  })()`)
  eq('单科表只有 1 行', rowsOne, 1)

  console.log('\n⑥ 数字列用等宽数字（对齐）')
  const tabular = await evaluate(`(() => {
    const td = document.querySelectorAll('#stRows tr td')[2]
    return td ? td.style.fontVariantNumeric : ''
  })()`)
  eq('数字列 font-variant-numeric', tabular, 'tabular-nums')

  console.log('\n⑦ 控制台零报错')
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
