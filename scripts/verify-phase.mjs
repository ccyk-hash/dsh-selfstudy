#!/usr/bin/env node
/**
 * verify-phase.mjs — M3.1 验收：阶段过滤复习、题库双向写、贴图与备份
 *
 * 覆盖（对应 dsh_selfstudy_v16.md §M3.1 验收）：
 *   ① 切 `final` 后非考纲卡退出队列；`weight=3` 的卡排在 `weight=1` 之前；切回 `normal` 全量恢复
 *   ② `weight=0` 的单元永远排除（任何阶段都不复习）
 *   ③ 空考纲（无 `topic_weights`）时退化为全量，不误杀整科
 *   ④ `final` 阶段保持率 0.95 生效：同评分下间隔短于 `normal` 的 0.9
 *   ⑤ 备份：首开生成当日一份、同日重复开库不重复生成、9 份滚动到 7 份
 *   ⑥ 贴图：落盘路径与内容正确、同图去重、SVG 与穿越路径被拒、越界 subjectId 被拒
 *   ⑦ 题库双向写：新建进 `pending`、编辑不碰 FSRS 字段、可退回待审、删除连带清日志
 *   ⑧ 学科归档后默认不出现在列表里，`includeArchived` 才出现
 *
 * 用法：node scripts/verify-phase.mjs [--quiet]
 * 退出码：0 全绿 / 1 有失败项
 */

import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createHash } from 'node:crypto'
import { deflateSync } from 'node:zlib'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const QUIET = process.argv.includes('--quiet')

const results = []
const ok = (name, detail = '') => { results.push({ pass: true, name, detail }); if (!QUIET) console.log(`  ✔ ${name}${detail ? ` — ${detail}` : ''}`) }
const bad = (name, detail = '') => { results.push({ pass: false, name, detail }); console.log(`  ✘ ${name}${detail ? ` — ${detail}` : ''}`) }
const section = (title) => { if (!QUIET) console.log(`\n${title}`) }

const study = await import(pathToFileURL(join(ROOT, 'lib/study.js')).href)
const phase = await import(pathToFileURL(join(ROOT, 'lib/phase.js')).href)
const images = await import(pathToFileURL(join(ROOT, 'lib/images.js')).href)
const backup = await import(pathToFileURL(join(ROOT, 'lib/backup.js')).href)
const { openStudyDb } = await import(pathToFileURL(join(ROOT, 'lib/db.js')).href)

/* ───────────────── 临时库 ───────────────── */
const work = mkdtempSync(join(tmpdir(), 'selfstudy-phase-'))
const dataDir = join(work, 'data')
mkdirSync(dataDir, { recursive: true })
const { db } = openStudyDb(dataDir)

const SUB = 'chem'
const T = Math.floor(Date.now() / 1000)
db.prepare('INSERT INTO subjects (id, name, term, study_phase, status) VALUES (?,?,?,?,?)')
  .run(SUB, '有机化学', '2026 秋', 'normal', 'active')
db.prepare('INSERT INTO subjects (id, name, term, study_phase, status) VALUES (?,?,?,?,?)')
  .run('old', '旧学科', '2025 春', 'normal', 'active')

