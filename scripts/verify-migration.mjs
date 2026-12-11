#!/usr/bin/env node
/**
 * 阶段 2 门禁：`scripts/migrate-to-markdown.mjs` 的五项验收（ai_markdown.md §6 阶段 2 DoD）。
 *
 *   ① `--dry-run` 报告的待迁移条数与库内 `.html` 切片数一致，且一个字节都不写
 *   ② `--apply` 生成 `data/backups/pre-md-<ts>/`（`study.db` + `legacy-html/` 原件）
 *   ③ SQL 不变量：`file_rel_path` 全部 `.md`、`char_count > 0`、`cards.chap` 收敛、
 *      `resources.file_rel_path` 无空值、`vault/` 无 `.html` 残留
 *   ④ 图片进学科资产池、内容寻址去重、相对路径按目录深度动态计算
 *   ⑤ 二次 `--apply` 严格 0 变更（库行与备份目录都不再增长）
 *
 * 只在 `scripts/.verify-migration/` 造夹具，不碰真实 `data/`。退出码 0 即全绿。
 */

import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { openStudyDb } from '../lib/db.js'

const here = dirname(fileURLToPath(import.meta.url))
const script = join(here, 'migrate-to-markdown.mjs')
const tmp = join(here, '.verify-migration')

let passed = 0
let failed = 0
const ok = (msg) => { passed += 1; console.log(`  ok   ${msg}`) }
const bad = (msg, detail) => { failed += 1; console.log(`  FAIL ${msg}${detail === undefined ? '' : ` → ${detail}`}`) }
const check = (cond, msg, detail) => (cond ? ok(msg) : bad(msg, detail))

// 1×1 透明 PNG，两份夹具共用同一批字节 → 验证内容寻址去重与 ref_count 累加
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
)

const LEGACY_HTML = `<!doctype html>
<html><head><meta charset="utf-8"><style>.eq{color:#333}</style>
<script src="https://cdn.example.com/katex.min.js"></script></head>
<body>
<h1>4.1 气体状态参量</h1>
<div class="card warn"><p>压力单位换算要小心。</p></div>
<div class="eq">pV = nRT</div>
<span class="tag t-add">补充</span><p>平衡态是宏观不随时间变化的状态。</p>
<h2>1.1 状态参量</h2><h3>1.1.1 压强</h3>
<table><thead><tr><th>量</th><th>符号</th></tr></thead><tbody><tr><td>压力</td><td>p</td></tr></tbody></table>
<p><img src="figs/fig1.png" alt="图 1 等温线"></p>
</body></html>
`

const NESTED_HTML = `<!doctype html>
<html><body>
<h1>第 5 章 热力学第一定律</h1>
<div class="card key"><p>核心结论：U 是状态函数。</p></div>
<p><img src="../figs/fig1.png" alt="图 2 循环"></p>
</body></html>
`

const PART2_HTML = `<!doctype html>
<html><body><h1>5.2 循环过程</h1><p>循环的效率由吸放热比决定。</p></body></html>
`

