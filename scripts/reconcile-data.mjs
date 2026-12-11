#!/usr/bin/env node
/**
 * reconcile-data.mjs — T-08 存量数据治理脚本（默认 --dry-run，只读不写库）
 *
 * 对应 docs/KNOWN-ISSUES.md：
 *   - KI-1：定向修复 biochem 两张「蛋白质氨基酸 是什么？」句尾截断答案（主键不变）。
 *   - KI-2：仅对 chap='.' 且 src 明确包含「第X章...」的卡片安全回填 chap；
 *           其余合集/总纲卡（无单章来源）保持原样并报告数量。
 *   - KI-3：为 resources 表增加 file_rel_path 列并从 resource_units / vault_rel_dir 回填。
 *   - KI-6：检查 search_index.db doc 表结构并输出状态报告（不盲目破坏既有契约）。
 *
 * 安全保证：
 *   - 不传 --apply 时严格以 { readOnly: true } 打开数据库，绝不产生任何写入。
 *   - 传 --apply 时先自动备份 study.db 到 backups/study-pre-reconcile-<ts>.db，
 *     随后在单事务内执行，任一异常自动 ROLLBACK。
 *
 * 用法：
 *   node scripts/reconcile-data.mjs --dry-run
 *   node scripts/reconcile-data.mjs --apply
 *   node scripts/reconcile-data.mjs --data-dir <path> --dry-run
 */