/* 两个资源、四个单元：u_skip 权重 0、u_low 权重 1、u_high 权重 3、u_none 无权重行 */
db.prepare(`INSERT INTO resources (id, subject_id, doc_role, title, source_format, source_path,
  file_hash, file_size, page_offset, vault_rel_dir, status, version, created, updated)
  VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
  .run('res1', SUB, 'slides', '课件', 'pdf_mineru', 'C:/fixtures/a.pdf', 'h1', 100, 0, 'slides/res1', 'canonical', 1, T, T)

const units = [
  ['u_skip', '绪论（不考）', 1],
  ['u_low', '第一章 烷烃', 2],
  ['u_high', '第二章 烯烃', 3],
  ['u_none', '第三章 炔烃（无权重行）', 4],
]
for (const [id, title, seq] of units) {
  db.prepare(`INSERT INTO resource_units (id, resource_id, seq, unit_type, title, file_rel_path, page_start, page_end, updated)
    VALUES (?,?,?,?,?,?,?,?,?)`).run(id, 'res1', seq, 'slide_deck', title, `slides/res1/${id}.md`, seq, seq, T)
}

/** 每单元一张已通过、已到期的卡；到期时间略早于现在，保证都在队列里。 */
const cards = [
  ['c_skip', 'u_skip', '绪论的问题', '答'],
  ['c_low', 'u_low', '烷烃的问题', '答'],
  ['c_high', 'u_high', '烯烃的问题', '答'],
  ['c_none', 'u_none', '炔烃的问题', '答'],
]
for (const [id, unitId, front, back] of cards) {
  db.prepare(`INSERT INTO cards (id, subj, chap, src, kind, front, back, tag, extra,
    s, d, reps, lapses, state, last, due, last_grade,
    subject_id, resource_id, unit_id, difficulty, tags, audit)
    VALUES (?,?,?,?,?,?,?,'','',5.0,5.0,1,0,2,?,?,3,?,?,?,?,'','ok')`)
    .run(id, '有机化学', unitId, '', 'qa', front, back, T - 86400, T - 3600, SUB, 'res1', unitId, '2')
}

/* ───────────────── ① 阶段过滤与权重优先 ───────────────── */
section('① 阶段过滤：final 只推考纲内，weight=3 优先')

phase.setStudyPhase // 只用于确认导出存在
study.setStudyPhase(db, { subjectId: SUB, phase: 'final' })

// 录入考纲权重：u_low=1、u_high=3、u_skip=0（u_none 故意不录）
const weights = [
  ['u_low', '烷烃', 1],
  ['u_high', '烯烃', 3],
  ['u_skip', '绪论', 0],
]
for (const [unitId, topic, weight] of weights) {
  db.prepare(`INSERT INTO topic_weights (id, subject_id, phase, unit_id, topic_name, weight, source_type, updated)
    VALUES (?,?,?,?,?,?,?,?)`)
    .run(`w_${unitId}`, SUB, 'final', unitId, topic, weight, 'manual', T)
}

const finalQ = study.reviewQueueDetailed(db, SUB, 30)
const finalIds = finalQ.cards.map((c) => c.id)

if (!finalIds.includes('c_skip')) ok('final：weight=0 的单元被排除')
else bad('final：weight=0 的单元被排除', finalIds.join(','))

/**
 * 没有权重行的单元按 `DEFAULT_WEIGHT=2` 计——与 `course.js` 的 `weightOfUnit`
 * 同一口径，否则「自学树里这节课是常规」和「复习队列里这张卡被丢掉」会自相矛盾。
 * 因此它应当**在**队列里，且排在 3 档之后、1 档之前。
 */
if (finalIds.includes('c_none')) ok('final：无权重行的单元按默认 2 档保留（与自学树口径一致）')
else bad('final：无权重行的单元按默认 2 档保留（与自学树口径一致）', finalIds.join(','))

if (finalIds.join(',') === 'c_high,c_none,c_low') {
  ok('final：排序 3 档 > 默认 2 档 > 1 档', finalIds.join(' > '))
} else bad('final：排序 3 档 > 默认 2 档 > 1 档', finalIds.join(' > '))

if (finalQ.policy.weighted === true && finalQ.policy.retention === 0.95) {
  ok('final：policy 报告 weighted=true、retention=0.95')
} else bad('final：policy 报告 weighted=true、retention=0.95', JSON.stringify(finalQ.policy))

const finalDash = study.subjectDashboard(db, SUB)
if (finalDash.due === 3 && finalDash.weighted === true) {
  ok('final：仪表盘到期数按考纲过滤（4 → 3，仅剔除 weight=0）')
} else bad('final：仪表盘到期数按考纲过滤（4 → 3，仅剔除 weight=0）', `due=${finalDash.due} weighted=${finalDash.weighted}`)

/* 切回 normal：全量恢复、权重不再参与 */
study.setStudyPhase(db, { subjectId: SUB, phase: 'normal' })
const normalQ = study.reviewQueueDetailed(db, SUB, 30)
const normalIds = normalQ.cards.map((c) => c.id)
if (normalIds.length === 4 && !normalQ.policy.weighted) {
  ok('normal：全量恢复，4 张卡都回到队列')
} else bad('normal：全量恢复，4 张卡都回到队列', normalIds.join(','))

/* ───────────────── ② 空考纲不误杀 ───────────────── */
section('② 空考纲：midterm 无权重行时退化为全量')

study.setStudyPhase(db, { subjectId: SUB, phase: 'midterm' })
const midQ = study.reviewQueueDetailed(db, SUB, 30)
if (midQ.cards.length === 4 && midQ.policy.weighted === false && midQ.policy.notice !== '') {
  ok('midterm：无权重 → 全量 + 明确提示', `notice=${midQ.policy.notice.slice(0, 24)}…`)
} else bad('midterm：无权重 → 全量 + 明确提示', `n=${midQ.cards.length} weighted=${midQ.policy.weighted} notice=${midQ.policy.notice}`)

/* ───────────────── ③ 0.95 保持率 ───────────────── */
section('③ 保持率：final 0.95 的间隔短于 normal 0.9')

/** 同一张卡、同一评分，只差阶段，比较下次到期。 */
function intervalFor(phaseName) {
  study.setStudyPhase(db, { subjectId: SUB, phase: phaseName })
  db.prepare("UPDATE cards SET s=5.0, d=5.0, state=2, reps=1, last=?, due=?, last_grade=3 WHERE id='c_low'")
    .run(T - 86400, T - 3600)
  study.gradeCard(db, { cardId: 'c_low', grade: 3 })
  const row = db.prepare("SELECT due FROM cards WHERE id='c_low'").get()
  return Number(row.due) - T
}

const gapNormal = intervalFor('normal')
const gapFinal = intervalFor('final')
if (gapFinal > 0 && gapFinal < gapNormal) {
  ok('0.95 生效：final 间隔短于 normal', `normal=${(gapNormal / 86400).toFixed(2)}d final=${(gapFinal / 86400).toFixed(2)}d`)
} else bad('0.95 生效：final 间隔短于 normal', `normal=${gapNormal} final=${gapFinal}`)

if (Math.abs(phase.SPRINT_RETENTION - 0.95) < 1e-9 && phase.RETENTION_PHASES.join(',') === 'final') {
  ok('保持率常量：SPRINT_RETENTION=0.95 只作用于 final')
} else bad('保持率常量：SPRINT_RETENTION=0.95 只作用于 final', `${phase.SPRINT_RETENTION} ${phase.RETENTION_PHASES}`)

/* ───────────────── ④ 备份滚动 ───────────────── */
section('④ 备份：每日一份、同日不重复、滚动保留 7 份')

/**
 * `openStudyDb` 在开库时已经做过一次当日备份，所以这里的第一次调用必然是
 * `created:false`——那正是「同日不重复」的证据。要验证「首开确实会生成」，
 * 得换一个还没备份过的目录单独开一次库。
 */
const freshDir = join(work, 'fresh')
mkdirSync(freshDir, { recursive: true })
const fresh = openStudyDb(freshDir)
const firstInFresh = fresh.backup
fresh.db.close()

if (firstInFresh?.created === true) {
  ok('新目录首开自动生成当日备份', String(firstInFresh.file ?? '').split(/[\\/]/).pop())
} else bad('新目录首开自动生成当日备份', JSON.stringify(firstInFresh))

const first = backup.ensureDailyBackup(db, dataDir)
const second = backup.ensureDailyBackup(db, dataDir)
if (first.created === false && second.created === false) {
  ok('同日重复开库/重复备份不再生成第二份', String(first.file ?? '').split(/[\\/]/).pop())
} else bad('同日重复开库/重复备份不再生成第二份', `first=${first.created} second=${second.created}`)

// 造 9 天历史备份，验证滚动裁剪到 7 份
const bdir = join(dataDir, backup.BACKUP_DIR)
mkdirSync(bdir, { recursive: true })
const realToday = backup.stampOf(new Date())
for (let i = 1; i <= 8; i += 1) {
  const d = new Date(Date.now() - i * 86400000)
  const stamp = backup.stampOf(d)
  if (stamp === realToday) continue
  writeFileSync(join(bdir, `study-${stamp}.db`), 'x', 'utf8')
}
const before = backup.listBackups(dataDir).length
const pruned = backup.pruneBackups(dataDir, backup.BACKUP_KEEP)
const after = backup.listBackups(dataDir).length
if (before > 7 && after === 7 && pruned.length === before - 7) {
  ok('滚动裁剪：9+ 份收敛到 7 份', `before=${before} pruned=${pruned.length} after=${after}`)
} else bad('滚动裁剪：9+ 份收敛到 7 份', `before=${before} pruned=${pruned.length} after=${after}`)

/* ───────────────── ⑤ 贴图 ───────────────── */
section('⑤ 贴图：落盘、去重、拒绝非法输入')

const png = makePng()
const saved1 = images.saveUserImage(dataDir, { subjectId: SUB, data: png.toString('base64'), mime: 'image/png' })
const abs1 = join(dataDir, saved1.relPath)
if (saved1.relPath.startsWith(`user_images/${SUB}/`) && existsSync(abs1) && readFileSync(abs1).equals(png)) {
  ok('贴图落盘：路径与字节都对', saved1.relPath)
} else bad('贴图落盘：路径与字节都对', saved1.relPath)

const sha = createHash('sha1').update(png).digest('hex')
if (saved1.relPath.includes(sha)) ok('贴图命名含内容 sha1（同图必同名）')
else bad('贴图命名含内容 sha1（同图必同名）', saved1.relPath)

const saved2 = images.saveUserImage(dataDir, { subjectId: SUB, data: png.toString('base64'), mime: 'image/png' })
if (saved2.deduped === true && saved2.relPath === saved1.relPath) ok('同图二次上传：去重不重写')
else bad('同图二次上传：去重不重写', JSON.stringify(saved2))

let svgRejected = false
try {
  images.saveUserImage(dataDir, { subjectId: SUB, data: Buffer.from('<svg/>').toString('base64'), mime: 'image/svg+xml' })
} catch { svgRejected = true }
if (svgRejected) ok('SVG 被拒（防脚本注入）')
else bad('SVG 被拒（防脚本注入）')

let traversalRejected = false
try {
  images.saveUserImage(dataDir, { subjectId: '../etc', data: png.toString('base64'), mime: 'image/png' })
} catch { traversalRejected = true }
if (traversalRejected) ok('subjectId 带穿越被拒')
else bad('subjectId 带穿越被拒')

if (images.resolveUserImage(dataDir, 'user_images/../../study.db') === '') ok('读取侧：穿越路径解析为空')
else bad('读取侧：穿越路径解析为空')

if (images.resolveUserImage(dataDir, saved1.relPath) === abs1) ok('读取侧：合法路径解析到真实文件')
else bad('读取侧：合法路径解析到真实文件', images.resolveUserImage(dataDir, saved1.relPath))

/* ───────────────── ⑥ 题库双向写 ───────────────── */
section('⑥ 题库双向写：新建 / 编辑 / 退回待审 / 删除')

const created = study.createCard(db, { subjectId: SUB, front: '网页新建正面', back: '网页新建背面', chap: '第九章', kind: 'qa' })
const rowNew = db.prepare('SELECT * FROM cards WHERE id = ?').get(created.id)
if (rowNew && rowNew.audit === 'pending' && rowNew.subject_id === SUB) {
  ok('新建：进待审池，绑定学科', created.id)
} else bad('新建：进待审池，绑定学科', JSON.stringify(rowNew?.audit))

let emptyRejected = false
try { study.createCard(db, { subjectId: SUB, front: '  ', back: '有背面' }) } catch { emptyRejected = true }
if (emptyRejected) ok('新建：空正面被拒')
else bad('新建：空正面被拒')

// 先给这张卡一个非零 FSRS 状态，再验证编辑不会碰它
db.prepare("UPDATE cards SET s=12.5, d=6.5, state=2, reps=4, due=?, last_grade=4 WHERE id=?")
  .run(T + 99999, created.id)
const dueBefore = Number(db.prepare('SELECT due FROM cards WHERE id=?').get(created.id).due)

study.updateCard(db, { cardId: created.id, front: '改后的正面', back: '改后的背面', resetAudit: true })
const rowEdit = db.prepare('SELECT * FROM cards WHERE id = ?').get(created.id)
if (rowEdit.front === '改后的正面' && rowEdit.audit === 'pending') {
  ok('编辑：内容更新，按选择退回待审')
} else bad('编辑：内容更新，按选择退回待审', `${rowEdit.front} / ${rowEdit.audit}`)

if (Number(rowEdit.due) === dueBefore && Number(rowEdit.s) === 12.5 && Number(rowEdit.reps) === 4) {
  ok('编辑：FSRS 字段（s/due/reps）分毫未动')
} else bad('编辑：FSRS 字段（s/due/reps）分毫未动', `due=${rowEdit.due}/${dueBefore} s=${rowEdit.s} reps=${rowEdit.reps}`)

study.updateCard(db, { cardId: created.id, front: '再改一次', resetAudit: false })
const auditKept = db.prepare('SELECT audit FROM cards WHERE id=?').get(created.id).audit
study.applyAudit(db, { ids: [created.id], action: 'approve' })
study.updateCard(db, { cardId: created.id, back: '只改背面', resetAudit: false })
const auditAfter = db.prepare('SELECT audit FROM cards WHERE id=?').get(created.id).audit
if (auditAfter === 'ok') ok('编辑：不勾选「退回待审」时保留 ok 状态', `before=${auditKept}`)
else bad('编辑：不勾选「退回待审」时保留 ok 状态', auditAfter)

// 删除：连带清掉指向它的 review_log
db.prepare(`INSERT INTO review_log (card_id, grade, elapsed_ms, before_s, after_s, before_d, after_d, ts, undone)
  VALUES (?,?,?,?,?,?,?,?,0)`).run(created.id, 3, 1200, 12.5, 18.0, 6.5, 6.4, T)
const delOut = study.deleteCard(db, { cardId: created.id })
const logLeft = Number(db.prepare('SELECT COUNT(*) AS n FROM review_log WHERE card_id=?').get(created.id).n)
const cardLeft = Number(db.prepare('SELECT COUNT(*) AS n FROM cards WHERE id=?').get(created.id).n)
if (delOut.ok && cardLeft === 0 && logLeft === 0) ok('删除：卡片与它的复习日志一起清掉')
else bad('删除：卡片与它的复习日志一起清掉', `card=${cardLeft} log=${logLeft}`)

/* ───────────────── ⑦ 学科归档 ───────────────── */
section('⑦ 学科归档：默认隐藏，显式才列出')

study.setSubjectStatus(db, { subjectId: 'old', status: 'archived' })
const visible = study.listSubjects(db).map((s) => s.id)
const withArchived = study.listSubjects(db, { includeArchived: true }).map((s) => s.id)
if (!visible.includes('old') && withArchived.includes('old')) {
  ok('归档学科默认不出现，includeArchived 才出现')
} else bad('归档学科默认不出现，includeArchived 才出现', `${visible.join(',')} | ${withArchived.join(',')}`)

let badStatus = false
try { study.setSubjectStatus(db, { subjectId: 'old', status: 'deleted' }) } catch { badStatus = true }
if (badStatus) ok('归档：非法状态被拒')
else bad('归档：非法状态被拒')

/* ───────────────── 汇总 ───────────────── */
db.close()
try { rmSync(work, { recursive: true, force: true }) } catch { /* temp dir */ }

const failed = results.filter((r) => !r.pass)
console.log('')
if (failed.length === 0) {
  console.log(`✔ verify-phase：${results.length} 项全部通过`)
  process.exit(0)
}
console.log(`✘ verify-phase：${failed.length} / ${results.length} 项失败`)
for (const f of failed) console.log(`   · ${f.name}${f.detail ? ` — ${f.detail}` : ''}`)
process.exit(1)

/* ───────────────── 工具 ───────────────── */

/** 造一张 4×4 纯色 PNG，不引第三方依赖。 */
function makePng() {
  const crcTable = []
  for (let n = 0; n < 256; n += 1) {
    let c = n
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    crcTable[n] = c >>> 0
  }
  const crc32 = (buf) => {
    let crc = 0xffffffff
    for (const b of buf) crc = crcTable[(crc ^ b) & 0xff] ^ (crc >>> 8)
    return (crc ^ 0xffffffff) >>> 0
  }
  const chunk = (type, data) => {
    const len = Buffer.alloc(4)
    len.writeUInt32BE(data.length)
    const td = Buffer.concat([Buffer.from(type), data])
    const crc = Buffer.alloc(4)
    crc.writeUInt32BE(crc32(td))
    return Buffer.concat([len, td, crc])
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(4, 0)
  ihdr.writeUInt32BE(4, 4)
  ihdr[8] = 8
  ihdr[9] = 2
  const line = Buffer.concat([Buffer.from([0]), Buffer.from([0x11, 0x88, 0x66, 0x11, 0x88, 0x66, 0x11, 0x88, 0x66, 0x11, 0x88, 0x66])])
  const raw = Buffer.concat([line, line, line, line])
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ])
}