function setup() {
  rmSync(tmp, { recursive: true, force: true })
  mkdirSync(tmp, { recursive: true })

  const vault = join(tmp, 'vault')
  const chapter = join(vault, 'phys', 'notes', '第4章_统计物理学基础')
  const nested = join(chapter, 'src')
  mkdirSync(join(chapter, 'figs'), { recursive: true })
  mkdirSync(nested, { recursive: true })

  writeFileSync(join(chapter, '4.1_气体状态参量.html'), LEGACY_HTML, 'utf8')
  writeFileSync(join(chapter, 'figs', 'fig1.png'), PNG)
  writeFileSync(join(nested, 'part1.html'), NESTED_HTML, 'utf8')
  writeFileSync(join(nested, 'part2.html'), PART2_HTML, 'utf8')
  const already = join(vault, 'phys', 'notes', 'already')
  mkdirSync(already, { recursive: true })
  writeFileSync(join(already, 'x.md'), [
    '---', 'title: "既有 md 切片"', '---', '',
    '## 已有小标题', '', '正文一段。', '',
  ].join('\n'), 'utf8')

  writeFileSync(join(chapter, 'index.md'), [
    '# 第4章 目录',
    '',
    '- [4.1 气体状态参量](4.1_气体状态参量.html)',
    '- 备注：这篇原本是 `.html`，改名后仍应能跳转',
    '',
  ].join('\n'), 'utf8')

  const { db } = openStudyDb(tmp)
  const ts = Date.now()
  db.prepare('INSERT INTO subjects (id, name, created) VALUES (?, ?, ?)').run('phys', '大学物理（上）', ts)
  db.prepare(`INSERT INTO resources
    (id, subject_id, doc_role, title, source_format, vault_rel_dir, created, updated)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(
    'res_single', 'phys', 'notes', '第4章_统计物理学基础', 'html',
    'notes/第4章_统计物理学基础', ts, ts,
  )
  db.prepare(`INSERT INTO resources
    (id, subject_id, doc_role, title, source_format, vault_rel_dir, created, updated)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(
    'res_multi', 'phys', 'notes', '第5章_热力学', 'html', 'notes/第5章_热力学', ts, ts,
  )
  const insertUnit = db.prepare(`INSERT INTO resource_units
    (id, resource_id, seq, unit_type, title, file_rel_path, updated)
    VALUES (?, ?, ?, ?, ?, ?, ?)`)
  insertUnit.run('unit_a', 'res_single', 1, 'chapter', '4.1 气体状态参量',
    'notes/第4章_统计物理学基础/4.1_气体状态参量.html', ts)
  insertUnit.run('unit_b', 'res_multi', 1, 'chapter', '第 5 章 热力学第一定律',
    'notes/第4章_统计物理学基础/src/part1.html', ts)
  insertUnit.run('unit_c', 'res_multi', 2, 'section', '5.2 循环过程',
    'notes/第4章_统计物理学基础/src/part2.html', ts)

  const insertCard = db.prepare(`INSERT INTO cards
    (id, subj, chap, src, kind, front, back, unit_id, subject_id, resource_id)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
  db.prepare(`INSERT INTO resources
    (id, subject_id, doc_role, title, source_format, vault_rel_dir, file_rel_path, created, updated)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    'res_md', 'phys', 'notes', '既有 md 资料', 'md', 'notes/already', 'notes/already/x.md', ts, ts,
  )
  insertUnit.run('unit_d', 'res_md', 1, 'chapter', '既有 md 切片', 'notes/already/x.md', ts)

  insertCard.run('c1', '物理', '.', '第4章/4.1.html', 'term', '平衡态', '宏观不变量', 'unit_a', 'phys', 'res_single')
  insertCard.run('c2', '物理', '.', '第5章/part1.html', 'term', '状态函数', 'U', 'unit_b', 'phys', 'res_multi')
  insertCard.run('c3', '物理', '.', '_body_05', 'term', '孤儿卡', '来源丢失', 'unit_ghost', null, null)
  insertCard.run('c4', '物理', '第十章_醚', '有机/第十章.html', 'term', '醚', 'R-O-R', 'unit_a', 'phys', 'res_single')
  db.close()
}

function runMigrate(args) {
  return spawnSync(process.execPath, [script, '--data-dir', tmp, ...args], { encoding: 'utf8' })
}

function snapshot() {
  const { db } = openStudyDb(tmp)
  const dump = (sql) => JSON.stringify(db.prepare(sql).all())
  const rows = {
    units: dump('SELECT id, file_rel_path, char_count, content_sha256 FROM resource_units ORDER BY id'),
    cards: dump('SELECT id, chap FROM cards ORDER BY id'),
    resources: dump('SELECT id, file_rel_path, normalized_at FROM resources ORDER BY id'),
    assets: dump('SELECT sha256, rel_path, ref_count FROM media_assets ORDER BY sha256'),
  }
  db.close()
  return rows
}

function backupCount() {
  const dir = join(tmp, 'backups')
  return existsSync(dir) ? readdirSync(dir).filter((name) => name.startsWith('pre-md-')).length : 0
}

function listHtml() {
  const out = []
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const abs = join(dir, entry.name)
      if (entry.isDirectory()) walk(abs)
      else if (entry.name.toLowerCase().endsWith('.html')) out.push(abs)
    }
  }
  walk(join(tmp, 'vault'))
  return out
}

// ───────────────────────────── ① dry-run ─────────────────────────────

console.log('① --dry-run：报告条数一致且不落盘')
setup()
const before = snapshot()
const dry = runMigrate(['--dry-run', '--json'])
const dryReport = JSON.parse((dry.stdout || '{}').trim().split('\n').pop() || '{}')