import { copyFileSync, existsSync, mkdirSync } from 'node:fs'
import { basename, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

const args = process.argv.slice(2)
const APPLY = args.includes('--apply')
const argIdx = args.indexOf('--data-dir')
const DATA_DIR = argIdx >= 0 && args[argIdx + 1] ? args[argIdx + 1] : 'D:/dsh/selfstudy/data'
const STUDY_DB = join(DATA_DIR, 'study.db')
const SEARCH_DB = join(DATA_DIR, 'search_index.db')

const KI1_TARGET_BACK = '参与蛋白质组成的氨基酸包括 20 种常见的氨基酸和若干种不常见的氨基酸统'
const KI1_FIXED_BACK = '参与蛋白质组成的氨基酸包括 20 种常见的氨基酸和若干种不常见的氨基酸，统称为蛋白质氨基酸。'

function stamp() {
  const d = new Date()
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`
}

function extractChapterFromSrc(src) {
  const s = String(src ?? '')
  // 匹配例如：05_第五章_资本主义的发展及其趋势.html → 第五章_资本主义的发展及其趋势
  const m = s.match(/(第[0-9一二三四五六七八九十]+章[^/\\]*?)(?:\.html?|\.md|\.pdf)?$/i)
  if (m) return m[1].trim()
  // 匹配目录段：第2章_氨基酸、肽和蛋白质/xxx.html → 第2章_氨基酸、肽和蛋白质
  const dir = s.match(/[/\\]?(第[0-9一二三四五六七八九十]+章[^/\\]*)[/\\]/)
  return dir ? dir[1].trim() : null
}

if (!existsSync(STUDY_DB)) {
  console.error(`找不到数据库：${STUDY_DB}`)
  process.exit(1)
}

console.log(`模式：${APPLY ? 'APPLY（将写入数据库）' : 'DRY-RUN（只读预览，不写库）'}`)
console.log(`数据目录：${DATA_DIR}`)

if (APPLY) {
  const backupDir = join(DATA_DIR, 'backups')
  mkdirSync(backupDir, { recursive: true })
  const backupPath = join(backupDir, `study-pre-reconcile-${stamp()}.db`)
  copyFileSync(STUDY_DB, backupPath)
  console.log(`已自动备份：${backupPath}`)
}

const db = new DatabaseSync(STUDY_DB, APPLY ? undefined : { readOnly: true })
try {
  // 1. KI-1 计划
  const ki1Rows = db.prepare(
    "SELECT id, front, back FROM cards WHERE subject_id = 'biochem' AND back = ?",
  ).all(KI1_TARGET_BACK)

  // 2. KI-2 计划
  const dotRows = db.prepare("SELECT id, subject_id, src, chap FROM cards WHERE chap = '.'").all()
  const ki2Updates = []
  let ki2Skipped = 0
  for (const r of dotRows) {
    const derived = extractChapterFromSrc(r.src)
    if (derived) {
      ki2Updates.push({ id: String(r.id), subjectId: String(r.subject_id), src: String(r.src), newChap: derived })
    } else {
      ki2Skipped += 1
    }
  }

  // 3. KI-3 计划
  const resCols = db.prepare('PRAGMA table_info(resources)').all().map((c) => c.name)
  const needsResCol = !resCols.includes('file_rel_path')
  const resources = db.prepare(
    'SELECT id, vault_rel_dir, source_path FROM resources',
  ).all()
  const unitStmt = db.prepare(
    'SELECT file_rel_path FROM resource_units WHERE resource_id = ? ORDER BY id LIMIT 1',
  )
  const ki3Updates = []
  for (const r of resources) {
    const u = unitStmt.get(r.id)
    let rel = u?.file_rel_path ? String(u.file_rel_path) : ''
    if (!rel && r.vault_rel_dir && r.source_path) {
      const base = basename(String(r.source_path).replace(/\\/g, '/'))
      if (base) rel = `${r.vault_rel_dir}/${base}`
    }
    if (rel) ki3Updates.push({ id: String(r.id), fileRelPath: rel })
  }

  console.log('\n── 变更预览 ─────────────────────────────────────────')
  console.log(`KI-1（定向修复截断答案）：${ki1Rows.length} 行`)
  for (const r of ki1Rows) console.log(`  - ${r.id}: ${r.front}`)

  console.log(`KI-2（chap='.' 按单章 src 安全回填）：可回填 ${ki2Updates.length} 行 / 跳过合集总纲 ${ki2Skipped} 行`)
  for (const u of ki2Updates.slice(0, 10)) console.log(`  - ${u.id} → ${u.newChap}`)

  console.log(`KI-3（resources.file_rel_path）：需新增列=${needsResCol} / 可回填 ${ki3Updates.length}/${resources.length} 行`)
  for (const u of ki3Updates.slice(0, 5)) console.log(`  - ${u.id} → ${u.fileRelPath}`)

  if (APPLY) {
    db.exec('BEGIN')
    try {
      const updKi1 = db.prepare('UPDATE cards SET back = ? WHERE id = ?')
      for (const r of ki1Rows) updKi1.run(KI1_FIXED_BACK, r.id)

      const updKi2 = db.prepare('UPDATE cards SET chap = ? WHERE id = ?')
      for (const u of ki2Updates) updKi2.run(u.newChap, u.id)

      if (needsResCol) {
        db.exec('ALTER TABLE resources ADD COLUMN file_rel_path TEXT')
      }
      const updKi3 = db.prepare('UPDATE resources SET file_rel_path = ? WHERE id = ?')
      for (const u of ki3Updates) updKi3.run(u.fileRelPath, u.id)

      db.exec('COMMIT')
      console.log('\n✔ 已在单事务内提交全部变更。')
    } catch (err) {
      db.exec('ROLLBACK')
      throw err
    }
  } else {
    console.log('\n（dry-run 结束，未修改任何数据。确认无误后传 --apply 执行。）')
  }
} finally {
  db.close()
}

// 4. KI-6 检查（只读）
if (existsSync(SEARCH_DB)) {
  const sdb = new DatabaseSync(SEARCH_DB, { readOnly: true })
  try {
    const schema = sdb.prepare("SELECT sql FROM sqlite_master WHERE name='doc'").get()
    const count = Number(sdb.prepare('SELECT COUNT(*) AS n FROM doc').get()?.n ?? 0)
    const hasSubjectCol = String(schema?.sql ?? '').includes('subject_id')
    console.log(`\nKI-6（search_index.db）：doc 行数=${count}，已含 subject_id 列=${hasSubjectCol}`)
    console.log('  提示：若需将 path UNIQUE 改为 UNIQUE(subject_id, path)，应同步更新 lib/search.js 并提升 INDEX_VERSION。')
  } finally {
    sdb.close()
  }
}
