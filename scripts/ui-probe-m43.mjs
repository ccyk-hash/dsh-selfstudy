/**
 * M4.3 前端探针：数据逃生舱（导出 CSV / Markdown / APKG / .tex）。
 *
 * `node scripts/ui-probe-m43.mjs --url http://127.0.0.1:4173/selfstudy/`
 *
 * 只读探针：点导出按钮只会让浏览器把文件下载到临时目录，不改动任何数据。
 * 下载目录在 `_tmp/probe-m43/downloads`，每次运行前清空。
 */

import { spawn } from 'node:child_process'
import { mkdirSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'

const args = process.argv.slice(2)
const argOf = (name, fallback) => {
  const i = args.indexOf(name)
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback
}
const URL_TARGET = argOf('--url', 'http://127.0.0.1:4173/selfstudy/')
const OUT = argOf('--out', join(process.cwd(), '_tmp/probe-m43'))
const DL = join(OUT, 'downloads')
const PORT = Number(argOf('--port', '9381'))
const CHROME = argOf('--chrome', 'C:/Program Files/Google/Chrome/Application/chrome.exe')
rmSync(DL, { recursive: true, force: true })
mkdirSync(DL, { recursive: true })

const results = []
const ok = (n, d = '') => { results.push({ pass: true, n, d }); console.log(`  ✔ ${n}${d ? ` — ${d}` : ''}`) }
const bad = (n, d = '') => { results.push({ pass: false, n, d }); console.log(`  ✘ ${n}${d ? ` — ${d}` : ''}`) }
const eq = (n, got, want, d = '') => (JSON.stringify(got) === JSON.stringify(want)
  ? ok(n, d || JSON.stringify(got)) : bad(n, `期望 ${JSON.stringify(want)} 实际 ${JSON.stringify(got)}`))
const check = (n, cond, d = '') => (cond ? ok(n, d) : bad(n, d))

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

const waitFile = async (predicate, ms = 8000) => {
  const deadline = Date.now() + ms
  while (Date.now() < deadline) {
    const hit = readdirSync(DL).filter((n) => !n.endsWith('.crdownload')).find(predicate)
    if (hit) return hit
    await sleep(150)
  }
  return ''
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
  await call('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: DL, eventsEnabled: true })
    .catch(async () => {
      await send('Page.setDownloadBehavior', { behavior: 'allow', downloadPath: DL }, sessionId)
    })
  await call('Page.navigate', { url: URL_TARGET })
  await sleep(3000)

  const evaluate = async (expression) => {
    const res = await call('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })
    if (res.exceptionDetails) throw new Error(res.exceptionDetails.exception?.description ?? res.exceptionDetails.text)
    return res.result.value
  }

  console.log('\n① 今日页有「数据逃生舱」区块')
  eq('区块标题存在',
    await evaluate(`[...document.querySelectorAll('#panel-today h2')].map((h) => h.textContent.trim()).includes('数据逃生舱')`), true)
  eq('四个导出按钮齐备',
    await evaluate(`['expCsv','expMd','expApkg','expTex'].filter((id) => document.getElementById(id)).length`), 4)
  eq('范围下拉存在', await evaluate(`!!document.getElementById('expScope')`), true)
  eq('CSV 按钮文案', await evaluate(`document.getElementById('expCsv').textContent.trim()`), '导出 CSV')
  eq('APKG 按钮文案', await evaluate(`document.getElementById('expApkg').textContent.trim()`), '导出 APKG')

  console.log('\n② 概况行显示可导出总数与分科')
  {
    const info = await evaluate(`document.getElementById('expInfo').textContent`)
    const status = await evaluate(`fetch('./api/export/status').then((r) => r.json())`)
    check('概况行含「共 N 张卡可导出」', /共 \d+ 张卡可导出/.test(info), info.slice(0, 80))
    check('概况行的 N 与 status.total 一致', info.includes(`共 ${status.total} 张卡可导出`), `total=${status.total}`)
    const opts = await evaluate(`[...document.getElementById('expScope').options].map((o) => o.value)`)
    eq('范围下拉首项是「全部学科」', opts[0], '')
    // 下拉列的是**全部学科**（含 0 张卡的），不是只列有卡的——0 张卡的学科也该能选中。
    const subjects = await evaluate(`fetch('./api/subjects').then((r) => r.json())`)
    eq('范围下拉学科数 = 学科数 + 1', opts.length, subjects.subjects.length + 1, `${subjects.subjects.length} 学科`)
    check('每个有卡的学科都在下拉里',
      status.bySubject.every((r) => opts.includes(r.id)),
      opts.filter(Boolean).join(','))
    check('范围下拉含 organic', opts.includes('organic'), opts.join(','))
  }

  console.log('\n③ 导出 CSV：真下载、真文件、真 BOM')
  {
    await evaluate(`document.getElementById('expCsv').click()`)
    const name = await waitFile((n) => n.endsWith('.csv'))
    check('CSV 已下载到磁盘', Boolean(name), name || readdirSync(DL).join(','))
    if (name) {
      const buf = readFileSync(join(DL, name))
      check('文件名形如 selfstudy-cards-all-<日期>.csv', /^selfstudy-cards-all-\d{8}\.csv$/.test(name), name)
      eq('文件以 UTF-8 BOM 开头', [...buf.subarray(0, 3)], [0xef, 0xbb, 0xbf])
      const text = buf.subarray(3).toString('utf8')
      check('无 U+FFFD', !text.includes('\ufffd'))
      const rows = text.split('\r\n').filter((l) => l.length > 0)
      const status = await evaluate(`fetch('./api/export/status').then((r) => r.json())`)
      eq('物理行数 = 卡片数 + 表头', rows.length, status.total + 1)
      check('表头是 CSV_COLUMNS 契约',
        rows[0] === 'id,subject_id,subject_name,chap,kind,front,back,tags,audit,state,s,d,due,reps,lapses,src',
        rows[0].slice(0, 60))
      check('文件大小合理（>100KB）', statSync(join(DL, name)).size > 100 * 1024,
        `${(statSync(join(DL, name)).size / 1024).toFixed(0)}KB`)
    }
  }

  console.log('\n④ 导出 APKG：真 ZIP 签名 + 真体积')
  {
    await evaluate(`document.getElementById('expApkg').click()`)
    const name = await waitFile((n) => n.endsWith('.apkg'))
    check('APKG 已下载到磁盘', Boolean(name), name || readdirSync(DL).join(','))
    if (name) {
      const buf = readFileSync(join(DL, name))
      eq('以 ZIP 本地文件头 PK\\x03\\x04 开头', [...buf.subarray(0, 4)], [0x50, 0x4b, 0x03, 0x04])
      check('文件名形如 selfstudy-cards-all-<日期>.apkg', /^selfstudy-cards-all-\d{8}\.apkg$/.test(name), name)
      check('体积 > 100KB（不是空壳）', buf.length > 100 * 1024, `${(buf.length / 1024).toFixed(0)}KB`)
      check('包内含 collection.anki2 条目名', buf.includes(Buffer.from('collection.anki2')))
    }
  }

  console.log('\n⑤ 导出 Markdown 与 .tex')
  {
    await evaluate(`document.getElementById('expMd').click()`)
    const mdName = await waitFile((n) => n.endsWith('.md'))
    check('Markdown 已下载', Boolean(mdName), mdName || '')
    if (mdName) {
      const text = readFileSync(join(DL, mdName), 'utf8')
      const status = await evaluate(`fetch('./api/export/status').then((r) => r.json())`)
      check('Markdown 卡片小节数 = 卡片数',
        (text.match(/^### /gm) ?? []).length === status.total,
        `${(text.match(/^### /gm) ?? []).length} / ${status.total}`)
      check('Markdown 无 U+FFFD', !text.includes('\ufffd'))
    }
    await evaluate(`document.getElementById('expTex').click()`)
    const texName = await waitFile((n) => n.endsWith('.tex'))
    check('.tex 已下载', Boolean(texName), texName || '')
    if (texName) {
      const text = readFileSync(join(DL, texName), 'utf8')
      check('.tex 是 ctexart 文档类', text.includes('\\documentclass') && text.includes('ctexart'))
      check('.tex 加载 mhchem', text.includes('mhchem'))
      check('.tex 无 U+FFFD', !text.includes('\ufffd'))
    }
  }

  console.log('\n⑥ 单科范围：文件名带学科、行数只算该科')
  {
    const status = await evaluate(`fetch('./api/export/status').then((r) => r.json())`)
    const pick = status.bySubject.find((r) => r.id === 'organic')
    await evaluate(`(() => {
      const sel = document.getElementById('expScope')
      sel.value = 'organic'
      sel.dispatchEvent(new Event('change', { bubbles: true }))
    })()`)
    await sleep(300)
    await evaluate(`document.getElementById('expCsv').click()`)
    const name = await waitFile((n) => /^selfstudy-cards-organic-\d{8}\.csv$/.test(n))
    check('单科 CSV 文件名带学科 id', Boolean(name), name || readdirSync(DL).join(','))
    if (name) {
      const text = readFileSync(join(DL, name), 'utf8')
      const rows = text.replace(/^\ufeff/, '').split('\r\n').filter((l) => l.length > 0)
      eq('单科 CSV 行数 = 该科卡片数 + 表头', rows.length, pick.n + 1, `organic n=${pick.n}`)
      const otherSubject = status.bySubject.find((r) => r.id !== 'organic' && r.n > 0)
      check('不含他科卡片',
        !rows.slice(1).some((l) => l.includes(`,${otherSubject.id},`)),
        `检查了 ${otherSubject.id}`)
    }
    await evaluate(`document.getElementById('expScope').value = ''`)
  }

  console.log('\n⑦ 切走再切回今日页，范围选择被保留（不被 reset 打回全部）')
  {
    await evaluate(`(() => {
      const sel = document.getElementById('expScope')
      sel.value = 'biochem'
      sel.dispatchEvent(new Event('change', { bubbles: true }))
    })()`)
    await evaluate(`document.querySelector('#tabs button[data-tab="stats"]').click()`)
    await sleep(600)
    await evaluate(`document.querySelector('#tabs button[data-tab="today"]').click()`)
    await sleep(600)
    eq('切回今日页后仍停在 biochem', await evaluate(`document.getElementById('expScope').value`), 'biochem')
    eq('概况行没有被重置成「—」',
      await evaluate(`/共 \\d+ 张卡可导出/.test(document.getElementById('expInfo').textContent)`), true)
    await evaluate(`document.getElementById('expScope').value = ''`)
  }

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