check(dry.status === 0, 'dry-run 退出码 0', dry.status)
check(JSON.stringify(snapshot()) === JSON.stringify(before), 'dry-run 未改动数据库')
check(listHtml().length === 3, 'dry-run 未删除/移动任何 .html', listHtml().length)
check(!existsSync(join(tmp, 'vault', 'phys', 'notes', '第4章_统计物理学基础', '4.1_气体状态参量.md')),
  'dry-run 未生成 .md')
check(backupCount() === 0, 'dry-run 未创建备份目录', backupCount())
check(dryReport.units?.candidates === 3, 'dry-run 识别出 3 条待迁移切片', JSON.stringify(dryReport.units))
check(dryReport.images?.unique === 1, 'dry-run 统计出去重后 1 张图', JSON.stringify(dryReport.images))

// ───────────────────────────── ② apply ─────────────────────────────

console.log('② --apply：快照 + 转换 + 单事务入库')
const applied = runMigrate(['--apply'])
if (applied.status !== 0) console.log(applied.stdout, applied.stderr)
check(applied.status === 0, 'apply 退出码 0', applied.status)
check(/units: candidates=3 migrated=3/.test(applied.stdout), 'apply 报告迁移 3 条', /units: .*/.exec(applied.stdout)?.[0])

const backupDirs = existsSync(join(tmp, 'backups'))
  ? readdirSync(join(tmp, 'backups')).filter((name) => name.startsWith('pre-md-'))
  : []
check(backupDirs.length === 1 && backupDirs[0].startsWith('pre-md-'), '备份目录 pre-md-<ts> 已创建', backupDirs.join(','))
const backupRoot = join(tmp, 'backups', backupDirs[0] ?? 'missing')
check(existsSync(join(backupRoot, 'study.db')), '备份里有 study.db')
check(existsSync(join(backupRoot, 'legacy-html', 'phys', 'notes', '第4章_统计物理学基础', '4.1_气体状态参量.html')),
  '原件按相对目录搬进 legacy-html/')
check(listHtml().length === 0, 'vault 内已无 .html 残留', listHtml().join(','))

const mdA = join(tmp, 'vault', 'phys', 'notes', '第4章_统计物理学基础', '4.1_气体状态参量.md')
const mdB = join(tmp, 'vault', 'phys', 'notes', '第4章_统计物理学基础', 'src', 'part1.md')
check(existsSync(mdA) && existsSync(mdB), '两个 .md 都在原位生成')

const bodyA = existsSync(mdA) ? readFileSync(mdA, 'utf8') : ''
const bodyB = existsSync(mdB) ? readFileSync(mdB, 'utf8') : ''
check(!/<script|<style|<div[^>]*class=/i.test(bodyA), '正文无 script/style/div.class 残留')
check(bodyA.includes('$$') && bodyA.includes('pV = nRT'), '公式转成 $$ 块')
check(bodyA.includes('> **[注意]**'), 'card.warn 转成引用块 + [注意]')
check(bodyA.includes('**[补充]**'), 'tag.t-add 转成行内徽标')
check(bodyA.includes('| 量 | 符号 |'), '表格转成 GFM 表格')
check(/^---\n/.test(bodyA) && /source_format:\s*"?html_legacy"?/.test(bodyA), 'Frontmatter 存在且标注来源')

const imgA = /!\[[^\]]*\]\(([^)]+)\)/.exec(bodyA)?.[1] ?? ''
const imgB = /!\[[^\]]*\]\(([^)]+)\)/.exec(bodyB)?.[1] ?? ''
check(/^\.\.\/\.\.\/assets\/[a-f0-9]{64}\.png$/.test(imgA), '层级 2 的图片引用按深度算成 ../../assets/<sha>.png', imgA)
check(/^\.\.\/\.\.\/\.\.\/assets\/[a-f0-9]{64}\.png$/.test(imgB), '层级 3 的图片引用算成 ../../../assets/<sha>.png', imgB)
check(imgA.split('/').pop() === imgB.split('/').pop(), '同一份字节去重成同一个文件名')

const indexMd = readFileSync(join(tmp, 'vault', 'phys', 'notes', '第4章_统计物理学基础', 'index.md'), 'utf8')
check(indexMd.includes('(4.1_气体状态参量.md)'), 'index.md 链接已改写为 .md')
check(indexMd.includes('`.html`'), 'index.md 正文里的 `.html` 字样未被误改')

// ───────────────────────────── ③ 库内不变量 ─────────────────────────────

