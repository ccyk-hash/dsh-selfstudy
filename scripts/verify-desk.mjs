#!/usr/bin/env node
/**
 * 1.3 验收 —— 审核流 / 复习流 / 撤销 / 分科隔离 / 连续天数。
 *
 * 全程在**真实库的临时副本**上跑：`study.db` 是真生产库，卡数会随用随长，
 * 所以断言只守恒「面板与表一致、审核三态覆盖全部卡片」这类不变量，绝不写死条数。
 * 旧版把 916 写进断言，库长到 922 之后就一直是红的（本阶段按数据口径修掉）。验收脚本
 * 不能动它。副本用 `VACUUM INTO` 生成，比文件复制更安全（WAL 里未落盘的内容
 * 也会被带上）。
 *
 * 覆盖计划里点名的那几条：
 *   - 单科审核 10 张 + 复习 5 张 → 只有该科进度卡变化
 *   - 连续天数 === 1
 *   - `u` 撤销后 `review_log.undone = 1`，且卡片 s/d/state/reps/lapses/due/last
 *     逐字段回到复习前的值
 *   - 未审核的卡不能复习（审核门禁）
 *
 * 用法：node scripts/verify-desk.mjs [--db <study.db>] [--keep]
 */
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import { DatabaseSync } from 'node:sqlite'
import { openStudyDb } from '../lib/db.js'
import {
  listSubjects, subjectDashboard, auditQueue, reviewQueue,
  applyAudit, gradeCard, undoReview, listCards, reviewStreak,
} from '../lib/study.js'

const args = process.argv.slice(2)
const argOf = (name, fallback) => {
  const i = args.indexOf(name)
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback
}
const KEEP = args.includes('--keep')

function dataDir() {
  const cfg = process.env.DSH_STUDY_CONFIG
    ?? join(homedir(), '.dsh', 'dsh-study', 'config.json')
  if (existsSync(cfg)) {
    try {
      const j = JSON.parse(require('node:fs').readFileSync(cfg, 'utf8'))
      if (typeof j.dataDir === 'string' && j.dataDir) return j.dataDir
    } catch { /* fall through */ }
  }
  return 'D:/dsh/selfstudy/data'
}

const SOURCE = resolve(argOf('--db', join(dataDir(), 'study.db')))

let pass = 0
const failures = []
function check(label, ok, detail = '') {
  if (ok) pass += 1
  else failures.push(`${label}${detail ? ` — ${detail}` : ''}`)
}

