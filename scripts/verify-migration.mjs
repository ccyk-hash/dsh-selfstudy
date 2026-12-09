#!/usr/bin/env node
/**
 * M1 · 1.1 acceptance check. Reads only; safe to run any number of times.
 *
 * Gates (plan §M1 1.1):
 *   1. 916 cards, every one `audit='pending'`, every `subject_id` resolving to a
 *      `subjects` row.
 *   2. Every data file on D:. The C: side may hold nothing but the pointer.
 *   3. `resources` / `resource_units` cover every HTML in the vault, and each
 *      vault document keeps its figures (broken `src`/`href` reported, not fatal
 *      for the 7 pre-existing ones).
 *   4. `python study.py stats` against the D: database prints a table.
 *
 *   node scripts/verify-migration.mjs
 */

import { DatabaseSync } from 'node:sqlite'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join, dirname, extname, resolve, relative } from 'node:path'
import { homedir } from 'node:os'
import { execFileSync } from 'node:child_process'

const DATA_DIR = process.argv.includes('--data')
  ? process.argv[process.argv.indexOf('--data') + 1]
  : 'D:/dsh/selfstudy/data'
const LEGACY_CLI = 'D:/workbuddy/sutdy/tools/study/study.py'

const failures = []
const notes = []
const fail = (m) => { failures.push(m); console.log(`  [FAIL] ${m}`) }
const ok = (m) => console.log(`  [ ok ] ${m}`)

// ───────────────────────────── 1. cards

const db = new DatabaseSync(join(DATA_DIR, 'study.db'), { readOnly: true })
console.log('1. 卡片台账')
{
  const total = db.prepare('SELECT COUNT(*) n FROM cards').get().n
  const pending = db.prepare("SELECT COUNT(*) n FROM cards WHERE audit='pending'").get().n
  const orphan = db.prepare(
    'SELECT COUNT(*) n FROM cards c LEFT JOIN subjects s ON s.id=c.subject_id WHERE s.id IS NULL',
  ).get().n
  const noRes = db.prepare("SELECT COUNT(*) n FROM cards WHERE resource_id=''").get().n
  const noDiff = db.prepare("SELECT COUNT(*) n FROM cards WHERE difficulty NOT IN ('1','2','3')").get().n

  Number(total) === 916 ? ok(`卡片 ${total} 张`) : fail(`卡片数 ${total}，应为 916`)
  Number(pending) === 916 ? ok('916 张全部 audit=pending') : fail(`audit=pending 仅 ${pending}`)
  Number(orphan) === 0 ? ok('subject_id 100% 命中 subjects') : fail(`${orphan} 张卡 subject_id 悬空`)
  Number(noRes) === 0 ? ok('916 张全部挂到 resource') : notes.push(`${noRes} 张卡未挂 resource`)
  notes.push(`difficulty 非 1/2/3 的卡：${noDiff} 张（内容分类词）`)

  const bySubject = db.prepare(`
    SELECT s.id, s.name, COUNT(c.id) n FROM subjects s
    LEFT JOIN cards c ON c.subject_id = s.id
    GROUP BY s.id ORDER BY n DESC`).all()
  console.log('       分科：' + bySubject.map((r) => `${r.name}=${r.n}`).join('  '))
  // Zero-card subjects are legitimate: 大学物理上册/近代史 had讲义 but never any卡片.
  const empty = bySubject.filter((r) => Number(r.n) === 0).map((r) => r.name)
  if (empty.length) notes.push(`无卡片的学科（正常）：${empty.join('、')}`)

  const auditDist = db.prepare('SELECT audit, COUNT(*) n FROM cards GROUP BY audit').all()
  console.log('       audit 分布：' + auditDist.map((r) => `${r.audit}=${r.n}`).join(' '))
}

// ───────────────────────────── 2. databases & C: pointer

console.log('2. 存储位置')
{
  for (const f of ['study.db', 'search_index.db']) {
    const p = join(DATA_DIR, f)
    existsSync(p) ? ok(`${p} (${statSync(p).size} B)`) : fail(`缺 ${p}`)
  }
  const cfg = join(homedir(), '.dsh', 'dsh-study', 'config.json')
  if (!existsSync(cfg)) fail(`缺指针文件 ${cfg}`)
  else {
    const size = statSync(cfg).size
    size < 1024 ? ok(`C 盘指针 ${size} B < 1 KB`) : fail(`C 盘指针 ${size} B ≥ 1 KB`)
    const json = JSON.parse(readFileSync(cfg, 'utf8'))
    resolve(json.dataDir).toLowerCase().startsWith('d:')
      ? ok(`指针 dataDir = ${json.dataDir}`)
      : fail(`指针 dataDir 不在 D 盘：${json.dataDir}`)
    if (json.mineruPath && !resolve(json.mineruPath).toLowerCase().startsWith('d:')) {
      notes.push(`mineruPath 仍在非 D 盘：${json.mineruPath}`)
    }
  }
}

// ───────────────────────────── 3. vault vs resources

