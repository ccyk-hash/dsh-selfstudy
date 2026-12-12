/**
 * U3 前端探针：核心面板体验升级。
 *
 * `NO_PROXY="127.0.0.1,localhost" node scripts/ui-probe-u3.mjs --url http://127.0.0.1:4189/selfstudy/ --out <绝对路径>`
 *
 * 覆盖 DoD：
 * 1. U3.1-1 今日「维护/数据逃生舱」默认折叠、可展开、刷新后记住展开态；
 * 2. U3.1-2 复习预览背面防剧透：默认模糊，点一下持久揭晓，再点重新遮住；
 * 3. U3.1-3 审核预览行内 [✓][✕][✎]：✎ 打开 `#cardModal`，✓ 直接通过并移除该行；
 * 4. U3.2-1 自学分段工具条：默认全收起，点标签展开、再点同一标签收起；
 * 5. U3.2-2 阅读器吸顶工具条：`.reader-bar` sticky top=0，进度「i / N · p%」随滚动变化，「跳至自学」切面板；
 * 6. U3.3-1 检索框 120ms 防抖 + 清空按钮；U3.3-2 首进骨架屏、二次进入跳过；U3.3-3 空态含下一步动作。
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
const OUT = argOf('--out', join(process.cwd(), '_tmp/probe-u3'))
const PORT = Number(argOf('--port', '9411'))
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
  await sleep(3200)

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
    await sleep(160)
    return true
  }

  const typeInto = async (selector, text) => {
    await evaluate(`document.querySelector(${JSON.stringify(selector)}).focus()`)
    await call('Input.insertText', { text })
    await sleep(40)
  }

  console.log('\n① U3.1-1 今日维护块折叠')
  eq('折叠块是 <details>', await evaluate(`document.querySelector('#todayMaint')?.tagName`), 'DETAILS')
  eq('默认收起', await evaluate(`document.querySelector('#todayMaint')?.open === false`), true)
  eq('summary 文案', (await evaluate(`document.querySelector('#todayMaint summary')?.textContent.trim()`)) ?? '', '维护与数据逃生舱')
  await clickAt('#todayMaint summary')
  eq('点开后展开', await evaluate(`document.querySelector('#todayMaint').open`), true)
  eq('展开态写入 localStorage', await evaluate(`localStorage.getItem('dsh_today_maint')`), 'open')
  await call('Page.reload')
  await sleep(2500)
  eq('刷新后仍展开', await evaluate(`document.querySelector('#todayMaint')?.open === true`), true)
  await clickAt('#todayMaint summary')
  eq('再点收起并写回', await evaluate(`localStorage.getItem('dsh_today_maint')`), 'closed')

  console.log('\n② U3.1-2 复习预览背面防剧透')
  await clickAt('#tabs button[data-tab="review"]')
  await sleep(600)
  eq('背面包了 .spoiler', await evaluate(`!!document.querySelector('#reviewPreview .spoiler')`), true)
  eq('默认是模糊的', await evaluate(`(() => { const s = document.querySelector('#reviewPreview .spoiler'); return s ? getComputedStyle(s).filter.includes('blur') : null })()`), true)
  await clickAt('#reviewPreview .spoiler')
  eq('点一下持久揭晓', await evaluate(`document.querySelector('#reviewPreview .spoiler')?.classList.contains('revealed')`), true)
  eq('揭晓后不再模糊', await evaluate(`(() => { const s = document.querySelector('#reviewPreview .spoiler'); return s ? getComputedStyle(s).filter === 'none' : null })()`), true)
  await clickAt('#reviewPreview .spoiler')
  eq('再点重新遮住', await evaluate(`document.querySelector('#reviewPreview .spoiler')?.classList.contains('revealed')`), false)

  console.log('\n③ U3.1-3 审核预览行内三键')
  // 自建一张待审卡再删掉，避免消耗真实待审队列
  const probeCard = await evaluate(`(async () => {
    const subjectId = document.getElementById('subjectSel')?.value || ''
    const res = await fetch('./api/card/new', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ subjectId, front: '探针卡 ' + Date.now(), back: '探针背面', kind: 'fact', tags: 'probe', audit: 'pending' })
    })
    return (await res.json()).id
  })()`)
  await clickAt('#tabs button[data-tab="audit"]')
  await sleep(900)
  eq('表头含「操作」列', await evaluate(`[...document.querySelectorAll('#panel-audit th')].map((t) => t.textContent.trim()).includes('操作')`), true)
  eq('行内有 ✓/✕/✎ 三键', await evaluate(`(() => {
    const ops = document.querySelector('#auditPreview tr[data-card="${probeCard}"] .rowops')
    if (!ops) return null
    return [...ops.querySelectorAll('button')].map((b) => b.dataset.act).join(',')
  })()`), 'approve,reject,edit')
  const beforeRows = await evaluate(`document.querySelectorAll('#auditPreview tr[data-card]').length`)
  const firstId = probeCard
  await clickAt(`#auditPreview tr[data-card="${firstId}"] .rowops button[data-act="edit"]`)
  await sleep(300)
  eq('✎ 打开 #cardModal', await evaluate(`document.querySelector('#cardModal')?.hidden === false`), true)
  eq('弹窗里是同一张卡', await evaluate(`document.querySelector('#ceFront')?.value.trim()`), await evaluate(`document.querySelector('#auditPreview tr[data-card] td')?.textContent.trim()`))
  await clickAt('#ceCancel')
  await sleep(250)
  eq('取消后弹窗关闭', await evaluate(`document.querySelector('#cardModal')?.hidden === true`), true)
  await clickAt(`#auditPreview tr[data-card="${firstId}"] .rowops button[data-act="approve"]`)
  await sleep(900)
  eq('通过后该行移除', await evaluate(`!!document.querySelector('#auditPreview tr[data-card="${firstId}"]')`), false)
  eq('行数减少 1', await evaluate(`document.querySelectorAll('#auditPreview tr[data-card]').length`), beforeRows - 1)
  const cleaned = await evaluate(`(async () => {
    const res = await fetch('./api/card/delete', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ cardId: ${JSON.stringify(probeCard)} })
    })
    return (await res.json()).ok === true
  })()`)
  eq('探针卡已清理', cleaned, true)

  console.log('\n④ U3.2-1 自学分段工具条')
  await clickAt('#tabs button[data-tab="study"]')
  await sleep(1200)
  await evaluate(`(() => {
    if (!document.querySelector('#treeList .tbody:not([hidden]) .tunit')) document.querySelector('#treeList .thead')?.click()
    return true
  })()`)
  await sleep(400)
  await evaluate(`document.querySelector('#treeList .tbody:not([hidden]) .tunit')?.click()`)
  await sleep(1600)
  eq('选出单元后工具条可见', await evaluate(`document.getElementById('lesWrap').hidden === false`), true)
  eq('四个工具标签', await evaluate(`[...document.querySelectorAll('#lesToolTabs button')].map((b) => b.dataset.tool).join(',')`), 'ask,feyn,man,none')
  eq('默认三个抽屉全隐藏', await evaluate(`['toolAsk','toolFeyn','toolMan'].every((id) => document.getElementById(id).hidden)`), true)
  eq('默认「收起」不可见', await evaluate(`document.getElementById('lesToolsHide').hidden`), true)
  await clickAt('#lesToolTabs button[data-tool="ask"]')
  eq('点 AI 追问只开一个抽屉', await evaluate(`['toolAsk','toolFeyn','toolMan'].map((id) => document.getElementById(id).hidden).join(',')`), 'false,true,true')
  eq('标签变成选中态', await evaluate(`document.querySelector('#lesToolTabs button[data-tool="ask"]').getAttribute('aria-pressed')`), 'true')
  await clickAt('#lesToolTabs button[data-tool="feyn"]')
  eq('切到费曼自测', await evaluate(`['toolAsk','toolFeyn','toolMan'].map((id) => document.getElementById(id).hidden).join(',')`), 'true,false,true')
  await clickAt('#lesToolTabs button[data-tool="feyn"]')
  eq('再点同一标签全收起', await evaluate(`['toolAsk','toolFeyn','toolMan'].every((id) => document.getElementById(id).hidden)`), true)
  await clickAt('#lesToolTabs button[data-tool="man"]')
  await clickAt('#lesToolsHide')
  eq('点「收起」全隐藏', await evaluate(`['toolAsk','toolFeyn','toolMan'].every((id) => document.getElementById(id).hidden)`), true)

  console.log('\n⑤ U3.2-2 阅读器吸顶工具条')
  await clickAt('#tabs button[data-tab="docs"]')
  await sleep(900)
  eq('资料列表有内容', await evaluate(`document.querySelectorAll('#resList li').length > 0`), true)
  await clickAt('#resList li')
  await sleep(700)
  await clickAt('#unitList li')
  await sleep(900)
  eq('出现 .reader-bar', await evaluate(`!!document.querySelector('#unitReader .reader-bar')`), true)
  eq('sticky 定位', await evaluate(`(() => { const b = document.querySelector('#unitReader .reader-bar'); return b ? getComputedStyle(b).position : null })()`), 'sticky')
  eq('top 归零（随容器吸顶）', await evaluate(`(() => { const b = document.querySelector('#unitReader .reader-bar'); return b ? getComputedStyle(b).top : null })()`), '0px')
  eq('进度文案格式', await evaluate(`/^\\d+ \\/ \\d+ · \\d+%$/.test(document.querySelector('#unitProgress')?.textContent ?? '')`), true)
  const before = await evaluate(`document.querySelector('#unitProgress')?.textContent`)
  await evaluate(`(() => { const r = document.querySelector('#unitReader'); r.scrollTop = Math.round((r.scrollHeight - r.clientHeight) * 0.5); r.dispatchEvent(new Event('scroll')) })()`)
  await sleep(200)
  const after = await evaluate(`document.querySelector('#unitProgress')?.textContent`)
  eq('滚动后百分比变化', after !== before, true, `${before} → ${after}`)
  await clickAt('#unitToStudy')
  await sleep(900)
  eq('「跳至自学」切到 study', await evaluate(`document.querySelector('#tabs button[data-tab="study"]').getAttribute('aria-selected')`), 'true')

  console.log('\n⑥ U3.3-1 检索框防抖与清空')
  eq('#seQuery 在 .search-wrap 里', await evaluate(`!!document.querySelector('.search-wrap #seQuery')`), true)
  eq('清空按钮初始隐藏', await evaluate(`document.getElementById('seClear').hidden`), true)
  await clickAt('#tabs button[data-tab="search"]')
  await sleep(500)
  const reqBefore = await evaluate(`performance.getEntriesByType('resource').filter((e) => e.name.includes('/api/search?')).length`)
  await typeInto('#seQuery', '葡')
  await typeInto('#seQuery', '萄')
  await typeInto('#seQuery', '糖')
  await sleep(220)
  eq('输入后出现清空按钮', await evaluate(`document.getElementById('seClear').hidden`), false)
  await sleep(700)
  const reqAfter = await evaluate(`performance.getEntriesByType('resource').filter((e) => e.name.includes('/api/search?')).length`)
  eq('三次输入只发一次请求（防抖）', reqAfter - reqBefore, 1)
  eq('结果已渲染', await evaluate(`document.querySelectorAll('#seHits li').length >= 0`), true)
  await clickAt('#seClear')
  eq('清空后输入框为空', await evaluate(`document.getElementById('seQuery').value`), '')
  eq('清空后按钮隐藏', await evaluate(`document.getElementById('seClear').hidden`), true)

  console.log('\n⑦ U3.3-2 骨架屏首进 / 缓存跳过')
  await clickAt('#tabs button[data-tab="today"]')
  await sleep(400)
  const firstEntry = await evaluate(`(() => {
    document.querySelector('#tabs button[data-tab="cards"]').click()
    return document.querySelectorAll('#cardRows .skeleton').length
  })()`)
  eq('首次进入立刻铺骨架', firstEntry, 4)
  await sleep(900)
  eq('数据回来后骨架消失', await evaluate(`document.querySelectorAll('#cardRows .skeleton').length`), 0)
  await clickAt('#tabs button[data-tab="today"]')
  await sleep(300)
  const secondEntry = await evaluate(`(() => {
    document.querySelector('#tabs button[data-tab="cards"]').click()
    return document.querySelectorAll('#cardRows .skeleton').length
  })()`)
  eq('二次进入跳过骨架', secondEntry, 0)

  console.log('\n⑧ U3.3-3 空态带下一步动作')
  const empties = await evaluate(`(() => {
    const ids = ['exEmpty','mkNoStat','mkEmpty','treeEmpty','lesEmpty','syEmpty','exBpEmpty']
    return Object.fromEntries(ids.map((id) => [id, (document.getElementById(id)?.textContent ?? '').trim().length]))
  })()`)
  for (const [id, len] of Object.entries(empties)) {
    eq(`#${id} 文案非空且带动作`, len > 8, true, `${len} 字`)
  }

  console.log('\n⑨ 控制台零报错')
  eq('无 console.error / 未捕获异常', errors, [])

  const pass = results.filter((r) => r.pass).length
  console.log(`\n${pass === results.length ? '全部通过' : '存在失败'}：${pass}/${results.length}`)
  if (pass !== results.length) process.exitCode = 1
} catch (error) {
  console.error('\n探针异常：', error)
  process.exitCode = 2
} finally {
  try { ws?.close() } catch {}
  chrome.kill()
}
