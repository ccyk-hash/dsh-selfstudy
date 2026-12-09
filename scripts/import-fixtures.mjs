#!/usr/bin/env node
/**
 * M2.1 真实导入：建 `math` 学科，把两份夹具分别以 textbook / slides 落进 D 盘金库。
 *
 * 这是**验收脚本**，会真的写 `data/study.db` 与 `data/vault/`。它刻意不复制库：
 * 计划要求「均落盘 D 盘 vault/」，要验的就是真实落盘路径与真实裁图可访问性。
 * 重复执行时靠 `file_hash` 幂等键被拦下，正好顺带验证防重导入。
 *
 * 用法：node scripts/import-fixtures.mjs [--only textbook|slides] [--force]
 */
import { existsSync, readFileSync, rmSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

import { openStudyDb } from '../lib/db.js'
import { commitImport, ensureSubject, listResources, planImport } from '../lib/importer.js'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const args = process.argv.slice(2)
const argOf = (name, fallback) => {
  const i = args.indexOf(name)
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback
}
const ONLY = argOf('--only', '')
const FORCE = args.includes('--force')

/**
 * `--force`：把同名旧版从库里摘掉并删掉它的目录，让本轮导入从 v1 重新开始。
 *
 * 只用于**夹具**重导（例如修了裁图命名要重生成）。真实资料永远走
 * `canonical`/`supplement` 的版本治理，不提供这条捷径。
 */
function dropExisting(db, vaultRoot, subjectId, docRole, title) {
  const rows = db.prepare(`
    SELECT id, vault_rel_dir FROM resources
     WHERE subject_id = ? AND doc_role = ? AND title = ?
  `).all(subjectId, docRole, title)
  for (const row of rows) {
    db.prepare('DELETE FROM resource_units WHERE resource_id = ?').run(row.id)
    db.prepare('DELETE FROM resources WHERE id = ?').run(row.id)
    rmSync(join(vaultRoot, subjectId, String(row.vault_rel_dir).split('/').join(sep)), {
      recursive: true, force: true,
    })
    console.log(`  − 已移除旧版 ${row.id}（${row.vault_rel_dir}）`)
  }
  return rows.length
}

function readConfig() {
  const cfg = process.env.DSH_STUDY_CONFIG
    ?? join(homedir(), '.dsh', 'dsh-study', 'config.json')
  if (!existsSync(cfg)) return { dataDir: 'D:/dsh/selfstudy/data', mineruPath: '' }
  const json = JSON.parse(readFileSync(cfg, 'utf8'))
  return {
    dataDir: resolve(json.dataDir ?? 'D:/dsh/selfstudy/data'),
    mineruPath: String(json.mineruPath ?? ''),
  }
}

const FIXTURES = [
  {
    key: 'textbook',
    docRole: 'textbook',
    file: 'fixtures/textbook-scan-40p.pdf',
    title: '微积分专题_扫描版40页',
    pageOffset: 0,
  },
  {
    key: 'slides',
    docRole: 'slides',
    file: 'fixtures/slides-linear-algebra.pdf',
    title: '线性代数期末冲刺_第1-5讲',
    pageOffset: 0,
  },
]

async function main() {
  const cfg = readConfig()
  console.log('dsh-selfstudy · import-fixtures (M2.1 真实导入)')
  console.log('─'.repeat(64))
  console.log(`  dataDir : ${cfg.dataDir}`)
  console.log(`  mineru  : ${cfg.mineruPath || '(未配置)'}`)

  const { db } = openStudyDb(cfg.dataDir)
  const vaultRoot = join(cfg.dataDir, 'vault')

  try {
    const subject = ensureSubject(db, 'math', '微积分', '2026 秋')
    console.log(`  学科    : ${subject.id} ${subject.name}${subject.created ? '（新建）' : '（已存在）'}`)

    for (const fx of FIXTURES) {
      if (ONLY && ONLY !== fx.key) continue
      const sourcePath = join(ROOT, fx.file)
      if (!existsSync(sourcePath)) {
        console.log(`  ✗ 夹具缺失：${sourcePath}`)
        continue
      }

      console.log(`\n▶ ${fx.docRole} · ${fx.title}`)
      if (FORCE) dropExisting(db, vaultRoot, 'math', fx.docRole, fx.title)

      const planned = await planImport(db, {
        subjectId: 'math',
        docRole: fx.docRole,
        sourcePath,
        title: fx.title,
        pageOffset: fx.pageOffset,
        mineruPath: cfg.mineruPath,
      })
      if (planned.ok === false) {
        console.log(`  ✗ 预检失败：${planned.error}`)
        continue
      }
      const plan = planned.plan
      console.log(`  预检    : ${plan.probe?.pages ?? '?'} 页 · ${plan.probe?.scanned ? '扫描版' : '文字层'} · ${(plan.bytes / 1024 / 1024).toFixed(1)} MB`)
      console.log(`  hash    : ${plan.fileHash.slice(0, 16)}…`)
      console.log(`  冲突    : ${plan.conflict ? `是（重复=${Boolean(plan.duplicate)} 同名=${plan.sameTitle.length}）` : '否'}`)

      const started = Date.now()
      try {
        const result = await commitImport(db, {
          subjectId: 'math',
          docRole: fx.docRole,
          sourcePath,
          title: fx.title,
          pageOffset: fx.pageOffset,
          onConflict: 'canonical',
          vaultRoot,
          mineruPath: cfg.mineruPath,
          onProgress: (msg) => console.log(`    · ${msg}`),
        })
        const secs = ((Date.now() - started) / 1000).toFixed(1)
        console.log(`  ✔ 完成  : ${secs}s · ${result.sourceFormat} · v${result.version} · ${result.units} 单元 · ${result.images} 裁图 · ${result.pages} 页`)
        console.log(`  落盘    : vault/math/${result.vaultRelDir}`)
        console.log(`  资源 id : ${result.resourceId}`)
      } catch (error) {
        console.log(`  ✗ 导入失败：${error?.code ?? ''} ${error?.message ?? error}`)
      }
    }

    console.log('\n── 金库现状（math） ──')
    for (const r of listResources(db, { subjectId: 'math', includeArchived: true })) {
      console.log(`  ${r.status.padEnd(9)} v${r.version} ${r.docRole.padEnd(9)} ${String(r.units).padStart(3)} 单元  ${r.title}`)
    }
  } finally {
    try { db.close() } catch { /* closed */ }
  }
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