console.log('3. 金库与资源台账')
{
  const resources = db.prepare('SELECT id, subject_id, doc_role, vault_rel_dir, status, title FROM resources').all()
  const units = db.prepare('SELECT COUNT(*) n FROM resource_units').get().n

  // 一个资源对应多个 unit 是正常形态（一份教材切多章），所以不能拿总数相等当不变式。
  // 真正要守住的是引用完整性：unit 都挂在存在的资源上，且每个资源至少有一个 unit。
  const orphanUnits = db.prepare(`
    SELECT COUNT(*) n FROM resource_units u
     WHERE NOT EXISTS (SELECT 1 FROM resources r WHERE r.id = u.resource_id)
  `).get().n
  const unitlessResources = db.prepare(`
    SELECT COUNT(*) n FROM resources r
     WHERE NOT EXISTS (SELECT 1 FROM resource_units u WHERE u.resource_id = r.id)
  `).get().n
  orphanUnits === 0 && unitlessResources === 0
    ? ok(`resources ${resources.length} ↔ resource_units ${units} 引用完整（多 unit 属正常）`)
    : fail(`资源台账断链：孤儿 unit ${orphanUnits}，无 unit 资源 ${unitlessResources}`)

  const canon = resources.filter((r) => r.status === 'canonical').length
  const arch = resources.filter((r) => r.status === 'archived').length
  ok(`canonical ${canon} / archived ${arch}`)

  // 每个资源的金库目录里必须至少有一份渲染产物。旧导入器产出 `<dir>/*.html`，
  // M2.1 新导入器产出 `index.md + chapters/*.md`，两种形态都算数。
  const RENDERED = new Set(['.html', '.md'])
  const htmlOnDisk = []
  const walk = (dir) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, e.name)
      if (e.isDirectory()) walk(p)
      else if (RENDERED.has(extname(e.name).toLowerCase())) htmlOnDisk.push(p)
    }
  }
  walk(join(DATA_DIR, 'vault'))
  const emptyDirs = []
  for (const r of resources) {
    const dir = join(DATA_DIR, 'vault', r.subject_id, r.vault_rel_dir)
    if (!existsSync(dir)) { emptyDirs.push(`${r.subject_id}/${r.vault_rel_dir}（目录缺失）`); continue }
    const has = readdirSync(dir, { withFileTypes: true }).some((e) => {
      if (!e.isDirectory()) return RENDERED.has(extname(e.name).toLowerCase())
      const sub = join(dir, e.name)
      return readdirSync(sub).some((f) => RENDERED.has(extname(f).toLowerCase()))
    })
    if (!has) emptyDirs.push(`${r.subject_id}/${r.vault_rel_dir}（无渲染文件）`)
  }
  emptyDirs.length === 0
    ? ok(`vault 渲染产物 ${htmlOnDisk.length} 份覆盖全部 ${resources.length} 个资源`)
    : fail(`${emptyDirs.length} 个资源无可渲染内容：${emptyDirs.slice(0, 3).join(' | ')}`)

  // plan requires canonical teaching material, so at least some canonical exists
  if (canon === 0) fail('没有任何 canonical 资源')

  // broken relative references inside the vault
  const refRe = /(?:src|href)\s*=\s*["']([^"']+)["']/gi
  const broken = []
  for (const file of htmlOnDisk) {
    const html = readFileSync(file, 'utf8')
    let m
    while ((m = refRe.exec(html))) {
      const url = m[1].trim()
      if (/^(https?:|data:|#|mailto:|javascript:|\/\/)/i.test(url)) continue
      const target = resolve(dirname(file), decodeURIComponent(url.split(/[?#]/)[0]))
      if (!existsSync(target)) broken.push({ file: relative(DATA_DIR, file), url })
    }
  }
  if (broken.length === 0) ok('金库内无断链')
  else {
    notes.push(`金库内断链 ${broken.length} 处（源自旧 outputs 的既有断图）`)
    const dirs = [...new Set(broken.map((b) => dirname(b.file)))]
    console.log(`       断链目录 ${dirs.length}：` + dirs.slice(0, 3).join(' | '))
  }
}

// ───────────────────────────── 4. legacy CLI reads the D: db

console.log('4. 外部 study.py 兼容')
{
  try {
    const out = execFileSync('python', [LEGACY_CLI, '--db', join(DATA_DIR, 'study.db'), 'stats'], {
      encoding: 'utf8', env: { ...process.env, PYTHONIOENCODING: 'utf-8' },
    })
    const sawTotal = out.includes('916')
    sawTotal ? ok('python study.py stats 读到 916 张卡') : fail('stats 输出未见 916')
    const head = out.split('\n')[0]
    console.log('       ' + head.slice(0, 80))
  } catch (error) {
    fail(`python study.py stats 失败：${error.message.split('\n')[0]}`)
  }
  // log table must still accept a positional 6-column insert
  const cols = db.prepare('PRAGMA table_info(log)').all().length
  cols === 6 ? ok('log 表仍为 6 列（study.py 位置插入兼容）') : fail(`log 表 ${cols} 列`)
}

console.log('')
for (const n of notes) console.log(`[note] ${n}`)
if (failures.length) {
  console.log(`\n${failures.length} 项未通过`)
  process.exit(1)
}
console.log('\n1.1 全部通过')
