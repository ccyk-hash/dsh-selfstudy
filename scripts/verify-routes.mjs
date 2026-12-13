#!/usr/bin/env node
/**
 * verify-routes.mjs — S2.2 验收：权重面在 serve-desk HTTP 上真的通。
 *
 * 为什么不用 fetch 直接调 lib：S2.2 的整个要点是「路由只有一份」。库函数通了
 * 不代表宿主挂上了；只有走 HTTP 才能证明 `dispatchCoreRoute` 的 ctx 被正确注入
 * （`withVault` / `aiScope`），也才能证明删掉宿主层重复实现之后没留下空洞。
 *
 * 覆盖：
 *   ① GET  ai/status                 → 200，且如实回答 available:false（夹具无模型）
 *   ② GET  syllabus/sources          → 200，带出来源清单与角色统计
 *   ③ POST ai/weights/draft          → 200，离线起草出权重行
 *   ④ GET  ai/weights                → 200，能读回刚起草的行
 *   ⑤ POST ai/weights（手动打星）     → 200，且该行 locked=true
 *   ⑥ POST ai/weights/apply-diff     → 200，返回 summary 与 diff
 *   ⑥b POST ai/weights/apply-diff    → 750 条 / 308 KB 大载荷放行；64 KiB 与 2 MiB 超限各回 413
 *   ⑦ POST ai/weights/lock           → 200，能解锁
 *   ⑧ POST ai/weights/extract(dryRun)→ 400 + AI_UNAVAILABLE（没有模型时的值，不是崩）
 *   ⑨ GET  POST_ONLY 路由            → 405（不再静默落 404）
 *
 * 用法：node scripts/verify-routes.mjs [--db <study.db>]
 * 退出码：0 全绿 / 1 有失败项
 */
import { spawn } from 'node:child_process'
import { createServer } from 'node:net'
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const args = process.argv.slice(2)
const argOf = (name, fallback) => {
  const i = args.indexOf(name)
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback
}

function dataDir() {
  const cfg = process.env.DSH_STUDY_CONFIG ?? join(homedir(), '.dsh', 'dsh-study', 'config.json')
  if (existsSync(cfg)) {
    try {
      const j = JSON.parse(readFileSync(cfg, 'utf8'))
      if (typeof j.dataDir === 'string' && j.dataDir) return j.dataDir
    } catch { /* 配置坏了就退回默认 */ }
  }
  return 'D:/dsh/selfstudy/data'
}

const SOURCE = resolve(argOf('--db', join(dataDir(), 'study.db')))

const results = []
const ok = (name, detail = '') => { results.push({ pass: true, name }); console.log(`  ✔ ${name}${detail ? ` — ${detail}` : ''}`) }
const bad = (name, detail = '') => { results.push({ pass: false, name, detail }); console.log(`  ✘ ${name}${detail ? ` — ${detail}` : ''}`) }

/** 让内核挑一个空闲端口：并行跑验收时不会互相顶。 */
function freePort() {
  return new Promise((res, rej) => {
    const srv = createServer()
    srv.once('error', rej)
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address()
      srv.close(() => res(port))
    })
  })
}

if (!existsSync(SOURCE)) {
  console.error(`找不到源库：${SOURCE}`)
  process.exit(1)
}

const port = await freePort()
const child = spawn(process.execPath, [join(ROOT, 'scripts/serve-desk.mjs'), '--port', String(port), '--db', SOURCE], {
  cwd: ROOT,
  stdio: ['ignore', 'pipe', 'pipe'],
})
let stderr = ''
child.stderr.on('data', (b) => { stderr += String(b) })

const ready = await new Promise((res) => {
  let buf = ''
  const timer = setTimeout(() => res(false), 25_000)
  child.stdout.on('data', (b) => {
    buf += String(b)
    if (buf.includes('desk fixture')) { clearTimeout(timer); res(true) }
  })
  child.once('exit', () => { clearTimeout(timer); res(false) })
})
if (!ready) {
  console.error('serve-desk 没起来：')
  console.error(stderr.slice(0, 2000))
  try { child.kill() } catch { /* ignore */ }
  process.exit(1)
}

const BASE = `http://127.0.0.1:${port}/selfstudy/api/`
const get = async (path) => {
  const r = await fetch(BASE + path)
  return { status: r.status, body: await r.json().catch(() => null) }
}
const post = async (path, payload) => {
  const r = await fetch(BASE + path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  })
  return { status: r.status, body: await r.json().catch(() => null) }
}