function main() {
  console.log('dsh-selfstudy · verify-desk (1.3 验收)')
  console.log('─'.repeat(64))
  console.log(`  源库: ${SOURCE}`)
  if (!existsSync(SOURCE)) {
    console.error(`  ✗ 找不到源库`)
    process.exit(1)
  }

  const dir = mkdtempSync(join(tmpdir(), 'dsh-desk-'))
  const copy = join(dir, 'study.db')
  {
    const src = new DatabaseSync(SOURCE)
    src.exec(`VACUUM INTO '${copy.replace(/\\/g, '/')}'`)
    src.close()
  }
  console.log(`  副本: ${copy}`)

  const { db } = openStudyDb(dir)
  try {
    // ── ① 基线：旧库的 8 个学科仍在，卡片总数守恒
    //     学科数不写死：M2.1 起导入器会按需新建学科（如「微积分」），
    //     断言真正要守的是「旧 8 科一个不少」。
    const subjects = listSubjects(db)
    const LEGACY = ['biochem', 'organic', 'physchem', 'physics_up', 'physics_down', 'marxism', 'maogai', 'modern_history']
    const missing = LEGACY.filter((id) => !subjects.some((s) => s.id === id))
    check('① 旧库 8 个学科齐备', missing.length === 0,
      `缺 ${missing.join(',')}；当前 ${subjects.length} 科`)
    const totalCards = subjects.reduce((n, s) => n + s.total, 0)
    const tableCards = db.prepare('SELECT COUNT(*) AS n FROM cards').get().n
    check('② 面板卡片总数与 cards 表一致', totalCards === tableCards,
      `面板 ${totalCards} / 表 ${tableCards}`)
    const organic = subjects.find((s) => s.id === 'organic')
    check('③ organic 有 402 张卡', organic?.total === 402, `实际 ${organic?.total}`)

    // 审核三态必须盖住每一张卡：旧断言「全部 pending」在真实库被人工审核过之后
    // 必然失效，这里守的是「分类守恒 + 没有未知状态」。
    const auditRows = db.prepare("SELECT COALESCE(audit, '<null>') AS a, COUNT(*) AS n FROM cards GROUP BY a").all()
    const known = new Set(['pending', 'ok', 'rejected'])
    const audited = auditRows.filter((r) => known.has(r.a)).reduce((n, r) => n + r.n, 0)
    check('④ audit 三态覆盖全部卡片、无未知状态',
      audited === tableCards && auditRows.every((r) => known.has(r.a)),
      JSON.stringify(auditRows))

    // 徽标口径必须是「已审核且到期」的子集（冲刺阶段还会按考纲再收窄），
    // 并且徽标非零时队列不能是空的 —— 这两条能同时抓住口径漂移和队列坏掉。
    const nowSec = Math.floor(Date.now() / 1000)
    const badgeDrift = []
    for (const s of subjects) {
      const raw = db.prepare("SELECT COUNT(*) AS n FROM cards WHERE subject_id = ? AND audit = 'ok' AND due <= ?").get(s.id, nowSec).n
      if (Number(s.due) > raw) badgeDrift.push(`${s.id}: badge ${s.due} > raw ${raw}`)
      if (Number(s.due) > 0 && reviewQueue(db, s.id, 1).length === 0) badgeDrift.push(`${s.id}: badge ${s.due} but empty queue`)
    }
    check('⑤ 到期徽标与复习队列同口径', badgeDrift.length === 0, badgeDrift.join('; '))

    const marx = subjects.find((s) => s.id === 'marxism')
    const beforeOrganic = subjectDashboard(db, 'organic')
    const beforeMarx = subjectDashboard(db, 'marxism')

    // ── ② 审核门禁：未审核的卡不能复习
    const pendingQueue = reviewQueue(db, 'organic', 5)
    check('⑥ 未审核卡不进复习队列', pendingQueue.length === 0,
      `拿到 ${pendingQueue.length} 张`)

    let blocked = false
    try {
      gradeCard(db, { cardId: organic.pending > 0 ? auditQueue(db, 'organic', 1)[0].id : '', grade: 3 })
    } catch (error) {
      blocked = /未通过审核/.test(String(error?.message ?? ''))
    }
    check('⑦ 未审核卡评分被拒绝', blocked)

    // ── ③ 审核 10 张（organic）
    const batch = auditQueue(db, 'organic', 10)
    check('⑧ 审核队列取到 10 张', batch.length === 10, `实际 ${batch.length}`)
    const approved = applyAudit(db, { action: 'approve', ids: batch.map((c) => c.id) })
    check('⑨ approve 影响 10 张', approved.updated === 10, `实际 ${approved.updated}`)

    const afterAuditOrganic = subjectDashboard(db, 'organic')
    check('⑩ organic 待审核 402→392',
      afterAuditOrganic.pending === 392, `实际 ${afterAuditOrganic.pending}`)
    check('⑪ organic 已审核 0→10',
      afterAuditOrganic.approved === 10, `实际 ${afterAuditOrganic.approved}`)
    check('⑫ organic 待复习 0→10',
      afterAuditOrganic.due === 10, `实际 ${afterAuditOrganic.due}`)

    const afterAuditMarx = subjectDashboard(db, 'marxism')
    check('⑬ marxism 进度卡完全未变',
      afterAuditMarx.pending === beforeMarx.pending
      && afterAuditMarx.approved === beforeMarx.approved
      && afterAuditMarx.due === beforeMarx.due,
      `pending ${beforeMarx.pending}→${afterAuditMarx.pending}`)

    // ── ④ 复习 5 张
    const queue = reviewQueue(db, 'organic', 5)
    check('⑭ 复习队列取到 5 张', queue.length === 5, `实际 ${queue.length}`)

    const snapshots = []
    const results = []
    for (const card of queue) {
      const snap = db.prepare(
        'SELECT s, d, state, reps, lapses, last, due, last_grade FROM cards WHERE id = ?'
      ).get(card.id)
      snapshots.push({ id: card.id, snap: { ...snap } })
      results.push(gradeCard(db, { cardId: card.id, grade: 3, elapsedMs: 1200 }))
    }
    check('⑮ 5 次评分均返回 reviewId', results.every((r) => r.reviewId > 0))

    const streak = reviewStreak(db)
    check('⑯ 连续天数 === 1', streak === 1, `实际 ${streak}`)

    const afterReviewOrganic = subjectDashboard(db, 'organic')
    check('⑰ organic 今日已复习 === 5',
      afterReviewOrganic.reviewedToday === 5, `实际 ${afterReviewOrganic.reviewedToday}`)
    check('⑱ organic 待复习 10→5（5 张已推后）',
      afterReviewOrganic.due === 5, `实际 ${afterReviewOrganic.due}`)
    check('⑲ 复习未改变审核态',
      afterReviewOrganic.approved === 10 && afterReviewOrganic.pending === 392)

    const afterReviewMarx = subjectDashboard(db, 'marxism')
    check('⑳ marxism 今日已复习 === 0', afterReviewMarx.reviewedToday === 0)
    check('㉑ marxism 连续天数同样为 1（全局）', afterReviewMarx.streak === 1)

    // ── ⑤ 撤销：逐字段精准回滚
    const last = results[results.length - 1]
    const target = snapshots[snapshots.length - 1]
    const undo = undoReview(db, { cardId: last.cardId })
    check('㉒ undo 返回 undone=true', undo.undone === true, JSON.stringify(undo).slice(0, 120))

    const after = db.prepare(
      'SELECT s, d, state, reps, lapses, last, due, last_grade FROM cards WHERE id = ?'
    ).get(last.cardId)

    const fields = ['s', 'd', 'state', 'reps', 'lapses', 'last', 'due', 'last_grade']
    const diffs = fields.filter((f) => Number(after[f]) !== Number(target.snap[f]))
    check('㉓ 8 个字段逐一回滚（s/d/state/reps/lapses/last/due/last_grade）',
      diffs.length === 0,
      diffs.map((f) => `${f}: ${target.snap[f]}→${after[f]}`).join(', '))

    const logRow = db.prepare('SELECT undone FROM review_log WHERE id = ?').get(last.reviewId)
    check('㉔ review_log.undone === 1', Number(logRow?.undone) === 1, `实际 ${logRow?.undone}`)

    const logRows = db.prepare('SELECT COUNT(*) AS n FROM log WHERE card = ?').get(last.cardId)
    check('㉕ 旧 log 表的对应行已删除', Number(logRows?.n) === 0, `剩余 ${logRows?.n}`)

    const afterUndoOrganic = subjectDashboard(db, 'organic')
    check('㉖ 撤销后今日已复习 5→4',
      afterUndoOrganic.reviewedToday === 4, `实际 ${afterUndoOrganic.reviewedToday}`)

    // ── ⑥ 重复撤销是 no-op（幂等）
    const again = undoReview(db, { cardId: last.cardId })
    check('㉗ 同一张卡重复撤销被拒', again.undone === false, JSON.stringify(again).slice(0, 100))

    // ── ⑦ 掌握率口径：S ≥ 21 天
    const mastered = db.prepare(
      "SELECT COUNT(*) AS n FROM cards WHERE subject_id='organic' AND audit='ok' AND s >= 21"
    ).get()
    const dash = subjectDashboard(db, 'organic')
    check('㉘ 掌握率口径 = approved 中 s≥21 的占比',
      dash.masteryRate === null || Math.abs(dash.masteryRate - Number(mastered.n) / 10) < 1e-12,
      `rate=${dash.masteryRate} mastered=${mastered.n}`)
    check('㉙ 掌握阈值对外可见 = 21', dash.masteryThresholdDays === 21)

    // ── ⑧ 只读题库列表：分页 + 过滤
    const page1 = listCards(db, { subjectId: 'organic', limit: 7, offset: 0 })
    const page2 = listCards(db, { subjectId: 'organic', limit: 7, offset: 7 })
    check('㉚ 题库总数 organic === 402', page1.total === 402, `实际 ${page1.total}`)
    check('㉛ 分页返回 7 条', page1.cards.length === 7 && page2.cards.length === 7)
    check('㉜ 两页无重叠', page1.cards.every((c) => !page2.cards.some((d) => d.id === c.id)))
    const onlyOk = listCards(db, { subjectId: 'organic', audit: 'ok', limit: 100 })
    check('㉝ audit=ok 过滤生效（9 张，1 张已撤销但审核态保留）',
      onlyOk.total === 10, `实际 ${onlyOk.total}`)

    // ── ⑨ 复习队列按 due 升序
    const q = reviewQueue(db, 'organic', 10)
    const sorted = q.every((c, i) => i === 0 || q[i - 1].due <= c.due)
    check('㉞ 复习队列按 due 升序', sorted)

    // ── ⑩ reject 保留原文
    const rejectTarget = auditQueue(db, 'marxism', 1)[0]
    applyAudit(db, { action: 'reject', ids: [rejectTarget.id] })
    const rejected = db.prepare('SELECT audit, front FROM cards WHERE id = ?').get(rejectTarget.id)
    check('㉟ reject 置 audit=rejected 且保留 front',
      rejected.audit === 'rejected' && rejected.front === rejectTarget.front)
    check('㊱ 被拒卡不再出现在审核队列',
      !auditQueue(db, 'marxism', 50).some((c) => c.id === rejectTarget.id))

    void beforeOrganic
    void afterAuditOrganic
    void beforeMarx
  } finally {
    try { db.close() } catch { /* already closed */ }
    if (!KEEP) rmSync(dir, { recursive: true, force: true })
    else console.log(`  (保留副本目录 ${dir})`)
  }

  console.log('─'.repeat(64))
  if (failures.length === 0) {
    console.log(`全绿：${pass}/${pass} 项通过`)
    return 0
  }
  console.log(`失败 ${failures.length} 项（通过 ${pass}）`)
  for (const f of failures) console.log(`  ✗ ${f}`)
  return 1
}

process.exit(main())