console.log('③ 库内不变量')
const { db } = openStudyDb(tmp)
const one = (sql) => db.prepare(sql).get().n
check(one("SELECT COUNT(*) n FROM resource_units WHERE file_rel_path NOT LIKE '%.md'") === 0, 'unit 路径全部 .md')
check(one('SELECT COUNT(*) n FROM resource_units WHERE char_count IS NULL OR char_count <= 0') === 0, 'char_count 全部 > 0')
const outline = db.prepare("SELECT heading_outline h FROM resource_units WHERE id = 'unit_a'").get().h
check(Array.isArray(JSON.parse(outline)) && JSON.parse(outline).length >= 1, 'heading_outline 是可解析的标题数组', outline)
check(db.prepare("SELECT content_sha256 s FROM resource_units WHERE id = 'unit_a'").get().s?.length === 64,
  'content_sha256 覆盖正文')
check(one("SELECT COUNT(*) n FROM cards WHERE chap = '.' OR chap = '' OR chap IS NULL") === 0, 'cards.chap 全部收敛')
check(db.prepare("SELECT chap FROM cards WHERE id = 'c1'").get().chap === '第4章_统计物理学基础',
  'chap 按 unit → resources.title 收敛', db.prepare("SELECT chap FROM cards WHERE id = 'c1'").get().chap)
check(db.prepare("SELECT chap FROM cards WHERE id = 'c3'").get().chap === '未归类底稿',
  '孤儿卡落语义哨兵值而不是被删', db.prepare("SELECT chap FROM cards WHERE id = 'c3'").get().chap)
check(one("SELECT COUNT(*) n FROM cards") === 4, '卡片总数未变（不静默删卡）', one('SELECT COUNT(*) n FROM cards'))
check(db.prepare("SELECT file_rel_path p FROM resources WHERE id = 'res_single'").get().p.endsWith('.md'),
  'KI-3 单切片资源取唯一 unit 路径')
check(db.prepare("SELECT file_rel_path p FROM resources WHERE id = 'res_multi'").get().p.endsWith('part1.md'),
  'KI-3 多切片资源取 seq 最小那条', db.prepare("SELECT file_rel_path p FROM resources WHERE id = 'res_multi'").get().p)
check(one('SELECT COUNT(*) n FROM resources WHERE normalized_at IS NULL OR normalized_at = 0') === 0,
  'resources.normalized_at 已写入')
const asset = db.prepare('SELECT rel_path, ref_count, source_type FROM media_assets').all()
check(asset.length === 1 && asset[0].ref_count === 2 && asset[0].source_type === 'html_img',
  'media_assets 一行、ref_count=2、source_type=html_img', JSON.stringify(asset))
check(existsSync(join(tmp, 'vault', 'phys', asset[0]?.rel_path ?? 'missing')), '资产文件落在 vault/phys/assets/')
check(/Index rebuild deferred to Phase 3/.test(applied.stdout), '索引重建按裁决 B 推迟到阶段 3 并明确提示')
const mdUnit = db.prepare("SELECT char_count c, heading_outline h, file_rel_path p FROM resource_units WHERE id = 'unit_d'").get()
check(mdUnit.c > 0 && JSON.parse(mdUnit.h).length === 1, '既有 .md 切片的 char_count/heading_outline 被回填',
  JSON.stringify(mdUnit))
check(mdUnit.p === 'notes/already/x.md', '既有 .md 切片路径未被改写')
db.close()

// ───────────────────────────── ④ 幂等 ─────────────────────────────

console.log('④ 二次 --apply 严格 0 变更')
const afterFirst = snapshot()
const second = runMigrate(['--apply'])
check(second.status === 0, '第二次 apply 退出码 0', second.status)
check(/0 units to migrate/.test(second.stdout), '第二次 apply 报告 0 条待迁移', /\[migrate\] 0 units[^\n]*/.exec(second.stdout)?.[0])
check(JSON.stringify(snapshot()) === JSON.stringify(afterFirst), '第二次 apply 未改动任何库行')
check(backupCount() === 1, '第二次 apply 未新增备份目录', backupCount())

const third = runMigrate(['--dry-run'])
check(/0 units to migrate/.test(third.stdout), '幂等后再 dry-run 仍报告 0 条', /\[migrate\] 0 units[^\n]*/.exec(third.stdout)?.[0])

console.log(`\n${failed === 0 ? 'PASS' : 'FAIL'}  ${passed} passed, ${failed} failed`)
rmSync(tmp, { recursive: true, force: true })
process.exitCode = failed === 0 ? 0 : 1
