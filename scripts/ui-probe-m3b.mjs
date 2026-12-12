/**
 * Headless UI probe for M3.2: 错题本标签页。
 *
 * `node scripts/ui-probe-m3b.mjs --url http://127.0.0.1:4199/selfstudy/ --out D:/tmp/ui-m3b`
 *
 * 与 `ui-probe-m3.mjs` 同一套 CDP 手法（Node 22+ 内建 WebSocket）。断言全部落在
 * 错题页的新增面上，并且刻意**从 UI 走完整条链路**：表单录入 → 列表渲染 →
 * 筛选 → 编辑 → 转卡 → 删除，而不是直接调后端接口——否则测不到接线。
 *
 * 离线解析是这套 UI 的主路径之一（计划 §M3.2 要求「离线可用」），所以专门断言
 * 「模型不可用时给出手写通道的提示，而不是一个红叉」。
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

const URL_TARGET = argOf('--url', 'http://127.0.0.1:4199/selfstudy/')
const OUT = argOf('--out', join(process.cwd(), '_tmp/ui-m3b'))
const PORT = Number(argOf('--port', '9362'))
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
    writeFileSync(join(OUT, `${name}.png`), Buffer.from(data, 'base64'))
  }

  // ── 0. 切学科并进入错题页 ─────────────────────────────────────
  await evaluate(`(async () => {
    const sel = document.getElementById('subjectSel')
    sel.value = ${JSON.stringify(SUBJECT)}
    sel.dispatchEvent(new Event('change'))
    await new Promise(r => setTimeout(r, 1200))
  })()`)

  // 夹具库会被反复跑，上一轮的「探针*」会污染计数与搜索断言。
  // 先在 UI 里删干净，让这一轮从确定状态起跑。
  const cleaned = await evaluate(`(async () => {
    const sleep = (ms) => new Promise(r => setTimeout(r, ms))
    document.querySelector('#tabs button[data-tab="mistakes"]').click()
    await sleep(1200)
    let removed = 0
    for (let round = 0; round < 12; round++) {
      const row = [...document.querySelectorAll('#mkList .mrow')]
        .find(r => /探针/.test(r.textContent))
      if (!row) break
      row.querySelector('[data-act="del"]').click()
      await sleep(200)
      document.getElementById('cmConfirmOk')?.click()
      await sleep(900)
      removed += 1
    }
    return removed
  })()`)
  console.log(`  · 清理上一轮遗留 ${cleaned} 条探针错题`)

  const entered = await evaluate(`(async () => {
    const sleep = (ms) => new Promise(r => setTimeout(r, ms))
    document.querySelector('#tabs button[data-tab="mistakes"]').click()
    await sleep(1500)
    return {
      visible: !document.getElementById('panel-mistakes').hidden,
      selected: document.querySelector('#tabs button[data-tab="mistakes"]').getAttribute('aria-selected'),
      errOptions: [...document.querySelectorAll('#mkErrType option')].map(o => o.value),
      hint: document.getElementById('mkHint').textContent,
      emptyShown: !document.getElementById('mkEmpty').hidden,
    }
  })()`)
  check('错题标签可进入', entered.visible === true && entered.selected === 'true')
  check('错因下拉填充四档', entered.errOptions.length === 4, entered.errOptions.join('/'))
  check('提示写明提醒阈值', /满 3 题/.test(entered.hint), entered.hint)

  // ── 1. 空题干必须被拦住 ───────────────────────────────────────
  const blocked = await evaluate(`(async () => {
    const sleep = (ms) => new Promise(r => setTimeout(r, ms))
    document.getElementById('mkStem').value = '   '
    document.getElementById('mkAdd').click()
    await sleep(700)
    return { toast: document.getElementById('toast').textContent }
  })()`)
  check('空题干被拒并提示', /题干不能空着/.test(blocked.toast), blocked.toast)

  // ── 2. 记三道同章错题 → 触发提醒 ───────────────────────────────
  const seeded = await evaluate(`(async () => {
    const sleep = (ms) => new Promise(r => setTimeout(r, ms))
    const add = async (stem, wrong, correct, err, chap) => {
      document.getElementById('mkStem').value = stem
      document.getElementById('mkWrong').value = wrong
      document.getElementById('mkCorrect').value = correct
      document.getElementById('mkErrType').value = err
      document.getElementById('mkChap').value = chap
      document.getElementById('mkAdd').click()
      await sleep(900)
    }
    await add('探针1：糖酵解限速酶是？', '己糖激酶', '磷酸果糖激酶-1', '知识缺口', '第9章_糖类和糖生物学')
    await add('探针2：三羧酸循环在哪进行？', '胞质', '线粒体基质', '记忆错误', '第9章_糖类和糖生物学')
    await add('探针3：1 mol 葡萄糖净产 ATP？', '36', '30 或 32', '计算失误', '第9章_糖类和糖生物学')
    return {
      rows: document.querySelectorAll('#mkList .mrow').length,
      total: document.getElementById('mkTotal').textContent,
      alert: document.getElementById('mkAlertNote').textContent,
      badge: document.getElementById('tabMistakeCount').textContent,
      stemCleared: document.getElementById('mkStem').value,
      toast: document.getElementById('toast').textContent,
    }
  })()`)
  check('三条错题都进列表', seeded.rows >= 3, `${seeded.rows} 行 · ${seeded.total}`)
  check('保存后表单清空', seeded.stemCleared === '', JSON.stringify(seeded.stemCleared))
  check('同章满 3 题给出提醒', /已错 3 题/.test(seeded.alert), seeded.alert)
  check('标签角标同步计数', Number(seeded.badge) >= 3, seeded.badge)

  // ── 3. 错因分布 ───────────────────────────────────────────────
  const dist = await evaluate(`({
    bars: [...document.querySelectorAll('#mkErrBars .errbar')].map(b => b.textContent.replace(/\\s+/g, ' ').trim()),
    hidden: document.getElementById('mkNoStat').hidden,
  })`)
  check('错因分布画出四档', dist.bars.length === 4, dist.bars.join(' | '))
  check('有错题时分布图不空', dist.hidden === true)
  await shot('mistakes-list', '#panel-mistakes')

  // ── 4. 搜索筛选：列表收窄但提醒不缩 ────────────────────────────
  const filtered = await evaluate(`(async () => {
    const sleep = (ms) => new Promise(r => setTimeout(r, ms))
    document.getElementById('mkSearch').value = '探针2'
    document.getElementById('mkSearchBtn').click()
    await sleep(1000)
    return {
      rows: document.querySelectorAll('#mkList .mrow').length,
      alert: document.getElementById('mkAlertNote').textContent,
      page: document.getElementById('mkPageInfo').textContent,
    }
  })()`)
  check('搜索后列表只剩命中项', filtered.rows === 1, `${filtered.rows} 行 · ${filtered.page}`)
  check('搜索不吃掉同章提醒', /已错 3 题/.test(filtered.alert), filtered.alert)

  const cleared = await evaluate(`(async () => {
    const sleep = (ms) => new Promise(r => setTimeout(r, ms))
    document.getElementById('mkSearch').value = ''
    document.getElementById('mkSearchBtn').click()
    await sleep(1000)
    return document.querySelectorAll('#mkList .mrow').length
  })()`)
  check('清空搜索后列表恢复', cleared >= 3, `${cleared} 行`)

  // ── 5. 编辑：改题干会作废解析 ─────────────────────────────────
  const edited = await evaluate(`(async () => {
    const sleep = (ms) => new Promise(r => setTimeout(r, ms))
    const row = [...document.querySelectorAll('#mkList .mrow')]
      .find(r => /探针1/.test(r.textContent))
    row.querySelector('[data-act="edit"]').click()
    await sleep(400)
    const filled = {
      stem: document.getElementById('mkStem').value,
      wrong: document.getElementById('mkWrong').value,
      editNoteShown: !document.getElementById('mkEditNote').hidden,
      btn: document.getElementById('mkAdd').textContent,
    }
    document.getElementById('mkStem').value = '探针1改：糖酵解第一步的酶是？'
    document.getElementById('mkCorrect').value = '己糖激酶'
    document.getElementById('mkAdd').click()
    await sleep(1200)
    const after = [...document.querySelectorAll('#mkList .mrow')]
      .map(r => r.textContent.replace(/\\s+/g, ' ').trim())
    return {
      filled,
      found: after.find(t => /探针1改/.test(t)) ?? '',
      oldGone: !after.some(t => /探针1：糖酵解限速酶/.test(t)),
      toast: document.getElementById('toast').textContent,
    }
  })()`)
  check('编辑时回填原题干', /探针1：糖酵解限速酶/.test(edited.filled.stem), edited.filled.stem)
  check('编辑态提示与按钮文案切换', edited.filled.editNoteShown === true && edited.filled.btn === '保存修改')
  check('改题干后列表更新', /探针1改/.test(edited.found), edited.found.slice(0, 80))
  check('旧题干不再出现（未生成重复行）', edited.oldGone === true)

  // ── 6. 离线 AI 解析：给出可操作提示，不是死路 ──────────────────
  const explain = await evaluate(`(async () => {
    const sleep = (ms) => new Promise(r => setTimeout(r, ms))
    const row = [...document.querySelectorAll('#mkList .mrow')].find(r => /探针1改/.test(r.textContent))
    row.querySelector('[data-act="explain"]').click()
    await sleep(2500)
    return {
      toast: document.getElementById('toast').textContent,
      note: row.querySelector('.note').textContent.trim(),
    }
  })()`)
  check('离线解析给出「可手写」的出路', /手写解析/.test(explain.toast), explain.toast)
  check('离线解析不留残影文字', !/解析中/.test(explain.note), explain.note.slice(0, 60))

  // ── 7. 手写解析（离线唯一通道）────────────────────────────────
  const manual = await evaluate(`(async () => {
    const sleep = (ms) => new Promise(r => setTimeout(r, ms))
    window.prompt = () => '手写解析：PFK-1 是限速酶，受 ATP/柠檬酸抑制。'
    const row = [...document.querySelectorAll('#mkList .mrow')].find(r => /探针1改/.test(r.textContent))
    row.querySelector('[data-act="note"]').click()
    await sleep(1400)
    const rows = [...document.querySelectorAll('#mkList .mrow')]
    const target = rows.find(r => /探针1改/.test(r.textContent))
    return { note: target?.querySelector('.note')?.textContent?.trim() ?? '', toast: document.getElementById('toast').textContent }
  })()`)
  check('手写解析落库并回显', /PFK-1 是限速酶/.test(manual.note), manual.note.slice(0, 60))
  check('手写解析给出保存提示', /解析已保存/.test(manual.toast), manual.toast)

  // ── 8. 转卡 ───────────────────────────────────────────────────
  const toCard = await evaluate(`(async () => {
    const sleep = (ms) => new Promise(r => setTimeout(r, ms))
    const row = [...document.querySelectorAll('#mkList .mrow')].find(r => /探针1改/.test(r.textContent))
    row.querySelector('[data-act="card"]').click()
    await sleep(1600)
    const rows = [...document.querySelectorAll('#mkList .mrow')]
    const target = rows.find(r => /探针1改/.test(r.textContent))
    return {
      meta: target?.querySelector('.meta')?.textContent ?? '',
      btn: target?.querySelector('[data-act="card"]')?.textContent ?? '',
      toast: document.getElementById('toast').textContent,
    }
  })()`)
  check('转卡后行内标注「已转卡」', /已转卡/.test(toCard.meta), toCard.meta)
  check('按钮改为「查看卡」', toCard.btn === '查看卡', toCard.btn)

  const cardExists = await evaluate(`(async () => {
    const sleep = (ms) => new Promise(r => setTimeout(r, ms))
    document.querySelector('#tabs button[data-tab="cards"]').click()
    await sleep(1400)
    document.getElementById('cardSearch').value = '探针1改'
    document.getElementById('cardSearchBtn').click()
    await sleep(1200)
    return {
      rows: [...document.querySelectorAll('#cardRows tr')].map(tr => tr.textContent.replace(/\\s+/g, ' ').trim()),
    }
  })()`)
  check('卡片出现在题库且待审', cardExists.rows.some((r) => /探针1改/.test(r) && /pending/.test(r)),
    cardExists.rows[0] ?? '（无行）')

  const reused = await evaluate(`(async () => {
    const sleep = (ms) => new Promise(r => setTimeout(r, ms))
    document.querySelector('#tabs button[data-tab="mistakes"]').click()
    await sleep(1200)
    const row = [...document.querySelectorAll('#mkList .mrow')].find(r => /探针1改/.test(r.textContent))
    row.querySelector('[data-act="card"]').click()
    await sleep(1400)
    return { toast: document.getElementById('toast').textContent }
  })()`)
  check('重复转卡走幂等路径', /早就转过卡/.test(reused.toast), reused.toast)

  // ── 9. 删除错题，卡片留下 ─────────────────────────────────────
  const deleted = await evaluate(`(async () => {
    const sleep = (ms) => new Promise(r => setTimeout(r, ms))
    const row = [...document.querySelectorAll('#mkList .mrow')].find(r => /探针1改/.test(r.textContent))
    row.querySelector('[data-act="del"]').click()
    await sleep(200)
    document.getElementById('cmConfirmOk')?.click()
    await sleep(1400)
    const rows = [...document.querySelectorAll('#mkList .mrow')]
    return {
      gone: !rows.some(r => /探针1改/.test(r.textContent)),
      toast: document.getElementById('toast').textContent,
    }
  })()`)
  check('删除后该行消失', deleted.gone === true, deleted.toast)

  const cardSurvived = await evaluate(`(async () => {
    const sleep = (ms) => new Promise(r => setTimeout(r, ms))
    document.querySelector('#tabs button[data-tab="cards"]').click()
    await sleep(1300)
    document.getElementById('cardSearch').value = '探针1改'
    document.getElementById('cardSearchBtn').click()
    await sleep(1200)
    return [...document.querySelectorAll('#cardRows tr')].map(tr => tr.textContent.replace(/\\s+/g, ' ').trim())
  })()`)
  check('删错题不连带删卡', cardSurvived.some((r) => /探针1改/.test(r)), cardSurvived[0] ?? '（无行）')

  // ── 9.5 错题题干也能 Ctrl+V 贴结构式截图 ──────────────────────
  const pasted = await evaluate(`(async () => {
    const sleep = (ms) => new Promise(r => setTimeout(r, ms))
    const b64 = 'iVBORw0KGgoAAAANSUhEUgAAAAQAAAAECAYAAACp8Z5+AAAAFklEQVR4nGP8z8DAwMDAxMDAwMAAAA8AAQDJ/pnvAAAAAElFTkSuQmCC'
    const bin = atob(b64)
    const bytes = new Uint8Array(bin.length)
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
    const file = new File([bytes], 'mech.png', { type: 'image/png' })
    const stem = document.getElementById('mkStem')
    stem.focus()
    const dt = new DataTransfer()
    dt.items.add(file)
    stem.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }))
    for (let i = 0; i < 60 && !/user_images/.test(stem.value); i++) await sleep(200)
    return { value: stem.value, toast: document.getElementById('toast').textContent }
  })()`)
  check('错题题干支持粘贴结构式截图', /!\[\]\(user_images\//.test(pasted.value), pasted.value.slice(0, 70))

  // ── 9.6 解析里的 ```smiles 围栏必须画成结构式 ─────────────────
  const smiles = await evaluate(`(async () => {
    const sleep = (ms) => new Promise(r => setTimeout(r, ms))
    const tick = String.fromCharCode(96).repeat(3)
    const fence = tick + 'smiles'
    window.prompt = () => ['限速步骤：', fence, 'OC[C@H]1OC(O)(CO)[C@@H](O)[C@@H]1O', tick].join(String.fromCharCode(10))
    const row = [...document.querySelectorAll('#mkList .mrow')].find(r => /探针2/.test(r.textContent))
    row.querySelector('[data-act="note"]').click()
    await sleep(1800)
    const target = [...document.querySelectorAll('#mkList .mrow')].find(r => /探针2/.test(r.textContent))
    const box = target?.querySelector('.note .smiles')
    return {
      hasBox: Boolean(box),
      hasSvg: Boolean(box?.querySelector('svg')),
      paths: box?.querySelectorAll('svg path').length ?? 0,
      text: target?.querySelector('.note')?.textContent?.trim()?.slice(0, 40) ?? '',
    }
  })()`)
  check('解析中的 smiles 围栏画出结构式', smiles.hasBox === true && smiles.hasSvg === true, `${smiles.paths} 条 path`)
  check('smiles 源码不外泄成文字', !/OC\[C@H\]/.test(smiles.text), smiles.text)

  // ── 10. 分页边界 ──────────────────────────────────────────────
  const pager = await evaluate(`(async () => {
    const sleep = (ms) => new Promise(r => setTimeout(r, ms))
    document.querySelector('#tabs button[data-tab="mistakes"]').click()
    await sleep(1300)
    return {
      prevDisabled: document.getElementById('mkPrev').disabled,
      nextDisabled: document.getElementById('mkNext').disabled,
      page: document.getElementById('mkPageInfo').textContent,
    }
  })()`)
  check('首页「上一页」禁用', pager.prevDisabled === true, pager.page)
  check('不足一页时「下一页」禁用', pager.nextDisabled === true, pager.page)
  await shot('mistakes-after', '#panel-mistakes')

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
