/**
 * Headless UI probe for M3.3: 考前出卷 + 独立打印窗口。
 *
 * `node scripts/ui-probe-m3c.mjs --url http://127.0.0.1:4311/selfstudy/ --out D:/tmp/ui-m3c`
 *
 * 与 `ui-probe-m3.mjs` / `ui-probe-m3b.mjs` 同一套 CDP 手法（Node 22+ 内建 WebSocket）。
 *
 * 这一层的验收点全在「接线」上，不在库函数上——库函数已由
 * `scripts/verify-exam.mjs` 的 48 项覆盖。所以探针刻意从 UI 走：
 * 切到「出卷」标签 → 预览蓝图 → 出卷 → 打印窗口 → 记入错题 → 导出，
 * 只有整条链路真的通，才算 M3.3 站住。
 *
 * 打印页是**独立窗口**，探针用 `Target.createTarget` 抓它，验证：
 * ① 卷面按题型分节、作答横线随题型变；② KaTeX 与结构式真的渲染出来；
 * ③ 屏幕工具条在打印媒体下消失（`matchMedia('print')` 走 emulation 断言）。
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

const URL_TARGET = argOf('--url', 'http://127.0.0.1:4311/selfstudy/')
const OUT = argOf('--out', join(process.cwd(), '_tmp/ui-m3c'))
const PORT = Number(argOf('--port', '9363'))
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

  const attach = async (targetUrl) => {
    const { targetId } = await send('Target.createTarget', { url: targetUrl })
    const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true })
    const call = (method, params) => send(method, params, sessionId)
    await call('Page.enable')
    await call('Runtime.enable')
    await call('Log.enable')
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
      writeFileSync(join(OUT, `${name}.png`), Buffer.from(data, 'base64'))
    }
    return { call, evaluate, shot, sessionId }
  }

  // ── 0. 主窗进入出卷页 ────────────────────────────────────────
  const main = await attach(URL_TARGET)
  await sleep(2600)

  const entered = await main.evaluate(`(async () => {
    const sleep = (ms) => new Promise(r => setTimeout(r, ms))
    const sel = document.getElementById('subjectSel')
    sel.value = ${JSON.stringify(SUBJECT)}
    sel.dispatchEvent(new Event('change'))
    await sleep(1400)
    document.querySelector('#tabs button[data-tab="exam"]').click()
    await sleep(1600)
    return {
      visible: !document.getElementById('panel-exam').hidden,
      selected: document.querySelector('#tabs button[data-tab="exam"]').getAttribute('aria-selected'),
      phases: [...document.querySelectorAll('#exPhase option')].map(o => o.value),
      total: document.getElementById('exTotal').value,
      sampleOptions: [...document.querySelectorAll('#exSample option')].length,
      emptyShown: !document.getElementById('exEmpty').hidden,
    }
  })()`)
  check('出卷标签可进入', entered.visible === true && entered.selected === 'true')
  check('阶段下拉三档', entered.phases.join('/') === 'midterm/final/normal', entered.phases.join('/'))
  check('题量默认 20', String(entered.total) === '20', entered.total)
  check('样卷下拉至少有「不关联」', entered.sampleOptions >= 1, `${entered.sampleOptions} 项`)

  // ── 1. 预览蓝图：权重/库存/配题 ────────────────────────────────
  const bp = await main.evaluate(`(async () => {
    const sleep = (ms) => new Promise(r => setTimeout(r, ms))
    document.getElementById('exPhase').value = 'final'
    document.getElementById('exTotal').value = '20'
    document.getElementById('exBlueprint').click()
    await sleep(2200)
    const rows = [...document.querySelectorAll('#exBpList .bp-row')]
    return {
      rows: rows.length,
      empty: !document.getElementById('exBpEmpty').hidden,
      note: document.getElementById('exBpNote').textContent.trim(),
      first: rows[0]?.textContent?.replace(/\\s+/g, ' ').trim() ?? '',
      hasWeight: rows.some(r => /权重/.test(r.textContent)),
      hasStock: rows.some(r => /库存/.test(r.textContent)),
      sum: rows.reduce((n, r) => n + Number((r.querySelector('.bp-count')?.textContent ?? '0').replace(/[^0-9]/g, '')), 0),
    }
  })()`)
  check('蓝图排出章节行', bp.rows > 0, `${bp.rows} 行`)
  check('每行写权重与库存', bp.hasWeight === true && bp.hasStock === true)
  check('配题总数等于题量', bp.sum === 20, `sum=${bp.sum}　${bp.note}`)
  await main.shot('exam-blueprint', '#panel-exam')

  // ── 2. 出卷：列表 + 打印窗口 ──────────────────────────────────
  const created = await main.evaluate(`(async () => {
    const sleep = (ms) => new Promise(r => setTimeout(r, ms))
    window.__opened = []
    const realOpen = window.open
    window.open = (url, name) => { window.__opened.push(url); return { focus() {}, closed: false } }
    document.getElementById('exTitle').value = '探针期末卷'
    document.getElementById('exCreate').click()
    await sleep(2600)
    const rows = [...document.querySelectorAll('#exList .ex-row')]
    return {
      opened: window.__opened.slice(),
      rows: rows.length,
      firstTitle: rows[0]?.querySelector('.ex-title')?.textContent?.trim() ?? '',
      firstMeta: rows[0]?.querySelector('.ex-meta')?.textContent?.trim() ?? '',
      toast: document.getElementById('toast').textContent,
      titleCleared: document.getElementById('exTitle').value === '',
      restore: (window.open = realOpen, true),
    }
  })()`)
  check('出卷成功并提示', /已出卷/.test(created.toast), created.toast)
  check('列表出现新卷', created.rows >= 1 && /探针期末卷/.test(created.firstTitle), created.firstTitle)
  check('列表写阶段与题量', /期末/.test(created.firstMeta) && /题/.test(created.firstMeta), created.firstMeta)
  check('自动打开打印窗口', created.opened.length === 1 && /\/exam\/.+\/print$/.test(created.opened[0]), created.opened[0] ?? '')
  check('出卷后清空标题输入', created.titleCleared === true)
  await main.shot('exam-list', '#panel-exam')

  // 打印页 URL 是相对路径（`./exam/<id>/print`），浏览器里相对当前页解析成
  // `/selfstudy/exam/...`；`Target.createTarget` 要求绝对地址，这里补全。
  const printUrl = created.opened[0] ? new URL(created.opened[0], URL_TARGET).href : ''
  if (!printUrl) throw new Error('没有拿到打印页 URL，后续断言无法进行')
  console.log(`  · 打印页 ${printUrl}`)

  // ── 3. 打印页：卷面 ───────────────────────────────────────────
  const paper = await attach(printUrl)
  await sleep(3200)

  const sheet = await paper.evaluate(`(async () => {
    const sleep = (ms) => new Promise(r => setTimeout(r, ms))
    await sleep(400)
    const qs = [...document.querySelectorAll('#sheet .q')]
    const types = [...document.querySelectorAll('#sheet h2')].map(h => h.textContent.replace(/（.*/, '').trim())
    const linesPerType = {}
    for (const q of qs) {
      const h2 = q.previousElementSibling?.tagName === 'H2' ? q.previousElementSibling.textContent : ''
      const key = h2.replace(/（.*/, '').trim() || '?'
      linesPerType[key] = q.querySelectorAll('.lines i').length
    }
    return {
      title: document.querySelector('#sheet h1')?.textContent?.trim() ?? '',
      qs: qs.length,
      types,
      linesPerType,
      hasIdent: Boolean(document.querySelector('#sheet .ident')),
      hasBasis: /命题依据/.test(document.querySelector('#sheet .basis')?.textContent ?? ''),
      hasFoot: Boolean(document.querySelector('#sheet .foot')),
      answers: document.querySelectorAll('#sheet .answers .a').length,
      marks: document.querySelectorAll('#sheet .answers .mark').length,
      katex: document.querySelectorAll('#sheet .katex').length,
      smilesSvg: document.querySelectorAll('#sheet .smiles svg').length,
      barText: document.getElementById('barHint')?.textContent?.trim() ?? '',
      katexLoaded: Boolean(window.katex),
      drawerLoaded: Boolean(window.SmilesDrawer),
    }
  })()`)
  check('卷面标题含卷名', /探针期末卷/.test(sheet.title), sheet.title)
  check('题量与蓝图一致（20 题）', sheet.qs === 20, `${sheet.qs} 题`)
  check('按题型分节（至少两型）', sheet.types.length >= 2 && sheet.types.every(t => t.length > 0),
    sheet.types.join('/'))
  // 横线数按题型递增：名解 3、简答 4、计算 6。库里不一定有 `qa` 卡（计算题），
  // 所以断言落在「存在的题型里，名解的横线最少」，而不是写死要有计算题。
  const lines = sheet.linesPerType
  const widest = Math.max(...Object.values(lines))
  check('作答横线随题型变（名解最少）', (lines['名词解释'] ?? 99) < widest, JSON.stringify(lines))
  check('卷面有姓名学号得分栏', sheet.hasIdent === true)
  check('卷面写命题依据', sheet.hasBasis === true)
  check('卷面有页脚', sheet.hasFoot === true)
  check('KaTeX 本地资产已加载', sheet.katexLoaded === true)
  check('结构式绘制库已加载', sheet.drawerLoaded === true)
  check('答案页每题一条', sheet.answers === 20, `${sheet.answers} 条`)
  check('答案页每题一个记入错题按钮', sheet.marks === 20, `${sheet.marks} 个`)
  await paper.shot('print-paper', '#sheet')

  // ── 4. 打印媒体：工具条必须消失 ────────────────────────────────
  const printCss = await paper.evaluate(`(() => {
    const bar = document.querySelector('.bar')
    if (!bar) return { hasBar: false }
    const screenDisplay = getComputedStyle(bar).display
    return { hasBar: true, screenDisplay, media: matchMedia('print').matches }
  })()`)
  check('屏幕上有打印工具条', printCss.hasBar === true && printCss.screenDisplay !== 'none', printCss.screenDisplay)

  await paper.call('Emulation.setEmulatedMedia', { media: 'print' })
  await sleep(500)
  const printMedia = await paper.evaluate(`(() => {
    const bar = document.querySelector('.bar')
    const sheetEl = document.querySelector('#sheet')
    const q = document.querySelector('#sheet .q')
    // @page 与打印媒体规则只能从 CSSOM 读：getComputedStyle 在屏幕设备上
    // 拿不到分页框的尺寸（.sheet 在打印媒体里是 width:auto，会把视口宽
    // 原样报回来，那是 1418px，不是纸宽）。
    let pageSize = ''
    let sheetPrintWidth = ''
    for (const sheetCss of document.styleSheets) {
      let rules
      try { rules = sheetCss.cssRules } catch { continue }
      for (const rule of rules ?? []) {
        if (rule.type === CSSRule.PAGE_RULE || /^@page/.test(rule.cssText ?? '')) {
          pageSize = rule.style?.size || rule.cssText
        }
        if (rule.type === CSSRule.MEDIA_RULE && /print/.test(rule.conditionText ?? rule.media?.mediaText ?? '')) {
          for (const inner of rule.cssRules ?? []) {
            if ((inner.selectorText ?? '') === '.sheet') sheetPrintWidth = inner.style.width
          }
        }
      }
    }
    return {
      barDisplay: bar ? getComputedStyle(bar).display : 'missing',
      sheetWidth: sheetEl ? getComputedStyle(sheetEl).width : '',
      qBreak: q ? getComputedStyle(q).breakInside : '',
      pageSize,
      sheetPrintWidth,
    }
  })()`)
  check('打印媒体下工具条隐藏', printMedia.barDisplay === 'none', printMedia.barDisplay)
  check('@page 声明 A4', /A4/i.test(printMedia.pageSize), printMedia.pageSize)
  check('打印媒体下卷面宽由纸张决定（width:auto）', printMedia.sheetPrintWidth === 'auto', printMedia.sheetPrintWidth)
  check('题目禁止跨页断开', printMedia.qBreak === 'avoid', printMedia.qBreak)
  await paper.call('Emulation.setEmulatedMedia', { media: '' })
  await sleep(300)

  // ── 4b. 真出一份 A4 PDF：页数与体积 ──────────────────────────
  const { data: pdfB64 } = await paper.call('Page.printToPDF', {
    printBackground: true,
    paperWidth: 8.27,
    paperHeight: 11.69,
    marginTop: 0.63,
    marginBottom: 0.63,
    marginLeft: 0.71,
    marginRight: 0.71,
  })
  const pdf = Buffer.from(pdfB64, 'base64')
  writeFileSync(join(OUT, 'exam.pdf'), pdf)
  const pdfText = pdf.toString('latin1')
  const pdfPages = (pdfText.match(/\/Type\s*\/Page[^s]/g) ?? []).length
  check('打印导出 A4 PDF 成功', pdf.length > 20000, `${Math.round(pdf.length / 1024)} KB`)
  check('PDF 自动分页（≥2 页：卷面 + 答案页）', pdfPages >= 2, `${pdfPages} 页`)

  // ── 5. 答案页「记入错题」真的写库 ──────────────────────────────
  const marked = await paper.evaluate(`(async () => {
    const sleep = (ms) => new Promise(r => setTimeout(r, ms))
    const btn = document.querySelector('#sheet .answers .mark')
    btn.click()
    await sleep(1600)
    return {
      text: btn.textContent.trim(),
      done: btn.classList.contains('done'),
      disabled: btn.disabled,
      hint: document.getElementById('barHint')?.textContent?.trim() ?? '',
    }
  })()`)
  check('记入错题成功并置态', marked.done === true && /已记入/.test(marked.text), `${marked.text}　${marked.hint}`)

  const afterMark = await main.evaluate(`(async () => {
    const sleep = (ms) => new Promise(r => setTimeout(r, ms))
    const data = await (await fetch('api/mistakes?subject=' + encodeURIComponent(${JSON.stringify(SUBJECT)}))).json()
    return { total: data.total ?? 0, top: data.mistakes?.[0]?.stem?.slice(0, 30) ?? '' }
  })()`)
  check('错题本收到这条错题', afterMark.total >= 1, `${afterMark.total} 条　${afterMark.top}`)

  // ── 6. 导出 .tex / .md 走真下载 ───────────────────────────────
  const exported = await paper.evaluate(`(async () => {
    const sleep = (ms) => new Promise(r => setTimeout(r, ms))
    const seen = []
    const realClick = HTMLAnchorElement.prototype.click
    HTMLAnchorElement.prototype.click = function () { seen.push(this.href) }
    document.getElementById('btnTex').click()
    await sleep(300)
    document.getElementById('btnMd').click()
    await sleep(300)
    HTMLAnchorElement.prototype.click = realClick
    return seen
  })()`)
  check('导出按钮发出 .tex 与 .md 两个地址',
    exported.length === 2 && /format=tex/.test(exported[0]) && /format=md/.test(exported[1]),
    exported.join(' | ').slice(0, 120))
  check('答案页导出带 which=answer', /which=answer/.test(exported[0] ?? ''), exported[0]?.slice(-40) ?? '')

  // ── 7. 删除卷子 ───────────────────────────────────────────────
  const removed = await main.evaluate(`(async () => {
    const sleep = (ms) => new Promise(r => setTimeout(r, ms))
    const before = document.querySelectorAll('#exList .ex-row').length
    document.querySelector('#exList .ex-row [data-act="del"]').click()
    await sleep(200)
    document.getElementById('cmConfirmOk')?.click()
    await sleep(1800)
    const after = document.querySelectorAll('#exList .ex-row').length
    return { before, after, toast: document.getElementById('toast').textContent }
  })()`)
  check('删卷后列表减少', removed.after === removed.before - 1, `${removed.before} → ${removed.after}`)

  // ── 8. 坏样卷不炸页面 ─────────────────────────────────────────
  const badSample = await main.evaluate(`(async () => {
    const sleep = (ms) => new Promise(r => setTimeout(r, ms))
    const res = await fetch('api/exam/blueprint?subject=' + encodeURIComponent(${JSON.stringify(SUBJECT)}) + '&phase=final&total=8&sample=res_nonexistent')
    const data = await res.json()
    return { status: res.status, ok: data.ok, reason: String(data.reason ?? data.error ?? '') }
  })()`)
  check('坏样卷给结构化拒绝而非崩', badSample.ok === false && badSample.reason.length > 0,
    `${badSample.status} ${badSample.reason}`)

  check('主窗无 JS 异常', exceptions.length === 0, exceptions.slice(0, 2).join(' | '))
  check('主窗无 console 错误', consoleErrors.length === 0, consoleErrors.slice(0, 2).join(' | '))

  writeFileSync(join(OUT, 'verdict.json'), JSON.stringify({
    url: URL_TARGET, printUrl, results, consoleErrors, exceptions,
  }, null, 2))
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
