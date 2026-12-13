#!/usr/bin/env node
/**
 * verify-card-guard.mjs — Phase 4 Task 4.3 验收：入库四道门禁
 *
 * 覆盖（对应 dsh_selfstudy_cards_cleaning_runbook.md 的 4.3 四条）：
 *   ① 资源状态过滤：`resources.status='archived'` 的单元写卡被整批拦下
 *   ② 去重唯一键：`(subject_id, TRIM(front), TRIM(back))`，跨单元、跨资源同样算重复
 *   ③ 噪声正面黑名单 + 最小长度：`存疑…`/`导读`/`结论概述` 与过短正面落 `audit='rejected'`
 *   ④ kind 口径：正面带 `？` 却写 `term`/`note` 时抬成 `qa`；手动通道同规则
 * 另外验证手动通道（`addManualCard`）与批量通道共用同一套判定。
 *
 * 用法：node scripts/verify-card-guard.mjs [--quiet]
 * 退出码：0 全绿 / 1 有失败项
 */

import { mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const QUIET = process.argv.includes('--quiet')

const results = []
const ok = (name, detail = '') => {
  results.push({ pass: true, name, detail })
  if (!QUIET) console.log(`  ✔ ${name}${detail ? ` — ${detail}` : ''}`)
}
const bad = (name, detail = '') => {
  results.push({ pass: false, name, detail })
  console.log(`  ✘ ${name}${detail ? ` — ${detail}` : ''}`)
}
const section = (title) => { if (!QUIET) console.log(`\n${title}`) }

const guard = await import(pathToFileURL(join(ROOT, 'lib/card-guard.js')).href)
const course = await import(pathToFileURL(join(ROOT, 'lib/course.js')).href)
const { openStudyDb } = await import(pathToFileURL(join(ROOT, 'lib/db.js')).href)

const work = mkdtempSync(join(tmpdir(), 'selfstudy-guard-'))
mkdirSync(join(work, 'vault'), { recursive: true })
const { db } = openStudyDb(join(work, 'data'))
const T = Date.now() / 1000
const SUB = 'chem'

db.prepare('INSERT INTO subjects (id, name, term, study_phase, status) VALUES (?,?,?,?,?)')
  .run(SUB, '有机化学', '2026 秋', 'normal', 'active')

function seedResource(id, status) {
  db.prepare(`INSERT INTO resources (id, subject_id, doc_role, title, source_format, source_path,
      file_hash, file_size, page_offset, vault_rel_dir, status, version, created, updated)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run(id, SUB, 'textbook', `资料 ${id}`, 'html', `C:/fixtures/${id}.html`,
      `hash-${id}`, 1, 0, `textbook/${id}`, status, 1, T, T)
}
function seedUnit(id, resourceId) {
  db.prepare(`INSERT INTO resource_units (id, resource_id, seq, unit_type, title, file_rel_path,
      page_start, page_end, updated) VALUES (?,?,?,?,?,?,?,?,?)`)
    .run(id, resourceId, 1, 'chapter', `单元 ${id}`, `textbook/${resourceId}/u.md`, 1, 1, T)
}
seedResource('res_a', 'canonical')
seedResource('res_b', 'canonical')
seedResource('res_old', 'archived')
seedUnit('u_a', 'res_a')
seedUnit('u_b', 'res_b')
seedUnit('u_old', 'res_old')

const lesson = (unitId, resourceId) => ({
  id: `course/${unitId}`, subjectId: SUB, title: `单元 ${unitId}`, unitId,
  unit: { resourceId, fileRelPath: `textbook/${resourceId}/u.md` },
})
const GOOD = { front: '烷烃自由基取代的选择性次序如何判断？', back: '3° > 2° > 1°，与自由基稳定性一致。', kind: 'qa', difficulty: '2' }

/* ── ③④ 纯函数判定 ─────────────────────────────── */
section('③④ 纯函数判定（checkCard / coerceKind / noiseReason）')
{
  const noise = ['存疑', '存疑3', '待核对', '已核准', '建议', '导读', '结论概述', '四个数', '【拓展】', '---']
  const missed = noise.filter((front) => guard.checkCard({ front, back: '有内容的背面答案。', kind: 'qa' }).ok)
  missed.length === 0
    ? ok('噪声正面全部被拦', `${noise.length} 个样本`)
    : bad('噪声正面全部被拦', `漏放 ${missed.join(' / ')}`)

  const short = guard.checkCard({ front: '驻波', back: '两列同频反向行波叠加形成的驻立波形。', kind: 'term' })
  short.ok === false && short.reason === 'FRONT_TOO_SHORT'
    ? ok('过短正面被拦', short.reason)
    : bad('过短正面被拦', JSON.stringify(short))

  const longEnoughButPointer = guard.checkCard({ front: '这一节的结论概述', back: '见 back', kind: 'note' })
  longEnoughButPointer.ok === false
    ? ok('背面过短被拦', longEnoughButPointer.reason)
    : bad('背面过短被拦', JSON.stringify(longEnoughButPointer))

  const good = guard.checkCard(GOOD)
  good.ok === true ? ok('正常卡放行', good.kind) : bad('正常卡放行', JSON.stringify(good))

  const coerced = guard.coerceKind('什么是马氏规则？', 'note')
  coerced === 'qa' ? ok('带问号的 note 抬成 qa', coerced) : bad('带问号的 note 抬成 qa', coerced)
  const keep = guard.coerceKind('马氏规则', 'term')
  keep === 'term' ? ok('无问号的 term 保持原样', keep) : bad('无问号的 term 保持原样', keep)

  const ident = guard.cardIdentity(SUB, '  什么是 马氏规则？ ', '加成取向规则。')
  const ident2 = guard.cardIdentity(SUB, '什么是 马氏规则？', '加成取向规则。')
  ident === ident2 ? ok('去重键做空白归一化', '') : bad('去重键做空白归一化', `${ident} ≠ ${ident2}`)
}

/* ── ① 归档资源 ─────────────────────────────────── */
section('① 资源状态过滤（writeLessonCards）')
{
  const out = course.writeLessonCards(db, lesson('u_old', 'res_old'), [GOOD])
  out.reason === 'RESOURCE_ARCHIVED' && out.written === 0
    ? ok('归档单元整批不写卡', JSON.stringify({ reason: out.reason, blocked: out.blocked }))
    : bad('归档单元整批不写卡', JSON.stringify(out))
  const rows = db.prepare("SELECT COUNT(*) n FROM cards WHERE unit_id='u_old'").get().n
  rows === 0 ? ok('归档单元库内 0 张卡', '') : bad('归档单元库内 0 张卡', String(rows))
}

/* ── ② 去重唯一键 ───────────────────────────────── */
section('② 去重唯一键（跨单元 / 跨资源）')
{
  const first = course.writeLessonCards(db, lesson('u_a', 'res_a'), [GOOD])
  first.written === 1 ? ok('首张正常写入', '') : bad('首张正常写入', JSON.stringify(first))

  const again = course.writeLessonCards(db, lesson('u_a', 'res_a'), [GOOD])
  again.written === 0 && again.duplicates === 1
    ? ok('同单元重复被跳过', '')
    : bad('同单元重复被跳过', JSON.stringify(again))

  const crossUnit = course.writeLessonCards(db, lesson('u_b', 'res_b'), [GOOD])
  crossUnit.written === 0 && crossUnit.duplicates === 1
    ? ok('跨单元完全重复被跳过', '')
    : bad('跨单元完全重复被跳过', JSON.stringify(crossUnit))

  const rewritten = { ...GOOD, back: '3° > 2° > 1°；溴的选择性比氯更强，因为溴自由基更稳定。' }
  const variant = course.writeLessonCards(db, lesson('u_b', 'res_b'), [rewritten])
  variant.written === 1 ? ok('同正面不同背面算新卡', '') : bad('同正面不同背面算新卡', JSON.stringify(variant))
}

/* ── ③④ 批量通道落 rejected ───────────────────── */
section('③④ 批量通道：噪声卡只落 audit=rejected')
{
  const batch = course.writeLessonCards(db, lesson('u_a', 'res_a'), [
    { front: '存疑5', back: '本页数字与正文不一致，待核对。', kind: 'note', difficulty: '2' },
    { front: '什么是加成反应的区域选择性？', back: '亲电加成时分步成键带来的取向差异，马氏规则是经验总结。', kind: 'note', difficulty: '2' },
  ])
  batch.written === 1 && batch.rejected === 1
    ? ok('噪声卡落 rejected、正常卡落 pending', JSON.stringify({ written: batch.written, rejected: batch.rejected, reasons: batch.rejections.map((r) => r.reason) }))
    : bad('噪声卡落 rejected、正常卡落 pending', JSON.stringify(batch))

  const noiseRow = db.prepare("SELECT audit FROM cards WHERE front='存疑5'").get()
  noiseRow?.audit === 'rejected' ? ok('库内噪声卡 audit=rejected', '') : bad('库内噪声卡 audit=rejected', JSON.stringify(noiseRow))

  const kindRow = db.prepare("SELECT kind FROM cards WHERE front LIKE '什么是加成反应%'").get()
  kindRow?.kind === 'qa' ? ok('带问号的 note 入库后是 qa', '') : bad('带问号的 note 入库后是 qa', JSON.stringify(kindRow))

  const pendingNoise = db.prepare(
    "SELECT COUNT(*) n FROM cards WHERE audit='pending' AND (front LIKE '存疑%' OR front IN ('导读','结论概述','建议','待核对','已核准'))",
  ).get().n
  pendingNoise === 0 ? ok('待审队列里没有版式噪声', '') : bad('待审队列里没有版式噪声', String(pendingNoise))
}

/* ── 手动通道 ───────────────────────────────────── */
section('手动通道（addManualCard）共用同一套判定')
{
  const dupErr = (() => {
    try { course.addManualCard(db, { subjectId: SUB, unitId: 'u_a', front: GOOD.front, back: GOOD.back }); return null }
    catch (error) { return String(error.message) }
  })()
  dupErr && dupErr.includes('已存在') ? ok('手动卡完全重复被拒', dupErr) : bad('手动卡完全重复被拒', String(dupErr))

  const noiseErr = (() => {
    try { course.addManualCard(db, { subjectId: SUB, unitId: 'u_a', front: '结论概述', back: '这一章的结论概述如下。' }); return null }
    catch (error) { return String(error.message) }
  })()
  noiseErr && noiseErr.includes('版式词') ? ok('手动卡噪声正面被拒', noiseErr) : bad('手动卡噪声正面被拒', String(noiseErr))

  const archivedErr = (() => {
    try { course.addManualCard(db, { subjectId: SUB, unitId: 'u_old', front: '旧资料的结论是什么？', back: '旧版讲义里的结论。' }); return null }
    catch (error) { return String(error.message) }
  })()
  archivedErr && archivedErr.includes('归档') ? ok('手动卡归档单元被拒', archivedErr) : bad('手动卡归档单元被拒', String(archivedErr))

  const shortOk = (() => {
    try { return course.addManualCard(db, { subjectId: SUB, unitId: 'u_a', front: '驻波', back: '两列同频反向行波叠加形成的驻立波形。', kind: 'term' }) }
    catch (error) { return { ok: false, reason: String(error.message) } }
  })()
  shortOk.ok === true ? ok('手动短正面（术语）允许', shortOk.id) : bad('手动短正面（术语）允许', JSON.stringify(shortOk))
}

const failed = results.filter((r) => !r.pass)
// Windows 上句柄没关就删目录会 EPERM；先关库，删不掉也不影响验收结论。
try { db.close() } catch { /* 已关 */ }
try { rmSync(work, { recursive: true, force: true }) } catch { /* 临时目录留给系统清理 */ }
console.log(`\n${results.length - failed.length}/${results.length} 通过`)
if (failed.length) {
  console.log('失败项：')
  for (const row of failed) console.log(`  - ${row.name}${row.detail ? ` → ${row.detail}` : ''}`)
}
process.exit(failed.length === 0 ? 0 : 1)
