#!/usr/bin/env node
/**
 * verify-mistakes.mjs — M3.2 验收：分科错题本与断点缓存
 *
 * 覆盖（对应 dsh_selfstudy_v16.md §M3.2 验收）：
 *   ① `subject_id` 必填：缺科直接抛，不做「默认取第一个学科」的猜测
 *   ② 四档错因：四档都能写，第五档被拒
 *   ③ 分科隔离：A 科的错题不出现在 B 科的列表与统计里
 *   ④ 同章 ≥ 3 题触发提醒，2 题不触发；提醒按全科算，不受当前筛选影响
 *   ⑤ `ai_note` 缓存：有缓存时零模型请求（`cached:true`、`model:''`）；无模型时
 *      返回 `AI_UNAVAILABLE` 且**不写空串**（「没解析过」与「解析失败」必须可分）
 *   ⑥ 题干/正解一改，旧解析作废；只改错因则保留
 *   ⑦ 一键转卡：进 `pending`、背面带正确答案与错因、连点幂等、卡被删后可重建
 *   ⑧ 删错题不连带删卡（卡的 FSRS 历史是学生挣来的）
 *
 * 用法：node scripts/verify-mistakes.mjs [--quiet]
 * 退出码：0 全绿 / 1 有失败项
 */

import { mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const QUIET = process.argv.includes('--quiet')

const results = []
const ok = (name, detail = '') => { results.push({ pass: true, name, detail }); if (!QUIET) console.log(`  ✔ ${name}${detail ? ` — ${detail}` : ''}`) }
const bad = (name, detail = '') => { results.push({ pass: false, name, detail }); console.log(`  ✘ ${name}${detail ? ` — ${detail}` : ''}`) }
const section = (title) => { if (!QUIET) console.log(`\n${title}`) }

const mistakes = await import(pathToFileURL(join(ROOT, 'lib/mistakes.js')).href)
const { openStudyDb } = await import(pathToFileURL(join(ROOT, 'lib/db.js')).href)

const work = mkdtempSync(join(tmpdir(), 'selfstudy-mistakes-'))
const dataDir = join(work, 'data')
mkdirSync(dataDir, { recursive: true })
const { db } = openStudyDb(dataDir)

const T = Math.floor(Date.now() / 1000)
const SUB_A = 'biochem'
const SUB_B = 'organic'
db.prepare('INSERT INTO subjects (id, name, term, study_phase, status) VALUES (?,?,?,?,?)')
  .run(SUB_A, '生物化学', '2026 秋', 'normal', 'active')
db.prepare('INSERT INTO subjects (id, name, term, study_phase, status) VALUES (?,?,?,?,?)')
  .run(SUB_B, '有机化学', '2026 秋', 'normal', 'active')

/* ───────────────── ① subject_id 必填 ───────────────── */
section('① subject_id 必填：错题本按科切分')

let noSubject = false
try { mistakes.createMistake(db, { stem: '没有学科的错题' }) } catch { noSubject = true }
if (noSubject) ok('新建错题缺 subjectId 被拒')
else bad('新建错题缺 subjectId 被拒')

let listNoSubject = false
try { mistakes.listMistakes(db, {}) } catch { listNoSubject = true }
if (listNoSubject) ok('列出错题缺 subjectId 被拒')
else bad('列出错题缺 subjectId 被拒')

let ghostSubject = false
try { mistakes.createMistake(db, { subjectId: 'nope', stem: '学科不存在' }) } catch { ghostSubject = true }
if (ghostSubject) ok('不存在的学科被拒')
else bad('不存在的学科被拒')

let emptyStem = false
try { mistakes.createMistake(db, { subjectId: SUB_A, stem: '   ' }) } catch { emptyStem = true }
if (emptyStem) ok('空题干被拒')
else bad('空题干被拒')

/* ───────────────── ② 四档错因 ───────────────── */
section('② 四档错因')

const made = []
for (const [i, errType] of mistakes.ERR_TYPES.entries()) {
  const r = mistakes.createMistake(db, {
    subjectId: SUB_A,
    stem: `第 ${i + 1} 题：四档错因校验`,
    wrongAnswer: `错答 ${i}`,
    correct: `正解 ${i}`,
    errType,
    chap: '第9章_糖类和糖生物学',
  })
  made.push({ ...r, errType })
}
if (made.length === 4 && made.every((m) => m.ok)) ok('四档错因全部可写', mistakes.ERR_TYPES.join(' / '))
else bad('四档错因全部可写', JSON.stringify(made))

let badType = false
try {
  mistakes.createMistake(db, { subjectId: SUB_A, stem: '第五档', errType: '粗心大意' })
} catch { badType = true }
if (badType) ok('第五档错因被拒')
else bad('第五档错因被拒')

const defaulted = mistakes.createMistake(db, { subjectId: SUB_B, stem: '不填错因', correct: '答' })
if (defaulted.errType === mistakes.ERR_TYPES[0]) ok('错因缺省落到第一档', defaulted.errType)
else bad('错因缺省落到第一档', defaulted.errType)

/* ───────────────── ③ 分科隔离 ───────────────── */
section('③ 分科隔离')

const listA = mistakes.listMistakes(db, { subjectId: SUB_A })
const listB = mistakes.listMistakes(db, { subjectId: SUB_B })
if (listA.total === 4 && listB.total === 1) ok('两科各自计数独立', `A=${listA.total} B=${listB.total}`)
else bad('两科各自计数独立', `A=${listA.total} B=${listB.total}`)

if (listA.mistakes.every((m) => m.subjectId === SUB_A)) ok('A 科列表里没有 B 科的题')
else bad('A 科列表里没有 B 科的题', listA.mistakes.map((m) => m.subjectId).join(','))

const sumErr = Object.values(listA.byErrType).reduce((a, b) => a + b, 0)
if (sumErr === listA.total) ok('错因分布合计等于总数', `${sumErr} = ${listA.total}`)
else bad('错因分布合计等于总数', `${sumErr} != ${listA.total}`)

/* ───────────────── ④ 同章 ≥3 提醒 ───────────────── */
section('④ 同章 ≥ 3 题提醒')

if (listA.alerts.length === 1 && listA.alerts[0].chap === '第9章_糖类和糖生物学') {
  ok('4 题同章触发提醒', `阈值 ${listA.threshold}`)
} else bad('4 题同章触发提醒', JSON.stringify(listA.alerts))

// 换到只有 1 题的 B 科：不该提醒
if (listB.alerts.length === 0) ok('1 题不触发提醒')
else bad('1 题不触发提醒', JSON.stringify(listB.alerts))

// 2 题恰好低于阈值
mistakes.createMistake(db, { subjectId: SUB_B, stem: '第二题', chap: '第2章' })
const listB2 = mistakes.listMistakes(db, { subjectId: SUB_B })
if (listB2.alerts.length === 0) ok('2 题同章仍不触发（阈值 3）', `阈值 ${listB2.threshold}`)
else bad('2 题同章仍不触发（阈值 3）', JSON.stringify(listB2.alerts))

mistakes.createMistake(db, { subjectId: SUB_B, stem: '第三题', chap: '第2章' })
const listB3 = mistakes.listMistakes(db, { subjectId: SUB_B })
if (listB3.alerts.length === 0) ok('第2章 2 题仍不触发（阈值 3）')
else bad('第2章 2 题仍不触发（阈值 3）', JSON.stringify(listB3.alerts))

mistakes.createMistake(db, { subjectId: SUB_B, stem: '第四题', chap: '第2章' })
const listB4 = mistakes.listMistakes(db, { subjectId: SUB_B })
if (listB4.alerts.length === 1 && listB4.alerts[0].chap === '第2章' && listB4.alerts[0].count === 3) {
  ok('第 3 题补上后触发提醒', JSON.stringify(listB4.alerts[0]))
} else bad('第 3 题补上后触发提醒', JSON.stringify(listB4.alerts))

// 筛选不该吃掉提醒：只看一题，提醒仍然报全科
const filtered = mistakes.listMistakes(db, { subjectId: SUB_B, q: '第二题' })
if (filtered.total === 1 && filtered.alerts.length === 1) {
  ok('筛选后提醒仍按全科统计', `筛出 ${filtered.total} 条，提醒 ${filtered.alerts.length} 章`)
} else bad('筛选后提醒仍按全科统计', `筛出 ${filtered.total} 条，提醒 ${filtered.alerts.length} 章`)

/* ───────────────── ⑤ ai_note 缓存 ───────────────── */
section('⑤ ai_note 缓存：命中零请求、离线不写空串')

const target = made[0].id

// 无模型、无缓存：必须报 AI_UNAVAILABLE，且不能往库里写空串以外的任何东西
const offline = await mistakes.explainMistake(db, null, { mistakeId: target })
if (offline.ok === false && offline.code === 'AI_UNAVAILABLE') ok('无模型时返回 AI_UNAVAILABLE', offline.reason)
else bad('无模型时返回 AI_UNAVAILABLE', JSON.stringify(offline))

const afterOffline = db.prepare('SELECT ai_note FROM mistakes WHERE id = ?').get(target)
if (String(afterOffline.ai_note ?? '') === '') ok('解析失败不写占位内容（仍是空串）')
else bad('解析失败不写占位内容（仍是空串）', String(afterOffline.ai_note).slice(0, 40))

// 手写解析（离线通道），再走 explain：必须命中缓存、不碰模型
const written = mistakes.setMistakeNote(db, { mistakeId: target, aiNote: '### 错在哪\n把 PFK-1 记成了己糖激酶。' })
if (written.ok === true) ok('手写解析可写入 ai_note')
else bad('手写解析可写入 ai_note', JSON.stringify(written))

const hit = await mistakes.explainMistake(db, null, { mistakeId: target })
if (hit.ok === true && hit.cached === true && hit.model === '') {
  ok('二次查看命中缓存，零模型请求', `model="${hit.model}"`)
} else bad('二次查看命中缓存，零模型请求', JSON.stringify(hit))

// force 时必须重新请求；无模型就应当报不可用，而不是把缓存当结果返回
const forced = await mistakes.explainMistake(db, null, { mistakeId: target, force: true })
if (forced.ok === false && forced.code === 'AI_UNAVAILABLE') ok('force 会绕过缓存（离线时如实报不可用）')
else bad('force 会绕过缓存（离线时如实报不可用）', JSON.stringify(forced))

const stillCached = db.prepare('SELECT ai_note FROM mistakes WHERE id = ?').get(target)
if (/PFK-1/.test(String(stillCached.ai_note ?? ''))) ok('force 失败不清掉原有缓存')
else bad('force 失败不清掉原有缓存', String(stillCached.ai_note ?? '').slice(0, 40))

/* ───────────────── ⑥ 改题作废解析 ───────────────── */
section('⑥ 改题作废解析，改错因保留')

const cleared = mistakes.updateMistake(db, { mistakeId: target, stem: '第 1 题：改过的题干' })
if (cleared.aiNoteCleared === true) ok('改题干后旧解析作废')
else bad('改题干后旧解析作废', JSON.stringify(cleared))

const noteNow = db.prepare('SELECT ai_note FROM mistakes WHERE id = ?').get(target)
if (String(noteNow.ai_note ?? '') === '') ok('作废后 ai_note 确实清空')
else bad('作废后 ai_note 确实清空', String(noteNow.ai_note).slice(0, 40))

// 重写一份，然后只改错因：解析必须留着
mistakes.setMistakeNote(db, { mistakeId: target, aiNote: '### 错在哪\n改题后重写的解析。' })
const keep = mistakes.updateMistake(db, { mistakeId: target, errType: '审题失误' })
const kept = db.prepare('SELECT ai_note, err_type FROM mistakes WHERE id = ?').get(target)
if (keep.aiNoteCleared === false && /改题后重写/.test(String(kept.ai_note ?? '')) && kept.err_type === '审题失误') {
  ok('只改错因时解析保留', kept.err_type)
} else bad('只改错因时解析保留', `${keep.aiNoteCleared} / ${kept.err_type}`)

let badEdit = false
try { mistakes.updateMistake(db, { mistakeId: target, errType: '心情不好' }) } catch { badEdit = true }
if (badEdit) ok('改错因也校验四档')
else bad('改错因也校验四档')

let emptyEdit = false
try { mistakes.updateMistake(db, { mistakeId: target, stem: '' }) } catch { emptyEdit = true }
if (emptyEdit) ok('题干不能被清空')
else bad('题干不能被清空')

/* ───────────────── ⑦ 一键转卡 ───────────────── */
section('⑦ 一键转卡：进 pending、可幂等、可重建')

const toCard = mistakes.mistakeToCard(db, { mistakeId: target })
if (toCard.ok === true && toCard.reused === false && toCard.audit === 'pending') {
  ok('转卡进 pending', toCard.id)
} else bad('转卡进 pending', JSON.stringify(toCard))

const cardRow = db.prepare('SELECT * FROM cards WHERE id = ?').get(toCard.id)
if (cardRow && cardRow.audit === 'pending' && cardRow.subject_id === SUB_A) {
  ok('卡片落在同一学科且待审', `${cardRow.subject_id} / ${cardRow.audit}`)
} else bad('卡片落在同一学科且待审', JSON.stringify(cardRow && { s: cardRow.subject_id, a: cardRow.audit }))

if (cardRow && /审题失误/.test(cardRow.back) && /正解 0/.test(cardRow.back)) {
  ok('卡片背面带正确答案与错因', cardRow.back.replace(/\n/g, ' ').slice(0, 60))
} else bad('卡片背面带正确答案与错因', String(cardRow?.back ?? '').slice(0, 60))

if (cardRow && cardRow.front === '第 1 题：改过的题干') ok('卡片正面用当前题干', cardRow.front)
else bad('卡片正面用当前题干', String(cardRow?.front ?? ''))

const again = mistakes.mistakeToCard(db, { mistakeId: target })
if (again.reused === true && again.id === toCard.id) ok('连点幂等，复用同一张卡')
else bad('连点幂等，复用同一张卡', JSON.stringify(again))

const cardCount = db.prepare('SELECT COUNT(*) AS n FROM cards WHERE id = ?').get(toCard.id)
if (Number(cardCount.n) === 1) ok('库里只有一张卡，没有重复建')
else bad('库里只有一张卡，没有重复建', String(cardCount.n))

/* ───────────────── ⑧ 删错题不删卡 ───────────────── */
section('⑧ 删错题不连带删卡')

// 先把卡推到「学生复习过」的状态，再删错题，确认卡的记忆状态没被动过
db.prepare('UPDATE cards SET s = 12.5, d = 6.2, reps = 3, state = 2, last = ? WHERE id = ?').run(T - 3600, toCard.id)
const del = mistakes.deleteMistake(db, { mistakeId: target })
if (del.ok === true) ok('错题可删')
else bad('错题可删', JSON.stringify(del))

const survived = db.prepare('SELECT s, reps, state FROM cards WHERE id = ?').get(toCard.id)
if (survived && Number(survived.s) === 12.5 && Number(survived.reps) === 3) {
  ok('卡与其 FSRS 状态都留着', `s=${survived.s} reps=${survived.reps}`)
} else bad('卡与其 FSRS 状态都留着', JSON.stringify(survived))

const goneRow = db.prepare('SELECT id FROM mistakes WHERE id = ?').get(target)
if (!goneRow) ok('错题行确实删掉了')
else bad('错题行确实删掉了')

let delTwice = false
try { mistakes.deleteMistake(db, { mistakeId: target }) } catch { delTwice = true }
if (delTwice) ok('重复删除报错而不是静默成功')
else bad('重复删除报错而不是静默成功')

/* 悬空引用：卡被删掉后再转卡，应当重建而不是返回幽灵 id */
const other = made[1].id
const otherCard = mistakes.mistakeToCard(db, { mistakeId: other })
db.prepare('DELETE FROM cards WHERE id = ?').run(otherCard.id)
const rebuilt = mistakes.mistakeToCard(db, { mistakeId: other })
if (rebuilt.ok === true && rebuilt.reused === false && rebuilt.id !== otherCard.id) {
  ok('卡被删后重新转卡会重建', `${otherCard.id} → ${rebuilt.id}`)
} else bad('卡被删后重新转卡会重建', JSON.stringify(rebuilt))

const linkNow = db.prepare('SELECT card_id FROM mistakes WHERE id = ?').get(other)
if (String(linkNow.card_id) === rebuilt.id) ok('错题指向新卡，没有悬空引用')
else bad('错题指向新卡，没有悬空引用', String(linkNow.card_id))

/* ───────────────── 汇总 ───────────────── */
db.close()
try { rmSync(work, { recursive: true, force: true }) } catch { /* temp dir */ }

const failed = results.filter((r) => !r.pass)
console.log('')
if (failed.length === 0) {
  console.log(`✔ verify-mistakes：${results.length} 项全部通过`)
  process.exit(0)
}
console.log(`✘ verify-mistakes：${failed.length} / ${results.length} 项失败`)
for (const f of failed) console.log(`   · ${f.name}${f.detail ? ` — ${f.detail}` : ''}`)
process.exit(1)
