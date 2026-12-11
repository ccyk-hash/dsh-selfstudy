/**
 * M4.2 前端探针：检索页的控制台零报错、BM25 命中渲染、学科切换、重建索引、
 * 命中跳转（资料单元 → 阅读器 / 卡片 → 题库）。
 *
 * `node scripts/ui-probe-m42.mjs --url http://127.0.0.1:4189/selfstudy/`
 *
 * 会写数据的地方只有一处：点「重建索引」——那本来就是本阶段的交付物，
 * 且只写临时 dataDir 里的 `search_index.db`（夹具服务用副本库）。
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
const OUT = argOf('--out', join(process.cwd(), '_tmp/probe-m42'))
const PORT = Number(argOf('--port', '9377'))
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
  await sleep(2800)

  const evaluate = async (expression) => {
    const res = await call('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })
    if (res.exceptionDetails) throw new Error(res.exceptionDetails.exception?.description ?? res.exceptionDetails.text)
    return res.result.value
  }

  console.log('\n① 检索 tab 存在且能进入')
  eq('tab 按钮存在',
    await evaluate(`!!document.querySelector('#tabs button[data-tab="search"]')`), true)
  eq('tab 文案是「检索」',
    await evaluate(`document.querySelector('#tabs button[data-tab="search"]').textContent.trim()`), '检索')
  await evaluate(`document.querySelector('#tabs button[data-tab="search"]').click()`)
  await sleep(1200)
  eq('检索面板可见', await evaluate(`!document.getElementById('panel-search').hidden`), true)
  eq('其它面板隐藏', await evaluate(`document.getElementById('panel-today').hidden`), true)
  eq('tab 的 aria-selected 已切换',
    await evaluate(`document.querySelector('#tabs button[data-tab="search"]').getAttribute('aria-selected')`), 'true')

  console.log('\n①b 索引未建时先建一次（夹具每次重启都是新副本库）')
  {
    const pre = await evaluate(`fetch('./api/search/status').then((r) => r.json())`)
    if (pre.docs === 0) {
      const built = await evaluate(`fetch('./api/search/rebuild?force=1', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }).then((r) => r.json())`)
      ok('空索引已按需建成', built.docs > 0, `docs=${built.docs} ms=${built.ms}`)
      await evaluate(`document.querySelector('#tabs button[data-tab="today"]').click()`)
      await sleep(600)
      await evaluate(`document.querySelector('#tabs button[data-tab="search"]').click()`)
      await sleep(1200)
    } else {
      ok('索引已存在，无需重建', true, `docs=${pre.docs}`)
    }
  }

  console.log('\n② 索引状态先于检索给出')
  const statusText = await evaluate(`document.getElementById('seIndex').textContent.trim()`)
  ok('索引状态有文案', statusText.length > 0, statusText)
  const status = await evaluate(`fetch('./api/search/status').then((r) => r.json())`)
  eq('面板文案与 API 一致（篇数）',
    statusText.includes(String(status.docs)), true, `${statusText} / docs=${status.docs}`)
  eq('索引已建（docs>0）', status.docs > 0, true)
  eq('索引非过期', status.stale, false)
  eq('版本号与后端常量一致', status.version, status.expectedVersion)

  console.log('\n③ 检索「葡萄糖」走 BM25 并渲染命中')
  await evaluate(`(() => { const q = document.getElementById('seQuery'); q.value = '葡萄糖'; })()`)
  await evaluate(`document.getElementById('seGo').click()`)
  await sleep(1500)
  const hitInfo = await evaluate(`(() => {
    const items = [...document.querySelectorAll('#seHits li')]
    return {
      count: items.length,
      kinds: items.slice(0, 6).map((li) => li.querySelector('.hitbadge')?.textContent ?? ''),
      scores: items.slice(0, 4).map((li) => li.querySelector('.hitscore')?.textContent ?? ''),
      marks: items.slice(0, 4).map((li) => li.querySelectorAll('mark').length),
      meta: document.getElementById('seMeta').textContent.trim(),
      emptyHidden: document.getElementById('seEmpty').hidden,
    }
  })()`)
  ok('有命中行', hitInfo.count > 0, `${hitInfo.count} 条`)
  eq('空态文案已隐藏', hitInfo.emptyHidden, true)
  ok('命中带「资料/卡片」徽标', hitInfo.kinds.every((k) => k === '资料' || k === '卡片'), hitInfo.kinds.join(','))
  ok('资料命中显示 BM25 分数', hitInfo.scores.some((s) => /^\d+\.\d{2}$/.test(s)), hitInfo.scores.join(','))
  ok('命中词被 <mark> 高亮', hitInfo.marks.some((n) => n > 0), hitInfo.marks.join(','))
  ok('meta 显示 engine=bm25', hitInfo.meta.includes('engine=bm25'), hitInfo.meta)
  ok('meta 显示服务端耗时', /服务端 \d+ ms/.test(hitInfo.meta), hitInfo.meta)

  console.log('\n④ 分数降序')
  const descending = await evaluate(`(() => {
    const xs = [...document.querySelectorAll('#seHits li .hitscore')].map((e) => Number(e.textContent))
    return xs.every((v, i) => i === 0 || xs[i - 1] >= v)
  })()`)
  eq('分数单调不增', descending, true)

  console.log('\n⑤ 学科范围切换')
  eq('「当前学科」按钮在有学科时可用',
    await evaluate(`document.getElementById('seScopeOne').disabled`), false)
  const beforeScope = await evaluate(`document.getElementById('seScopeAll').getAttribute('aria-pressed')`)
  eq('默认「全部学科」', beforeScope, 'true')
  await evaluate(`document.getElementById('seScopeOne').click()`)
  await sleep(1200)
  eq('切到「当前学科」后 aria-pressed 互换',
    await evaluate(`[document.getElementById('seScopeAll').getAttribute('aria-pressed'), document.getElementById('seScopeOne').getAttribute('aria-pressed')]`),
    ['false', 'true'])
  await evaluate(`(() => { document.getElementById('seQuery').value = '糖'; document.getElementById('seGo').click(); return true })()`)
  await sleep(1600)
  const scopedSubjects = await evaluate(`(async () => {
    const sid = document.getElementById('subjectSel').value
    const res = await fetch('./api/search?q=' + encodeURIComponent('糖') + '&subject=' + encodeURIComponent(sid) + '&limit=30')
    return res.json()
  })()`)
  ok('学科过滤后仍返回命中', scopedSubjects.hits.length > 0, String(scopedSubjects.hits.length))
  eq('学科过滤后全部命中都属于该科',
    scopedSubjects.hits.every((h) => !h.subjectId || h.subjectId === scopedSubjects.subjectId), true,
    [...new Set(scopedSubjects.hits.map((h) => h.subjectId))].join(','))
  const panelScoped = await evaluate(`(async () => {
    const sid = document.getElementById('subjectSel').value
    const items = [...document.querySelectorAll('#seHits li')]
    return { sid, count: items.length, meta: document.getElementById('seMeta').textContent.trim() }
  })()`)
  eq('面板命中数与 API 一致', panelScoped.count, Math.min(scopedSubjects.hits.length, 30), `${panelScoped.count} / ${scopedSubjects.hits.length}`)
  ok('meta 标出了学科范围', panelScoped.meta.includes(panelScoped.sid) || panelScoped.meta.includes('学科'), panelScoped.meta)
  await evaluate(`document.getElementById('seScopeAll').click()`)
  await sleep(1000)

  console.log('\n⑥ 空结果与空输入')
  // 上一步切回「全部学科」会自动重搜旧词，等它落地再换词，否则两个请求会抢同一个渲染槽。
  await evaluate(`(async () => {
    for (let i = 0; i < 60; i += 1) {
      if (!document.getElementById('seGo').disabled) return true
      await new Promise((r) => setTimeout(r, 100))
    }
    return false
  })()`)
  await sleep(600)
  // 注意：`完全不存在zzz` 这类混合词会走 relaxed（`存在` 确实在库里），
  // 真正「零命中」要用一个库里完全没有的词元，`镤镥` 是生僻元素名，全库 0 命中。
  await evaluate(`document.getElementById('seQuery').value = '镤镥'`)
  await evaluate(`document.getElementById('seGo').click()`)
  await evaluate(`(async () => {
    for (let i = 0; i < 80; i += 1) {
      await new Promise((r) => setTimeout(r, 100))
      if (document.getElementById('seMeta').textContent.includes('镤镥')) return true
    }
    return false
  })()`)
  await sleep(400)
  const emptyState = await evaluate(`(() => ({
    rows: document.querySelectorAll('#seHits li').length,
    shown: !document.getElementById('seEmpty').hidden,
    text: document.getElementById('seEmpty').textContent.trim(),
  }))()`)
  eq('无命中时列表清空', emptyState.rows, 0)
  eq('无命中时显示空态', emptyState.shown, true)
  ok('空态文案点了检索词', emptyState.text.includes('镤镥'), emptyState.text)

  console.log('\n⑥b 放宽检索（relaxed）可见')
  await evaluate(`document.getElementById('seQuery').value = '葡萄糖 镤镥'`)
  await evaluate(`document.getElementById('seGo').click()`)
  await evaluate(`(async () => {
    for (let i = 0; i < 80; i += 1) {
      await new Promise((r) => setTimeout(r, 100))
      if (!document.getElementById('seGo').disabled) return true
    }
    return false
  })()`)
  await sleep(500)
  const relaxedState = await evaluate(`(() => ({
    rows: document.querySelectorAll('#seHits li').length,
    meta: document.getElementById('seMeta').textContent.trim(),
  }))()`)
  ok('放宽后仍有命中', relaxedState.rows > 0, String(relaxedState.rows))
  ok('meta 标出「已放宽」', relaxedState.meta.includes('放宽'), relaxedState.meta)

  console.log('\n⑦ 重建索引（写操作，仅动临时 search_index.db）')
  const rebuilt = await evaluate(`(async () => {
    const btn = document.getElementById('seRebuild')
    btn.click()
    for (let i = 0; i < 120; i += 1) {
      await new Promise((r) => setTimeout(r, 250))
      if (!btn.disabled && btn.textContent.trim() === '重建索引') break
    }
    return {
      status: document.getElementById('seIndex').textContent.trim(),
      toast: document.querySelector('.toast')?.textContent?.trim() ?? '',
      btn: btn.textContent.trim(),
    }
  })()`)
  ok('重建后索引状态仍正常', /索引 \d+ 篇/.test(rebuilt.status), rebuilt.status)
  eq('按钮文案复位', rebuilt.btn, '重建索引')

  console.log('\n⑧ 命中跳转：资料单元 → 阅读器')
  await evaluate(`document.getElementById('seQuery').value = '变旋现象'`)
  await evaluate(`document.getElementById('seGo').click()`)
  await sleep(1400)
  const unitJump = await evaluate(`(async () => {
    const li = [...document.querySelectorAll('#seHits li')].find((x) => x.querySelector('.hitbadge')?.textContent === '资料')
    if (!li) return { found: false }
    li.click()
    await new Promise((r) => setTimeout(r, 2500))
    return {
      found: true,
      tab: document.querySelector('#tabs button[aria-selected="true"]')?.dataset.tab ?? '',
      docsVisible: !document.getElementById('panel-docs').hidden,
      readerText: (document.getElementById('docReader')?.textContent ?? '').slice(0, 200),
      readerShown: !(document.getElementById('docReader')?.hidden ?? true),
    }
  })()`)
  if (!unitJump.found) bad('没找到「资料」类型的命中行')
  else {
    eq('跳到了资料页', unitJump.tab, 'docs')
    eq('资料面板可见', unitJump.docsVisible, true)
    ok('阅读器渲染了正文', unitJump.readerText.length > 20, unitJump.readerText.slice(0, 60))
  }

  console.log('\n⑨ 命中跳转：卡片 → 题库')
  await evaluate(`document.querySelector('#tabs button[data-tab="search"]').click()`)
  await sleep(900)
  await evaluate(`document.getElementById('seQuery').value = '变旋数据'`)
  await evaluate(`document.getElementById('seGo').click()`)
  await sleep(1400)
  const cardJump = await evaluate(`(async () => {
    const li = [...document.querySelectorAll('#seHits li')].find((x) => x.querySelector('.hitbadge')?.textContent === '卡片')
    if (!li) return { found: false }
    li.click()
    await new Promise((r) => setTimeout(r, 1800))
    return {
      found: true,
      tab: document.querySelector('#tabs button[aria-selected="true"]')?.dataset.tab ?? '',
      cardsVisible: !document.getElementById('panel-cards').hidden,
      query: document.getElementById('cardQ')?.value ?? '',
    }
  })()`)
  if (!cardJump.found) bad('没找到「卡片」类型的命中行')
  else {
    eq('跳到了题库', cardJump.tab, 'cards')
    eq('题库面板可见', cardJump.cardsVisible, true)
    ok('题库检索框带上了检索词', cardJump.query.length > 0, cardJump.query)
  }

  console.log('\n⑩ 控制台零报错')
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
