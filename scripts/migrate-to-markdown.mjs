#!/usr/bin/env node
/**
 * 阶段 2：存量 HTML → 标准 Markdown 单向迁移（ai_markdown.md §1.3 Step 1–5 / §6 阶段 2）。
 *
 * 执行顺序（与计划书一致，任一步失败即停，不写半成品）：
 *   1. 查 `resource_units` 里所有 `file_rel_path LIKE '%.html'` 的切片；
 *      查出 0 条即直接退出 —— 这是「二次 `--apply` 严格 0 变更」的幂等闸门，
 *      脚本的驱动源永远是数据库，不是磁盘扫描，所以移走的 `.html` 不会被重新捡回来。
 *   2. 快照：`PRAGMA wal_checkpoint(TRUNCATE)` 后把 `study.db` 整文件复制到
 *      `data/backups/pre-md-<时间戳>/study.db`。
 *   3. 逐条读旧 HTML，用 `compileHtmlToMd()` 编译成 GFM；图片走 `storeAsset()`
 *      进学科资产池 `vault/<subject>/assets/<sha256>.<ext>` 并登记 `media_assets`；
 *      写同级同名 `.md`（Frontmatter + 正文），再把原 `.html` 搬到
 *      `data/backups/pre-md-<时间戳>/legacy-html/<subject>/<原相对路径>`，保留目录结构。
 *   4. 扫描 `vault/**\/index.md`，把 Markdown 链接目标里的 `.html` 统一改写成 `.md`
 *      （只动链接目标，不动正文里出现的其它 `.html` 字样）。
 *   5. 单个 `BEGIN IMMEDIATE … COMMIT` 事务里更新：
 *      `resource_units`（`.md` 路径 / `content_sha256` / `char_count` / `heading_outline`）、
 *      `cards.chap` 收敛（KI-2）、`resources.file_rel_path` 补齐与 `normalized_at`（KI-3）。
 *   6. 事务提交后 `buildIndex(..., { force: true })` 全量重建 `search_index.db`。
 *
 * 用法：
 *   node scripts/migrate-to-markdown.mjs --dry-run            # 只报告，不落盘不写库（默认）
 *   node scripts/migrate-to-markdown.mjs --apply              # 真跑
 *   node scripts/migrate-to-markdown.mjs --data-dir DIR --apply
 *   node scripts/migrate-to-markdown.mjs --dry-run --json     # 给门禁脚本吃的机器可读输出
 *
 * 退出码：0 = 全部成功且四条不变量成立；1 = 有异常或断言不成立（此时事务已回滚，
 * 但备份目录保留，`.md` 与搬走的 `.html` 都在，可按报告手工回滚）。
 */

