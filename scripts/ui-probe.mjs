/**
 * Headless UI probe: drives the desk in real Chrome through CDP.
 *
 * `node scripts/ui-probe.mjs --url http://127.0.0.1:4191/selfstudy/ --out D:/tmp/ui`
 *
 * Boots Chrome with `--headless=new --remote-debugging-port`, attaches over the
 * built-in WebSocket (Node 22+), then: collects console errors and page
 * exceptions, switches to the 资料 tab, selects the first resource, opens the
 * first unit, screenshots both, and finally reports a small JSON verdict.
 * Every assertion is behavioural — nothing is read out of the source.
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

const URL_TARGET = argOf('--url', 'http://127.0.0.1:4191/selfstudy/')
const OUT = argOf('--out', join(process.cwd(), '_tmp/ui'))
const PORT = Number(argOf('--port', '9333'))
const CHROME = argOf('--chrome', 'C:/Program Files/Google/Chrome/Application/chrome.exe')

mkdirSync(OUT, { recursive: true })

const chrome = spawn(CHROME, [
  '--headless=new',
  `--remote-debugging-port=${PORT}`,
  '--no-first-run',
  '--no-default-browser-check',
  '--disable-gpu',
  '--hide-scrollbars',
  `--user-data-dir=${join(OUT, 'profile')}`,
  '--window-size=1440,1000',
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
  for (let i = 0; i < 60; i += 1) {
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

  // One page target, then everything runs in that page session.
  const { targetId } = await send('Target.createTarget', { url: 'about:blank' })
  const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true })

  const call = (method, params) => send(method, params, sessionId)
  await call('Page.enable')
  await call('Runtime.enable')
  await call('Log.enable')

  await call('Page.navigate', { url: URL_TARGET })
  await sleep(2500)

  const evaluate = async (expression) => {
    const res = await call('Runtime.evaluate', {
      expression, awaitPromise: true, returnByValue: true,
    })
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

  // ── 1. 页面是否起来了 ──────────────────────────────────────────
  const booted = await evaluate(`({
    title: document.title,
    subjects: [...document.querySelectorAll('#subjectSel option')].map(o => o.textContent),
    stats: document.querySelectorAll('#statGrid .stat').length,
    toast: document.getElementById('toast').textContent,
  })`)
  check('页面加载', booted.subjects.length > 0, `学科 ${JSON.stringify(booted.subjects)}`)
  check('统计卡渲染', booted.stats > 0, `${booted.stats} 张`)

  // ── 2. 资料页（先切到 math 学科，夹具都在那里） ────────────────
  const switched = await evaluate(`(async () => {
    const sel = document.getElementById('subjectSel')
    sel.value = 'math'
    sel.dispatchEvent(new Event('change'))
    await new Promise(r => setTimeout(r, 900))
    return sel.value
  })()`)
  check('切到 math 学科', switched === 'math', `当前 ${switched}`)

  await evaluate(`document.querySelector('#tabs button[data-tab="docs"]').click()`)
  await sleep(1500)
  const docs = await evaluate(`({
    visible: !document.getElementById('panel-docs').hidden,
    resources: [...document.querySelectorAll('#resList li')].map(li => ({
      id: li.dataset.id, text: li.textContent.replace(/\\s+/g, ' ').trim(),
    })),
    head: document.getElementById('unitHead').textContent,
    units: [...document.querySelectorAll('#unitList li')].map(li => li.textContent.replace(/\\s+/g, ' ').trim()),
  })`)
  check('资料页可见', docs.visible)
  check('金库列出资料', docs.resources.length >= 2, `${docs.resources.length} 份：${docs.resources.map((r) => r.text).join(' | ')}`)
  check('默认选中首份并列出单元', docs.units.length > 0, `${docs.units.length} 单元 · ${docs.head}`)
  const shotDocs = await shot('docs-list', '#panel-docs')

  // ── 3. 打开一个单元，看 Markdown + 公式 + 图片 ────────────────
  await evaluate(`document.querySelectorAll('#unitList li')[0].click()`)
  await sleep(1800)
  const unit = await evaluate(`(() => {
    const r = document.getElementById('unitReader')
    return {
      hidden: r.hidden,
      headings: r.querySelectorAll('h1,h2,h3').length,
      paras: r.querySelectorAll('p').length,
      imgs: [...r.querySelectorAll('img')].map(i => ({ src: i.getAttribute('src'), w: i.naturalWidth })),
      katex: r.querySelectorAll('.katex').length,
      text: r.textContent.slice(0, 160).replace(/\\s+/g, ' ').trim(),
    }
  })()`)
  check('单元正文渲染', unit.hidden === false && unit.paras > 0, `${unit.paras} 段 · ${unit.text.slice(0, 60)}…`)
  check('图片加载', unit.imgs.length === 0 || unit.imgs.every((i) => i.w > 0),
    unit.imgs.length ? `${unit.imgs.length} 张，宽度 ${unit.imgs.map((i) => i.w).join(',')}` : '本单元无图')
  const shotUnit = await shot('docs-unit', '#unitReader')

  // ── 4. 切到扫描版教材，验证裁图 ───────────────────────────────
  const picked = await evaluate(`(() => {
    const li = [...document.querySelectorAll('#resList li')].find(x => /教材/.test(x.textContent))
    if (!li) return null
    li.click()
    return li.dataset.id
  })()`)
  if (picked) {
    await sleep(1500)
    await evaluate(`document.querySelectorAll('#unitList li')[0].click()`)
    await sleep(2000)
    // `.reader` 是 overflow:auto 的滚动容器，图片又在首屏下方，`loading="lazy"`
    // 不会自己触发 —— 探针必须显式改 eager 并等 decode，否则读到的是 0×0。
    const scan = await evaluate(`(async () => {
      const r = document.getElementById('unitReader')
      const imgs = [...r.querySelectorAll('img')]
      for (const i of imgs) i.loading = 'eager'
      await Promise.all(imgs.map((i) => i.decode().catch(() => {})))
      return {
        imgs: imgs.map(i => ({ src: i.getAttribute('src'), w: i.naturalWidth, h: i.naturalHeight })),
        anchor: r.querySelector('.anchor')?.textContent ?? '',
        katex: r.querySelectorAll('.katex').length,
      }
    })()`)
    check('扫描版裁图加载', scan.imgs.length > 0 && scan.imgs.every((i) => i.w > 0),
      scan.imgs.length ? `${scan.imgs.length} 张 · 首张 ${scan.imgs[0].w}×${scan.imgs[0].h}` : '无裁图')
    check('页码锚点', /第\s*\d+\s*页/.test(scan.anchor), scan.anchor)
    // 公式只在教材单元里（定理含 $f(x)$）；课件封面本来没有公式，断言放这里才对。
    check('KaTeX 公式渲染', scan.katex > 0, `${scan.katex} 个公式节点`)
    await shot('docs-scan', '#unitReader')
  } else {
    check('扫描版裁图加载', false, '金库中没找到教材')
  }

  // ── 5. 导入表单预检（不提交） ─────────────────────────────────
  const planProbe = await evaluate(`(async () => {
    const res = await fetch('./api/import/plan', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        subjectId: 'math', docRole: 'textbook',
        sourcePath: 'D:/dsh/selfstudy/dsh-selfstudy/fixtures/textbook-scan-40p.pdf',
        title: '微积分专题_扫描版40页',
      }),
    })
    return await res.json()
  })()`)
  check('预检接口可用', planProbe.ok === true, `conflict=${planProbe.plan?.conflict} pages=${planProbe.plan?.probe?.pages}`)
  check('预检报冲突', planProbe.plan?.conflict === true,
    `同名 ${planProbe.plan?.sameTitle?.length ?? 0} 版 · actions ${JSON.stringify(planProbe.plan?.actions)}`)

  // 冲突弹窗：走真实 UI 路径 —— 填表单 → 点导入 → 预检报冲突 → 弹窗出现 →
  // 断言三选一可见 → 点取消。取消在 commit 之前中止，不会真的写库。
  const modal = await evaluate(`(async () => {
    const sleep = (ms) => new Promise(r => setTimeout(r, ms))
    document.getElementById('impRole').value = 'textbook'
    document.getElementById('impPath').value = 'D:/dsh/selfstudy/dsh-selfstudy/fixtures/textbook-scan-40p.pdf'
    document.getElementById('impTitle').value = '微积分专题_扫描版40页'
    document.getElementById('impGo').click()
    for (let i = 0; i < 120 && document.getElementById('conflictModal').hidden; i++) await sleep(250)
    const m = document.getElementById('conflictModal')
    const radios = [...m.querySelectorAll('input[name="cmAction"]')].map(r => r.value)
    const kv = m.querySelector('#cmKv')?.textContent ?? ''
    const shown = !m.hidden
    document.getElementById('cmCancel').click()
    await sleep(300)
    return { shown, radios, kv: kv.slice(0, 80), closedAfterCancel: m.hidden }
  })()`)
  check('冲突弹窗弹出', modal.shown === true, modal.shown ? '已弹出' : '未弹出')
  check('弹窗三选一可见',
    ['canonical', 'supplement', 'skip'].every((a) => modal.radios.includes(a)),
    JSON.stringify(modal.radios))
  check('弹窗展示资料元信息', /MB|页|hash/i.test(modal.kv), modal.kv)
  check('取消后弹窗关闭且未写库', modal.closedAfterCancel === true, String(modal.closedAfterCancel))

  // ── 6. 考纲页（M2.2）：降级提示 + 起草 + 打星 + 删除 ──────────
  await evaluate(`document.querySelector('#tabs button[data-tab="syllabus"]').click()`)
  await sleep(1200)
  const syBoot = await evaluate(`({
    visible: !document.getElementById('panel-syllabus').hidden,
    pill: document.getElementById('aiPill').textContent,
    pillClass: document.getElementById('aiPill').className,
    hint: document.getElementById('aiHint').textContent,
  })`)
  check('考纲页可见', syBoot.visible === true)
  check('无模型时标为不可用', syBoot.pillClass.includes('ai-off'), `${syBoot.pill} · ${syBoot.hint.slice(0, 48)}`)

  const drafted = await evaluate(`(async () => {
    const sleep = (ms) => new Promise(r => setTimeout(r, ms))
    document.getElementById('syDraft').click()
    for (let i = 0; i < 80; i++) {
      await sleep(250)
      if (document.querySelectorAll('#syList .wrow').length > 0) break
    }
    return {
      rows: document.querySelectorAll('#syList .wrow').length,
      log: document.getElementById('syLog').textContent,
      count: document.getElementById('syCount').textContent,
      empty: document.getElementById('syEmpty').hidden,
    }
  })()`)
  check('按大纲起草填出知识点', drafted.rows >= 5, `${drafted.rows} 行 · ${drafted.log}`)
  check('空态提示隐藏', drafted.empty === true, drafted.count)

  const starred = await evaluate(`(async () => {
    const sleep = (ms) => new Promise(r => setTimeout(r, ms))
    const row = document.querySelectorAll('#syList .wrow')[0]
    const topic = row.querySelector('.topic').textContent
    row.querySelector('button[data-w="3"]').click()
    await sleep(900)
    const again = [...document.querySelectorAll('#syList .wrow')]
      .find((r) => r.querySelector('.topic').textContent === topic)
    const pressed = [...again.querySelectorAll('button[data-w]')]
      .filter((b) => b.getAttribute('aria-pressed') === 'true')
      .map((b) => b.dataset.w)
    return { topic, pressed, rows: document.querySelectorAll('#syList .wrow').length }
  })()`)
  check('打星到 3 档', starred.pressed.length === 1 && starred.pressed[0] === '3',
    `${starred.topic} → ${JSON.stringify(starred.pressed)}`)
  await shot('syllabus', '#panel-syllabus')

  const removed = await evaluate(`(async () => {
    const sleep = (ms) => new Promise(r => setTimeout(r, ms))
    const before = document.querySelectorAll('#syList .wrow').length
    document.querySelectorAll('#syList .wrow .del')[0].click()
    for (let i = 0; i < 40; i++) {
      await sleep(200)
      if (document.querySelectorAll('#syList .wrow').length < before) break
    }
    return { before, after: document.querySelectorAll('#syList .wrow').length }
  })()`)
  check('删除单条生效', removed.after === removed.before - 1, `${removed.before} → ${removed.after}`)

  check('无 JS 异常', exceptions.length === 0, exceptions.slice(0, 3).join(' | '))
  check('无 console 错误', consoleErrors.length === 0, consoleErrors.slice(0, 3).join(' | '))

  writeFileSync(join(OUT, 'verdict.json'), JSON.stringify({
    url: URL_TARGET, results, consoleErrors, exceptions,
    screenshots: [shotDocs, shotUnit],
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