try {
  console.log('\n① ai/status')
  {
    const r = await get('ai/status')
    if (r.status === 200 && r.body?.available === false) ok('200 且如实回答没有模型')
    else bad('200 且如实回答没有模型', `${r.status} ${JSON.stringify(r.body)?.slice(0, 200)}`)
  }

  console.log('\n② syllabus/sources')
  const subject = process.env.VERIFY_SUBJECT ?? 'biochem'
  let sourcesCount = 0
  {
    const r = await get(`syllabus/sources?subject=${subject}`)
    sourcesCount = Array.isArray(r.body?.sources) ? r.body.sources.length : 0
    if (r.status === 200 && sourcesCount > 0) ok('200 且返回来源清单', `${sourcesCount} 份`)
    else bad('200 且返回来源清单', `${r.status} ${JSON.stringify(r.body)?.slice(0, 200)}`)
    if (r.body?.counts?.total === sourcesCount) ok('角色统计与清单条数一致')
    else bad('角色统计与清单条数一致', JSON.stringify(r.body?.counts))
    const noSubject = await get('syllabus/sources')
    if (noSubject.status === 400) ok('缺 subject 时 400')
    else bad('缺 subject 时 400', `${noSubject.status}`)

    // 章归属：自动建议（dryRun 不落库）+ 人工写入 + manual 保护
    const suggest = await post('syllabus/suggest-chapters', { subjectId: subject, dryRun: true })
    if (suggest.status === 200 && Array.isArray(suggest.body?.updated) && suggest.body?.dryRun === true) {
      ok('suggest-chapters dryRun 返回建议不落库', `扫描 ${suggest.body.scanned}，建议 ${suggest.body.updated.length}`)
    } else bad('suggest-chapters dryRun 返回建议不落库', `${suggest.status} ${JSON.stringify(suggest.body)?.slice(0, 200)}`)

    const target = (await get(`syllabus/sources?subject=${subject}`)).body?.sources?.[0]
    if (target?.id) {
      const set = await post('resources/chapter-hint', { resourceId: target.id, chapterHint: 'ch03' })
      if (set.status === 200 && set.body?.chapterHint === 'ch03' && set.body?.chapterHintSource === 'manual') {
        ok('POST resources/chapter-hint 写 manual 真源')
      } else bad('POST resources/chapter-hint 写 manual 真源', `${set.status} ${JSON.stringify(set.body)}`)

      const badHint = await post('resources/chapter-hint', { resourceId: 'res_not_exist', chapterHint: 'ch03' })
      if (badHint.status === 404) ok('未知资源 → 404')
      else bad('未知资源 → 404', `${badHint.status}`)
    } else bad('POST resources/chapter-hint 写 manual 真源', '没有可测资源')
  }

  console.log('\n③ ai/weights/draft')
  {
    const r = await post('ai/weights/draft', { subjectId: subject, phase: 'midterm' })
    if (r.status === 200 && r.body?.ok === true && Number(r.body.written) > 0) {
      ok('200 且起草出权重行', `${r.body.written} 条`)
    } else {
      bad('200 且起草出权重行', `${r.status} ${JSON.stringify(r.body)?.slice(0, 240)}`)
    }
  }

  console.log('\n④ GET ai/weights')
  let firstId = ''
  {
    const r = await get(`ai/weights?subject=${subject}&phase=midterm`)
    const weights = Array.isArray(r.body?.weights) ? r.body.weights : []
    firstId = weights[0]?.id ?? ''
    if (r.status === 200 && weights.length > 0) ok('200 且读回起草行', `${weights.length} 行`)
    else bad('200 且读回起草行', `${r.status} ${JSON.stringify(r.body)?.slice(0, 200)}`)
    if (weights.every((w) => typeof w.locked === 'boolean')) ok('列表带出 locked 字段')
    else bad('列表带出 locked 字段')
  }

  console.log('\n⑤ POST ai/weights（手动打星自动锁定）')
  {
    const r = await post('ai/weights', {
      subjectId: subject,
      phase: 'final',
      items: [{ topic: '免费基取代', weight: 3 }],
    })
    if (r.status === 200 && r.body?.ok === true && Number(r.body.written) === 1) ok('200 且写入 1 条')
    else bad('200 且写入 1 条', `${r.status} ${JSON.stringify(r.body)?.slice(0, 200)}`)
    const back = await get(`ai/weights?subject=${subject}&phase=final`)
    const row = (back.body?.weights ?? []).find((w) => w.topic === '免费基取代')
    if (row?.locked === true) ok('手动打星自动 locked=1')
    else bad('手动打星自动 locked=1', JSON.stringify(row))
  }

  console.log('\n⑥ POST ai/weights/apply-diff')
  {
    const r = await post('ai/weights/apply-diff', {
      subjectId: subject,
      phase: 'final',
      items: [{ unitId: '', topic: '免费基取代', weight: 1 }, { topic: '衍射分析', weight: 2 }],
    })
    if (r.status === 200 && r.body?.summary) {
      ok('200 且返回 summary/diff', JSON.stringify(r.body.summary))
    } else {
      bad('200 且返回 summary/diff', `${r.status} ${JSON.stringify(r.body)?.slice(0, 240)}`)
    }
    const kept = (r.body.diff ?? []).find((d) => d.topic === '免费基取代')
    if (kept?.status === 'keptManual') ok('locked 行在 Diff 里被保留')
    else bad('locked 行在 Diff 里被保留', JSON.stringify(kept))
  }

  console.log('\n⑥b POST ai/weights/apply-diff 大载荷（750 条 > 150 KB）与超限拦截')
  {
    const bulkItems = Array.from({ length: 750 }, (_, idx) => ({
      unitId: '',
      topic: `批量压测知识点_${idx}_氨基酸与蛋白质空间构象及二面角分析`,
      weight: (idx % 3) + 1,
      evidence: {
        reason: '离线信号起草压测：命中课件高频重点标记与章节核心概念',
        questionTypes: ['简答题'],
        examHits: idx % 2,
        examScore: idx % 2,
        docRole: 'slides',
        cues: ['【重点】肽键平面具有部分双键性质，决定蛋白质主链二面角 φ 和 ψ 的构象范围'],
      },
    }))
    const payload = { subjectId: subject, phase: 'final', items: bulkItems }
    const payloadBytes = Buffer.byteLength(JSON.stringify(payload), 'utf8')
    if (payloadBytes > 150 * 1024) ok('构造测试载荷 > 150 KB', `${payloadBytes} bytes`)
    else bad('构造测试载荷 > 150 KB', `${payloadBytes} bytes`)

    const bulkRes = await post('ai/weights/apply-diff', payload)
    if (bulkRes.status === 200 && bulkRes.body?.ok === true && (bulkRes.body.written + bulkRes.body.skipped) === 750) {
      ok('750 条大载荷 apply-diff 返回 200', `written=${bulkRes.body.written}, skipped=${bulkRes.body.skipped}`)
    } else {
      bad('750 条大载荷 apply-diff 返回 200', `${bulkRes.status} ${JSON.stringify(bulkRes.body)?.slice(0, 240)}`)
    }

    // 默认 64 KiB 路由拦截验证（以 ai/weights/lock 为例）
    const oversizedDefault = await post('ai/weights/lock', { id: 'x'.repeat(70 * 1024), locked: true })
    if (oversizedDefault.status === 413 && String(oversizedDefault.body?.error).includes('请求体超过')) {
      ok('默认 64 KiB 路由超限返回 413', oversizedDefault.body.error)
    } else {
      bad('默认 64 KiB 路由超限返回 413', `${oversizedDefault.status} ${JSON.stringify(oversizedDefault.body)?.slice(0, 200)}`)
    }

    // 批量 2 MiB 上限拦截验证（防止 OOM）
    const oversizedBulk = await post('ai/weights/apply-diff', {
      subjectId: subject,
      phase: 'final',
      items: [{ unitId: '', topic: 'x'.repeat(2 * 1024 * 1024 + 1024), weight: 1 }],
    })
    if (oversizedBulk.status === 413 && String(oversizedBulk.body?.error).includes('请求体超过')) {
      ok('批量 2 MiB 上限超限返回 413', oversizedBulk.body.error)
    } else {
      bad('批量 2 MiB 上限超限返回 413', `${oversizedBulk.status} ${JSON.stringify(oversizedBulk.body)?.slice(0, 200)}`)
    }
  }

  console.log('\n⑦ POST ai/weights/lock')
  {
    if (firstId === '') { bad('解锁', '没有可用的权重行') }
    else {
      const r = await post('ai/weights/lock', { id: firstId, locked: false })
      if (r.status === 200 && r.body?.ok === true && r.body.locked === 0) ok('200 且解锁成功')
      else bad('200 且解锁成功', `${r.status} ${JSON.stringify(r.body)?.slice(0, 200)}`)
      const miss = await post('ai/weights/lock', { id: 'nope_missing', locked: true })
      if (miss.status === 404) ok('不存在的 id 返回 404')
      else bad('不存在的 id 返回 404', `${miss.status}`)
    }
  }

  console.log('\n⑧ POST ai/weights/extract（夹具无模型）')
  {
    const r = await post('ai/weights/extract', { subjectId: subject, phase: 'final', dryRun: true })
    if (r.status === 400 && r.body?.code === 'AI_UNAVAILABLE') ok('400 + AI_UNAVAILABLE（是值不是崩）')
    else bad('400 + AI_UNAVAILABLE（是值不是崩）', `${r.status} ${JSON.stringify(r.body)?.slice(0, 240)}`)
  }

  console.log('\n⑨ POST_ONLY 路由的 GET 必须 405')
  {
    const r = await get('ai/weights/apply-diff')
    if (r.status === 405) ok('GET apply-diff → 405')
    else bad('GET apply-diff → 405', `${r.status}`)
    const r2 = await get('ai/weights/lock')
    if (r2.status === 405) ok('GET lock → 405')
    else bad('GET lock → 405', `${r2.status}`)
  }
} finally {
  try { child.kill() } catch { /* ignore */ }
}

console.log('')
const failed = results.filter((r) => !r.pass)
if (failed.length === 0) {
  console.log(`✔ verify-routes：${results.length} 项全部通过`)
  process.exit(0)
}
console.log(`✘ verify-routes：${failed.length} / ${results.length} 项失败`)
for (const f of failed) console.log(`   · ${f.name}${f.detail ? ` — ${f.detail}` : ''}`)
process.exit(1)