import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { createHash } from 'node:crypto'
import { dirname, extname, join, posix, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

import { openStudyDb, openSearchDb } from '../lib/db.js'
import {
  bodyCharCount, buildFrontmatter, compileHtmlToMd, fillAssetRefs, headingOutline, readUnitBody, storeAsset,
} from '../lib/md-normalizer.js'
import { buildIndex } from '../lib/search.js'

const here = dirname(fileURLToPath(import.meta.url))
const repo = dirname(here)
const DEFAULT_DATA_DIR = join(dirname(repo), 'data')
const DEFAULT_REPORT = 'migration-report.json'
const FALLBACK_CHAP = '未归类底稿'
const ASSETS_CACHE = new Map()

// ───────────────────────────── CLI ─────────────────────────────

function parseArgs(argv) {
  const opts = { mode: 'dry-run', dataDir: DEFAULT_DATA_DIR, report: '', json: false, verbose: false, rebuildIndex: false }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--apply') opts.mode = 'apply'
    else if (arg === '--dry-run') opts.mode = 'dry-run'
    else if (arg === '--rebuild-index') opts.rebuildIndex = true
    else if (arg === '--json') opts.json = true
    else if (arg === '--verbose' || arg === '-v') opts.verbose = true
    else if (arg === '--data-dir') opts.dataDir = resolve(argv[++i] ?? '')
    else if (arg === '--report') opts.report = resolve(argv[++i] ?? '')
    else if (arg === '--help' || arg === '-h') {
      console.log(readFileSync(fileURLToPath(import.meta.url), 'utf8').split('*/')[0].replace(/^#!.*\n/, ''))
      process.exit(0)
    } else {
      console.error(`unknown argument: ${arg}`)
      process.exit(2)
    }
  }
  // 报告默认落在数据目录，便于事后审计；显式 --report 优先。
  if (!opts.report) opts.report = join(opts.dataDir, DEFAULT_REPORT)
  return opts
}

// ───────────────────────────── 小工具 ─────────────────────────────

const sha256hex = (buf) => createHash('sha256').update(buf).digest('hex')
const posixRel = (from, to) => posix.relative(from, to)
const nowStamp = () => new Date().toISOString().replace(/[-:]/g, '').replace(/\..+$/, '').replace('T', '-')

/** 用魔数兜底识别图片格式，扩展名不可信时（无后缀 / `.ashx`）用它。 */
function sniffExt(buffer, fallback) {
  if (buffer.length >= 8 && buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'png'
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'jpg'
  if (buffer.length >= 6 && buffer.subarray(0, 3).toString('latin1') === 'GIF') return 'gif'
  if (buffer.length >= 12 && buffer.subarray(0, 4).toString('latin1') === 'RIFF' && buffer.subarray(8, 12).toString('latin1') === 'WEBP') return 'webp'
  const head = buffer.subarray(0, 256).toString('utf8').trimStart()
  if (head.startsWith('<svg') || (head.startsWith('<?xml') && head.includes('<svg'))) return 'svg'
  return fallback
}

const EXT_MIME = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif',
  webp: 'image/webp', svg: 'image/svg+xml', bmp: 'image/bmp', avif: 'image/avif',
}

/** 递归列出目录下的文件（不跟随符号链接，够用且不会绕进循环）。 */
function walkFiles(root) {
  const out = []
  const stack = [root]
  while (stack.length) {
    const dir = stack.pop()
    let entries = []
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      const abs = join(dir, entry.name)
      if (entry.isDirectory()) stack.push(abs)
      else if (entry.isFile()) out.push(abs)
    }
  }
  return out
}

// ───────────────────────────── 迁移计划 ─────────────────────────────

const UNITS_SQL = `
  SELECT u.id            AS unitId,
         u.resource_id   AS resourceId,
         u.seq           AS seq,
         u.title         AS unitTitle,
         u.file_rel_path AS rel,
         u.page_start    AS pageStart,
         u.page_end      AS pageEnd,
         r.subject_id    AS subjectId,
         r.title         AS resourceTitle
    FROM resource_units u
    JOIN resources r ON r.id = u.resource_id
   WHERE u.file_rel_path LIKE '%.html'
   ORDER BY r.subject_id, u.file_rel_path`

/**
 * 建计划：把每份待迁移 HTML 编译成 Markdown 文本，但一张图片都不落盘。
 * 这样 `--dry-run` 与 `--apply` 走完全相同的编译路径，报告才可信。
 */
function buildPlan(db, dataDir) {
  const rows = db.prepare(UNITS_SQL).all()
  const vaultRoot = join(dataDir, 'vault')
  const plan = []
  const exceptions = []
  const images = { unique: 0, reused: 0, external: 0, missing: 0, dataUri: 0 }

  for (const row of rows) {
    const rel = String(row.rel ?? '')
    const absHtml = join(vaultRoot, String(row.subjectId ?? ''), ...rel.split('/').filter(Boolean))
    if (!existsSync(absHtml)) {
      exceptions.push({ unitId: row.unitId, rel, reason: 'html file not found on disk' })
      continue
    }

    const htmlDir = dirname(absHtml)
    const html = readFileSync(absHtml, 'utf8')

    const resolveImage = (src, alt) => {
      const raw = String(src ?? '').trim()
      if (!raw) return null
      if (/^data:/i.test(raw)) {
        const m = /^data:([\w/+.-]+);base64,(.+)$/i.exec(raw)
        if (!m) return null
        const buffer = Buffer.from(m[2], 'base64')
        const ext = sniffExt(buffer, (m[1].split('/')[1] || 'png').toLowerCase())
        images.dataUri += 1
        return { sha256: sha256hex(buffer), ext, mime: EXT_MIME[ext] ?? m[1], buffer, src: raw, alt }
      }
      if (/^(https?:)?\/\//i.test(raw)) {
        images.external += 1
        exceptions.push({ unitId: row.unitId, rel, reason: `external image not mirrored: ${raw}`, level: 'warn' })
        return null
      }
      let decoded = raw
      try {
        decoded = decodeURIComponent(raw)
      } catch { /* 保留原样 */ }
      const abs = resolve(htmlDir, decoded.split('?')[0].split('#')[0])
      if (!existsSync(abs) || !statSync(abs).isFile()) {
        images.missing += 1
        exceptions.push({ unitId: row.unitId, rel, reason: `image missing on disk: ${raw}`, level: 'warn' })
        return null
      }
      const buffer = readFileSync(abs)
      const ext = sniffExt(buffer, (extname(abs).slice(1) || 'png').toLowerCase())
      return { sha256: sha256hex(buffer), ext, mime: EXT_MIME[ext] ?? 'application/octet-stream', buffer, src: raw, alt }
    }

    const compiled = compileHtmlToMd(html, { resolveImage })
    const mdRel = rel.replace(/\.html$/i, '.md')
    const body = fillAssetRefs(compiled.markdown, mdRel).trim()
    const meta = {
      title: row.unitTitle ?? '',
      subject: row.subjectId ?? '',
      unit: row.seq ?? 1,
      ...(row.pageStart ? { page_start: row.pageStart } : {}),
      ...(row.pageEnd ? { page_end: row.pageEnd } : {}),
      source_format: 'html_legacy',
      migrated_at: new Date().toISOString(),
    }
    const text = `${buildFrontmatter(meta)}${body}\n`

    for (const image of compiled.images) {
      const key = `${row.subjectId}/${image.sha256}.${image.ext}`
      if (ASSETS_CACHE.has(key)) images.reused += 1
      else {
        ASSETS_CACHE.set(key, true)
        images.unique += 1
      }
    }

    const residue = []
    if (/<\/?(?:script|style)\b/i.test(text)) residue.push('script/style tag')
    if (/<div[^>]*\bclass=/i.test(text)) residue.push('div class attribute')
    if (text.includes('\u0000asset:')) residue.push('asset placeholder')
    if (residue.length) exceptions.push({ unitId: row.unitId, rel, reason: `markup residue: ${residue.join(', ')}`, level: 'warn' })

    plan.push({
      unitId: row.unitId,
      resourceId: row.resourceId,
      subjectId: row.subjectId,
      rel,
      mdRel,
      absHtml,
      absMd: join(vaultRoot, String(row.subjectId ?? ''), ...mdRel.split('/').filter(Boolean)),
      text,
      body,
      images: compiled.images,
      stats: compiled.stats,
      charCount: bodyCharCount(body),
      outline: headingOutline(body),
      sha256: sha256hex(Buffer.from(body, 'utf8')),
    })
  }

  return { rows, plan, exceptions, images }
}

/** `vault/**\/index.md` 里指向 `.html` 的链接 → `.md`。只改链接目标。 */
function planIndexRewrite(dataDir) {
  const vaultRoot = join(dataDir, 'vault')
  const files = walkFiles(vaultRoot).filter((abs) => posix.basename(abs.split(sep).join('/')) === 'index.md')
  const changes = []
  for (const abs of files) {
    const raw = readFileSync(abs, 'utf8')
    const updated = raw.replace(/(\]\(\s*)([^)\s]+?)\.html(?=(?:[)#?]|\s*\)))/gi, '$1$2.md')
    if (updated !== raw) changes.push({ abs, before: raw, after: updated, links: (raw.match(/\.html/gi) ?? []).length })
  }
  return { files, changes }
}

// ───────────────────────────── 执行 ─────────────────────────────

function run(opts) {
  const started = Date.now()
  const dataDir = opts.dataDir
  const dryRun = opts.mode !== 'apply'
  const { db, path: studyPath } = openStudyDb(dataDir)

  const report = {
    mode: opts.mode,
    dataDir,
    started: new Date().toISOString(),
    backupDir: null,
    units: { candidates: 0, migrated: 0 },
    images: { unique: 0, reused: 0, external: 0, missing: 0, dataUri: 0 },
    indexFiles: { scanned: 0, rewritten: 0 },
    cards: { converged: 0, fallback: 0 },
    backfill: { units: 0 },
    resources: { patched: 0, normalized: 0 },
    search: null,
    asserts: {},
    exceptions: [],
    ok: false,
  }

  const before = {
    units: db.prepare("SELECT COUNT(*) n FROM resource_units WHERE file_rel_path LIKE '%.html'").get().n,
    htmlFiles: walkFiles(join(dataDir, 'vault')).filter((abs) => abs.toLowerCase().endsWith('.html')).length,
  }

  if (opts.rebuildIndex) {
    let result
    try {
      result = rebuildSearch(db, dataDir, join(dataDir, 'backups', `pre-md-${nowStamp()}`))
    } catch (error) {
      result = { error: error.message }
    }
    report.search = result
    report.msg = result.error ? `index rebuild failed: ${result.error}` : `index rebuilt: ${result.docs} docs`
    report.durationMs = Date.now() - started
    finish(opts, report, started)
    return result.error ? 1 : 0
  }

  const { plan, exceptions, images } = buildPlan(db, dataDir)
  report.units.candidates = before.units
  report.images = { ...images }
  report.exceptions.push(...exceptions)

  // 幂等闸门：库里已经没有 .html 切片就直接收工，一个字节都不写。
  if (plan.length === 0) {
    report.units.migrated = 0
    report.asserts = collectAsserts(db, dataDir)
    report.ok = Object.values(report.asserts).every((value) => value === true)
    report.durationMs = Date.now() - started
    report.msg = before.units === 0 ? '0 units to migrate' : 'all candidate units were skipped (see exceptions)'
    finish(opts, report, started)
    return report.ok ? 0 : 1
  }

  if (dryRun) {
    report.units.migrated = 0
    report.indexFiles.scanned = planIndexRewrite(dataDir).files.length
    report.asserts = collectAsserts(db, dataDir)
    report.ok = true
    report.durationMs = Date.now() - started
    report.msg = `dry-run: ${plan.length} units would migrate`
    finish(opts, report, started)
    return 0
  }

  // ① 快照（含 WAL 落盘，保证复制的单文件可独立打开）
  const stamp = nowStamp()
  const backupDir = join(dataDir, 'backups', `pre-md-${stamp}`)
  const legacyRoot = join(backupDir, 'legacy-html')
  mkdirSync(legacyRoot, { recursive: true })
  try {
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
  } catch { /* 非 WAL 模式时会抛，忽略 */ }
  copyFileSync(studyPath, join(backupDir, 'study.db'))
  report.backupDir = backupDir

  // ② 逐条落盘：写 .md → 存图片 → 搬走 .html
  for (const item of plan) {
    mkdirSync(dirname(item.absMd), { recursive: true })
    writeFileSync(item.absMd, item.text, 'utf8')
    for (const image of item.images) {
      storeAsset(db, {
        dataDir,
        subjectId: item.subjectId,
        buffer: image.buffer,
        ext: image.ext,
        mime: image.mime,
        sourceType: 'html_img',
      })
    }
    const legacyAbs = join(legacyRoot, String(item.subjectId ?? ''), ...item.rel.split('/').filter(Boolean))
    mkdirSync(dirname(legacyAbs), { recursive: true })
    renameSync(item.absHtml, legacyAbs)
    report.units.migrated += 1
  }

  // ③ index.md 链接改写
  const indexPlan = planIndexRewrite(dataDir)
  report.indexFiles.scanned = indexPlan.files.length
  for (const change of indexPlan.changes) {
    writeFileSync(change.abs, change.after, 'utf8')
    report.indexFiles.rewritten += 1
  }

  // ④ 单事务写库
  const ts = Date.now()
  db.exec('BEGIN IMMEDIATE')
  try {
    const updateUnit = db.prepare(
      'UPDATE resource_units SET file_rel_path = ?, content_sha256 = ?, char_count = ?, heading_outline = ?, updated = ? WHERE id = ?',
    )
    for (const item of plan) {
      updateUnit.run(item.mdRel, item.sha256, item.charCount, JSON.stringify(item.outline), ts, item.unitId)
    }

    // 存量已是 .md 的切片（M3 之后导入的）缺 char_count/heading_outline，
    // 计划的 DoD 是「全库 char_count <= 0 的行数 = 0」，所以顺手回填一次；
    // 只补空值，已有值不动 —— 保证二次运行 0 变更。
    const stale = db.prepare(`
      SELECT u.id, u.file_rel_path, r.subject_id
        FROM resource_units u JOIN resources r ON r.id = u.resource_id
       WHERE u.char_count IS NULL OR u.char_count <= 0 OR u.heading_outline IS NULL`).all()
    const backfillStmt = db.prepare(
      'UPDATE resource_units SET char_count = ?, heading_outline = ?, content_sha256 = COALESCE(NULLIF(content_sha256, \'\'), ?), updated = ? WHERE id = ?',
    )
    for (const unit of stale) {
      try {
        const body = readUnitBody(dataDir, unit)
        backfillStmt.run(
          bodyCharCount(body),
          JSON.stringify(headingOutline(body)),
          sha256hex(Buffer.from(body, 'utf8')),
          ts,
          unit.id,
        )
        report.backfill.units += 1
      } catch (error) {
        report.exceptions.push({ unitId: unit.id, rel: unit.file_rel_path, reason: `backfill skipped: ${error.message}`, level: 'warn' })
      }
    }

    // KI-3：单切片取唯一 unit 路径，多切片取 seq 最小的那条（稳定且可复算）。
    // 顺带把仍是 `.html` 的 resources 主路径一起归一化。
    const resPatch = db.prepare(`
      UPDATE resources
         SET file_rel_path = (SELECT u.file_rel_path FROM resource_units u
                               WHERE u.resource_id = resources.id ORDER BY u.seq, u.file_rel_path LIMIT 1),
             updated = ?
       WHERE (file_rel_path IS NULL OR file_rel_path = '' OR file_rel_path LIKE '%.html')
         AND EXISTS (SELECT 1 FROM resource_units u WHERE u.resource_id = resources.id)`)
    report.resources.patched = Number(resPatch.run(ts).changes ?? 0)
    // `normalized_at` 是「这份资料已归一化」的完成戳，与路径是否被改无关，
    // 所以单独补一次（列默认值是 0，NULL 和 0 都算未归一化；补过即永不再命中）。
    report.resources.normalized = Number(
      db.prepare('UPDATE resources SET normalized_at = ? WHERE normalized_at IS NULL OR normalized_at = 0').run(ts).changes ?? 0,
    )

    // KI-2：先按「卡的 unit_id → resource_units → resources.title」收敛成资料级标签，
    // 解不到的孤儿脏数据落语义哨兵值，绝不静默删除卡片。
    const converged = db.prepare(`
      UPDATE cards
         SET chap = (SELECT r.title FROM resource_units u JOIN resources r ON r.id = u.resource_id
                      WHERE u.id = cards.unit_id)
       WHERE chap = '.'
         AND unit_id IN (SELECT u.id FROM resource_units u JOIN resources r ON r.id = u.resource_id
                          WHERE r.title IS NOT NULL AND r.title <> '')`)
    report.cards.converged = Number(converged.run().changes ?? 0)
    const fallback = db.prepare("UPDATE cards SET chap = ? WHERE chap = '.'")
    report.cards.fallback = Number(fallback.run(FALLBACK_CHAP).changes ?? 0)

    db.exec('COMMIT')
  } catch (error) {
    try {
      db.exec('ROLLBACK')
    } catch { /* 已经回滚 */ }
    report.exceptions.push({ reason: `db transaction failed: ${error.message}` })
    report.asserts = collectAsserts(db, dataDir)
    report.ok = false
    report.durationMs = Date.now() - started
    finish(opts, report, started)
    return 1
  }

  // ⑤ 检索索引：阶段 3 做。
  // 计划书 §1.3 Step 5 要求迁移后重建 `search_index.db`，但 `lib/search.js` 的
  // `buildIndex()` 仍按 v5 前结构写死 `SELECT id, mtime, chars FROM doc WHERE path = ?`，
  // 而新的 `SEARCH_DDL` 是 `doc(unit_id PRIMARY KEY …)` —— 重建必然抛
  // `no such column: id`。这一支和 verify-search / verify-agent 是同一个根因，
  // 计划书把它们一起排在阶段 3「检索与 agent 适配」。
  // 因此这里只报状态、不动索引，避免在阶段 2 破坏提交原子性（Gemini 裁决 B）。
  // 需要提前重建时用 `--rebuild-index`，等 `lib/search.js` 移植完成后一条命令即可。
  report.search = { deferred: true, reason: 'lib/search.js buildIndex() still targets the pre-v5 doc(id,path) schema' }

  report.asserts = collectAsserts(db, dataDir)
  report.ok = Object.values(report.asserts).every((value) => value === true)
  report.durationMs = Date.now() - started
  report.msg = report.ok ? `migrated ${report.units.migrated} units` : 'assertions failed'
  finish(opts, report, started)
  return report.ok ? 0 : 1
}

/**
 * 全量重建 `search_index.db`。
 *
 * 旧库（v5 之前）的 `doc` 表主键是 `id/path`，连 `CREATE INDEX … ON doc(status)`
 * 都会抛 `no such column: status`，所以不能指望 `ensureSearchSchema` 就地升级；
 * 检索索引是纯派生数据，按计划书要求「生成干净的 search_index.db」：
 * 先把旧文件挪进备份目录，再从 `study.db` 全量重建。
 *
 * @returns {{ path?: string, docs?: number, grams?: number, ms?: number, quarantined?: string, error?: string }}
 */
function rebuildSearch(db, dataDir, backupDir) {
  const searchPath = join(dataDir, 'search_index.db')
  const quarantined = quarantineLegacySearch(dataDir, backupDir)
  const opened = openSearchDb(dataDir)
  try {
    const stats = buildIndex(db, opened.db, { dataDir, force: true })
    return { path: opened.path, quarantined, ...stats }
  } finally {
    opened.db.close()
  }
}

/**
 * 旧 `search_index.db` 的 `doc` 表是 `id/path` 主键的 v5 前结构，连
 * `CREATE INDEX … ON doc(status)` 都会抛 `no such column: status`，而
 * `openSearchDb()` 在抛错前已经把文件锁住了，此时直接 rename 会 `EBUSY`。
 * 所以先用只读探针看表结构，确认不兼容就先 `close()` 再隔离文件。
 *
 * @returns {string|null} 被隔离到备份目录的旧索引路径
 */
function quarantineLegacySearch(dataDir, backupDir) {
  const searchPath = join(dataDir, 'search_index.db')
  if (!existsSync(searchPath)) return null

  let compatible = true
  let probe = null
  try {
    probe = new DatabaseSync(searchPath)
    const cols = probe.prepare('PRAGMA table_info(doc)').all().map((row) => row.name)
    compatible = cols.includes('unit_id') && cols.includes('status') && cols.includes('content_sha256')
  } catch {
    compatible = false
  } finally {
    try {
      probe?.close()
    } catch { /* 已经关了 */ }
  }
  if (compatible) return null

  const archive = join(backupDir ?? join(dataDir, 'backups'), `search_index.legacy-${nowStamp()}.db`)
  mkdirSync(dirname(archive), { recursive: true })
  renameSync(searchPath, archive)
  for (const suffix of ['-wal', '-shm']) {
    rmSync(`${searchPath}${suffix}`, { force: true })
  }
  return archive
}

/** 迁移后必须成立的四条不变量（计划书 §1.3 Step 4 + §6 阶段 2 DoD）。 */
function collectAsserts(db, dataDir) {
  const one = (sql) => db.prepare(sql).get().n
  const htmlLeft = walkFiles(join(dataDir, 'vault')).filter((abs) => abs.toLowerCase().endsWith('.html')).length
  return {
    'units.file_rel_path 全部以 .md 结尾': one("SELECT COUNT(*) n FROM resource_units WHERE file_rel_path NOT LIKE '%.md'") === 0,
    'char_count 全部 > 0': one('SELECT COUNT(*) n FROM resource_units WHERE char_count IS NULL OR char_count <= 0') === 0,
    'cards.chap 无空值/哨兵残留': one("SELECT COUNT(*) n FROM cards WHERE chap IS NULL OR chap = '' OR chap = '.'") === 0,
    'resources.file_rel_path 无空值': one("SELECT COUNT(*) n FROM resources WHERE file_rel_path IS NULL OR file_rel_path = ''") === 0,
    'vault 内无 .html 残留': htmlLeft === 0,
  }
}

function finish(opts, report, started) {
  try {
    mkdirSync(dirname(opts.report), { recursive: true })
    writeFileSync(opts.report, `${JSON.stringify(report, null, 2)}\n`, 'utf8')
  } catch (error) {
    console.error(`[migrate] cannot write report ${opts.report}: ${error.message}`)
  }

  if (opts.json) {
    process.stdout.write(`${JSON.stringify(report)}\n`)
    return
  }

  console.log(`[migrate] mode=${report.mode} data=${report.dataDir}`)
  console.log(`[migrate] units: candidates=${report.units.candidates} migrated=${report.units.migrated}`)
  console.log(`[migrate] images: unique=${report.images.unique} reused=${report.images.reused} external=${report.images.external} missing=${report.images.missing} dataUri=${report.images.dataUri}`)
  console.log(`[migrate] cards: converged=${report.cards.converged} fallback=${report.cards.fallback}`)
  console.log(`[migrate] backfill(既有 .md 切片元数据): ${report.backfill.units}`)
  console.log(`[migrate] resources patched=${report.resources.patched} normalized=${report.resources.normalized} index.md rewritten=${report.indexFiles.rewritten}/${report.indexFiles.scanned}`)
  if (report.backupDir) console.log(`[migrate] backup: ${report.backupDir}`)
  if (report.search?.deferred) {
    console.log('[migrate] Index rebuild deferred to Phase 3 (lib/search.js pending)')
  } else if (report.search?.error) {
    console.log(`[migrate] search rebuild FAILED: ${report.search.error}`)
  } else if (report.search?.docs !== undefined) {
    console.log(`[migrate] search rebuild: docs=${report.search.docs} grams=${report.search.grams} ms=${report.search.ms}`)
  }
  for (const item of report.exceptions) {
    console.log(`[migrate] ${item.level === 'warn' ? 'warn' : 'ERROR'} ${item.rel ?? ''} ${item.reason}`)
  }
  console.log('[migrate] asserts:')
  for (const [name, ok] of Object.entries(report.asserts)) console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${name}`)
  console.log(`[migrate] ${report.msg} (${report.durationMs ?? Date.now() - started}ms) → ${opts.report}`)
}

const opts = parseArgs(process.argv.slice(2))
process.exitCode = run(opts)
