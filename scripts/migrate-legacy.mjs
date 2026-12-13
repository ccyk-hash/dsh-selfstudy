#!/usr/bin/env node
/**
 * M1 · 1.1 one-shot migration: legacy `study.py` data into the D-drive vault.
 *
 * Inputs
 *   legacy cards : D:/workbuddy/sutdy/tools/study/_data/study.db   (read-only)
 *   legacy HTML  : D:/workbuddy/sutdy/outputs/                     (read-only)
 *
 * Outputs (never touches the sources)
 *   <data>/study.db          cards / log kept byte-compatible for study.py,
 *                            plus the eight new plan tables
 *   <data>/search_index.db   created empty; filled in 4.2
 *   <data>/vault/<sid>/...   HTML + referenced images, one directory per subject
 *   <data>/migration-report.json
 *
 * Run `--dry-run` first: it prints the plan and writes nothing.
 *
 *   node scripts/migrate-legacy.mjs --dry-run
 *   node scripts/migrate-legacy.mjs --force
 */

import { DatabaseSync } from 'node:sqlite'
import { createHash } from 'node:crypto'
import {
  existsSync, mkdirSync, readdirSync, readFileSync, statSync, copyFileSync, writeFileSync,
} from 'node:fs'
import { join, relative, dirname, basename, extname, sep } from 'node:path'

import { openStudyDb, openSearchDb, transact, countRows } from '../lib/db.js'
// Phase 4.3 门禁：遗留迁移同样不许把归档资源、噪声正面、带问号的 note/term 塞进库。
import { checkCard, coerceKind, cardIdentity } from '../lib/card-guard.js'

// ───────────────────────────────────────────── arguments

const argv = process.argv.slice(2)
const has = (flag) => argv.includes(flag)
const valueOf = (flag, fallback) => {
  const i = argv.indexOf(flag)
  return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback
}

const SOURCE_ROOT = valueOf('--source', 'D:/workbuddy/sutdy/outputs')
const LEGACY_DB = valueOf('--db', 'D:/workbuddy/sutdy/tools/study/_data/study.db')
const DATA_DIR = valueOf('--data', 'D:/dsh/selfstudy/data')
const DRY_RUN = has('--dry-run')
const FORCE = has('--force')

// ───────────────────────────────────────────── subjects

/**
 * Old `cards.subj` value → new subject row. The five legacy values map onto
 * eight real subjects because the midterm cheat-sheet bundle is split by the
 * h2 sections of its own HTML (26 biochem / 19 organic / 26 physchem /
 * 25 physics_down), with the 4 overview cards folded into biochemistry.
 */
const SUBJECTS = [
  { id: 'biochem', name: '生物化学_上册', legacy: ['生物化学_上册', '期中_必背清单'] },
  { id: 'organic', name: '有机化学_第七版', legacy: ['有机化学_第七版', '期中_必背清单'] },
  { id: 'physchem', name: '物理化学_上册', legacy: ['物理化学_上册', '期中_必背清单'] },
  { id: 'physics_up', name: '大学物理学_上册', legacy: ['大学物理学_上册'] },
  { id: 'physics_down', name: '大学物理学_下册', legacy: ['大学物理学_下册', '期中_必背清单'] },
  { id: 'marxism', name: '马克思主义基本原理', legacy: ['马克思主义基本原理'] },
  { id: 'maogai', name: '毛泽东思想和中国特色社会主义理论体系概论', legacy: ['毛泽东思想和中国特色社会主义理论体系概论'] },
  { id: 'modern_history', name: '近代史_英国革命', legacy: ['近代史_英国革命'] },
]

const SUBJECT_BY_ID = new Map(SUBJECTS.map((s) => [s.id, s]))

/** Source directory name → subject id, for the eight real on-disk trees. */
const DIR_TO_SUBJECT = new Map(
  SUBJECTS.map((s) => [s.name, s.id]),
)

/** The four-subject bundle is one file that becomes four resources. */
const BUNDLE_DIR = '期中_必背清单'
const BUNDLE_FILE = '期中必背重点清单_四科.html'

/**
 * h2 title fragment → subject id, for cards cut out of the bundle.
 * Order matters: the first containing match wins.
 */
const BUNDLE_SECTIONS = [
  ['生物化学（上）', 'biochem'],
  ['有机化学（第 1–3 章）', 'organic'],
  ['物理化学（上）', 'physchem'],
  ['大学物理（下册', 'physics_down'],
]

// ───────────────────────────────────────────── file classification

/** Documents that are试卷/习题 rather than讲义. */
const EXAM_MARKERS = [
  '模拟卷', '专练', '专项练习卷', '专项训练', '分项专练', '习题详解', '习题全解',
  '习题解答', '习题集', '自测题', '自测版', '题型专练', '以题代练', '期中习题',
  '作业38', '选择题专练', '计算自测', 'exam_types',
]

/**
 * 批次底稿 / 拆分中间产物 — superseded drafts that stay readable but must never
 * be treated as canonical teaching material.
 */
function isDraft(relPath) {
  const name = basename(relPath)
  const dir = dirname(relPath).split(/[\\/]/)
  if (/^p\d+\.html$/i.test(name)) return true          // 分页底稿 p0..pN
  if (name.startsWith('_')) return true                 // _body_/_quiz_/_front/_merged_body
  if (/批次\d+/.test(name)) return true                 // 第N章_批次M
  if (dir.includes('src')) return true                  // 合集拆分源文件
  return false
}

function classify(relPath) {
  const name = basename(relPath)
  const lower = name.toLowerCase()
  const exam = EXAM_MARKERS.some((m) => name.includes(m)) || lower.includes('exam_types')
  return {
    docRole: exam ? 'exam_sample' : 'notes',
    status: isDraft(relPath) ? 'archived' : 'canonical',
  }
}

/** Extensions copied alongside the HTML so figures keep rendering. */
const ASSET_EXT = new Set(['.png', '.jpg', '.jpeg', '.svg', '.webp', '.gif'])

const sha256 = (buf) => createHash('sha256').update(buf).digest('hex')
const shortId = (prefix, key) => `${prefix}_${createHash('sha1').update(key).digest('hex').slice(0, 12)}`

// ───────────────────────────────────────────── filesystem walk

/** Every file under `root`, as POSIX-style paths relative to `root`. */
function walk(root) {
  const out = []
  const stack = ['']
  while (stack.length) {
    const rel = stack.pop()
    const abs = rel ? join(root, rel) : root
    for (const entry of readdirSync(abs, { withFileTypes: true })) {
      const childRel = rel ? `${rel}/${entry.name}` : entry.name
      if (entry.isDirectory()) stack.push(childRel)
      else if (entry.isFile()) out.push(childRel)
    }
  }
  return out.sort()
}

// ───────────────────────────────────────────── resource plan

/**
 * Build the list of resources to register, and the asset copies each needs.
 * @returns {{ resources: any[], copies: { from: string, to: string }[] }}
 */
function planResources() {
  const files = walk(SOURCE_ROOT)
  const resources = []
  const copies = []
  const copyKeys = new Set()
  const vaultDirs = new Set()

  const seen = (from, to) => {
    if (copyKeys.has(to)) return
    copyKeys.add(to)
    copies.push({ from, to })
  }

  /**
   * Register one HTML as a resource of `subjectId`.
   *
   * Vault layout: `vault/<subject_id>/<doc_role>/<原目录>/<文件名>`. Keeping the
   * original directory chain means two same-named files from different chapters
   * cannot collide, and the HTML's relative `images/…` references keep resolving
   * without a rewrite pass.
   */
  const addResource = (subjectId, relPath, innerDir, title, origin) => {
    const absHtml = join(SOURCE_ROOT, relPath)
    const bytes = readFileSync(absHtml)
    const { docRole, status } = origin.bundle
      ? { docRole: 'notes', status: 'canonical' }
      : classify(relPath)
    const vaultRelDir = innerDir ? `${docRole}/${innerDir}` : docRole
    const id = shortId('res', `${subjectId}|${vaultRelDir}/${basename(relPath)}`)
    resources.push({
      id, subjectId, docRole, status, title,
      sourceFormat: 'html',
      sourcePath: absHtml.replaceAll('\\', '/'),
      fileHash: sha256(bytes),
      fileSize: bytes.length,
      vaultRelDir,
      createdAt: Math.floor(Date.now() / 1000),
    })
    const destDir = join(DATA_DIR, 'vault', subjectId, vaultRelDir)
    seen(absHtml, join(destDir, basename(relPath)))
    // Figures sit in a sibling `images/` (or `src/images/`) directory; mirror the
    // whole subtree of assets next to the document it belongs to.
    for (const f of files) {
      if (!f.startsWith(`${dirname(relPath)}/`)) continue
      if (!ASSET_EXT.has(extname(f).toLowerCase())) continue
      seen(join(SOURCE_ROOT, f), join(destDir, relative(dirname(relPath), f)))
    }
    vaultDirs.add(destDir)
  }

  for (const rel of files) {
    const ext = extname(rel).toLowerCase()
    const parts = rel.split('/')
    const top = parts[0]

    // The top-level调研报告 is not course material.
    if (parts.length === 1) continue
    if (top === BUNDLE_DIR) continue // handled below
    if (ext !== '.html') continue

    const subjectId = DIR_TO_SUBJECT.get(top)
    if (!subjectId) continue

    const innerDir = parts.slice(1, -1).join('/')
    const stem = basename(rel, extname(rel))
    const title = innerDir ? `${innerDir} · ${stem}` : stem
    addResource(subjectId, rel, innerDir, title, {})
  }

  // One bundle file → one resource per participating subject (4 copies).
  const bundleRel = `${BUNDLE_DIR}/${BUNDLE_FILE}`
  if (existsSync(join(SOURCE_ROOT, bundleRel))) {
    for (const subjectId of ['biochem', 'organic', 'physchem', 'physics_down']) {
      addResource(subjectId, bundleRel, '', `期中必背重点清单（四科）· ${SUBJECT_BY_ID.get(subjectId).name}`, {
        bundle: true,
      })
    }
  }

  return { resources, copies, vaultDirs: [...vaultDirs] }
}

// ───────────────────────────────────────────── legacy cards

/**
 * Read the 916 legacy cards and decide, per card, which subject it belongs to.
 * @returns {{ id: string, subj: string, chap: string, src: string, kind: string,
 *             front: string, back: string, tag: string, extra: string,
 *             subjectId: string, difficulty: string, tags: string }[]}
 */
function readLegacyCards() {
  if (!existsSync(LEGACY_DB)) throw new Error(`legacy database not found: ${LEGACY_DB}`)
  const legacy = new DatabaseSync(LEGACY_DB, { readOnly: true })
  try {
    const rows = legacy.prepare(
      'SELECT id, subj, chap, src, kind, front, back, tag, extra FROM cards ORDER BY rowid',
    ).all()
    const bundleText = bundleSectionBodies()
    return rows.map((row) => {
      const subjectId = resolveSubject(row, bundleText)
      const tag = row.tag ?? ''
      const stars = /^★{1,3}$/.test(tag) ? String(tag.length) : ''
      const tags = stars ? '' : normalizeTags(tag)
      return {
        id: row.id,
        subj: row.subj ?? '',
        chap: row.chap ?? '',
        src: row.src ?? '',
        kind: row.kind ?? '',
        front: row.front ?? '',
        back: row.back ?? '',
        tag,
        extra: row.extra ?? '',
        subjectId,
        difficulty: stars,
        tags,
      }
    })
  } finally {
    legacy.close()
  }
}

/** Split the bundle HTML by `<h2>` so cards can be attributed to a section. */
function bundleSectionBodies() {
  const p = join(SOURCE_ROOT, BUNDLE_DIR, BUNDLE_FILE)
  if (!existsSync(p)) return []
  const html = readFileSync(p, 'utf8')
  const sections = []
  const re = /<h2[^>]*>([\s\S]*?)<\/h2>/g
  let m
  const heads = []
  while ((m = re.exec(html))) heads.push({ title: stripTags(m[1]), at: m.index })
  for (let i = 0; i < heads.length; i++) {
    const end = i + 1 < heads.length ? heads[i + 1].at : html.length
    sections.push({ title: heads[i].title, body: stripTags(html.slice(heads[i].at, end)) })
  }
  return sections
}

const stripTags = (s) => s.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ')

/**
 * Which subject owns this card.
 *
 * Everything comes straight from the legacy `subj` value except the bundle,
 * which is split by the h2 section its front/back text appears in.
 */
function resolveSubject(row, sections) {
  if (row.subj !== BUNDLE_DIR) {
    const found = SUBJECTS.find((s) => s.name === row.subj)
    if (!found) throw new Error(`unknown legacy subject: ${row.subj}`)
    return found.id
  }
  const needle = String(row.front ?? '').split('\n')[0].slice(0, 12)
  const backNeedle = String(row.back ?? '').slice(0, 12)
  for (const section of sections) {
    const hit = (needle && section.body.includes(needle)) || (backNeedle && section.body.includes(backNeedle))
    if (!hit) continue
    const mapped = BUNDLE_SECTIONS.find(([fragment]) => section.title.includes(fragment))
    if (mapped) return mapped[1]
    return 'biochem' // 「一、总览」等无学科归属的章节归生化
  }
  return 'biochem'
}

/**
 * `tag` cleanup. Legacy tags mix a star rating with free-form topic words:
 * pure `★/★★/★★★` becomes `difficulty`, everything else is split on `·`,
 * de-duplicated and joined by `|`.
 */
function normalizeTags(tag) {
  if (!tag) return ''
  const parts = tag.split(/[·、,;，；|/]+/).map((s) => s.trim()).filter(Boolean)
  return [...new Set(parts)].join('|')
}

// ───────────────────────────────────────────── main

function main() {
  const t0 = Date.now()
  const { resources, copies, vaultDirs } = planResources()
  const cards = readLegacyCards()

  const bySubject = {}
  for (const r of resources) {
    const b = (bySubject[r.subjectId] ??= { total: 0, canonical: 0, archived: 0, notes: 0, exam_sample: 0 })
    b.total++
    b[r.status]++
    b[r.docRole]++
  }
  const cardBySubject = {}
  for (const c of cards) cardBySubject[c.subjectId] = (cardBySubject[c.subjectId] ?? 0) + 1

  const plan = {
    sourceRoot: SOURCE_ROOT,
    legacyDb: LEGACY_DB,
    dataDir: DATA_DIR,
    resources: resources.length,
    copies: copies.length,
    cards: cards.length,
    bySubject,
    cardBySubject,
  }

  if (DRY_RUN) {
    console.log(JSON.stringify(plan, null, 2))
    const unmatched = cards.filter((c) => !c.subjectId)
    console.log(`dry-run: ${resources.length} resources, ${copies.length} files, ` +
      `${cards.length} cards, ${unmatched.length} unassigned`)
    return
  }

  // ── open target databases
  const { db, path: dbPath, addedColumns } = openStudyDb(DATA_DIR)
  const search = openSearchDb(DATA_DIR)

  try {
    const existing = countRows(db, 'cards')
    if (existing > 0 && !FORCE) {
      throw new Error(
        `${dbPath} already holds ${existing} cards — pass --force to wipe and re-import`,
      )
    }

    // ── copy the vault first so a failed copy leaves an empty database, never a half one
    for (const dir of vaultDirs) mkdirSync(dir, { recursive: true })
    let copied = 0
    for (const { from, to } of copies) {
      mkdirSync(dirname(to), { recursive: true })
      copyFileSync(from, to)
      copied++
    }

    const now = Date.now() / 1000

    transact(db, () => {
      db.exec('DELETE FROM resource_units')
      db.exec('DELETE FROM resources')
      db.exec('DELETE FROM subjects')
      db.exec('DELETE FROM cards')

      const insSubject = db.prepare(
        'INSERT INTO subjects(id, name, term, study_phase, status, created) VALUES(?,?,?,?,?,?)',
      )
      for (const s of SUBJECTS) insSubject.run(s.id, s.name, '', 'normal', 'active', now)

      const insResource = db.prepare(`INSERT INTO resources(
        id, subject_id, doc_role, title, source_format, source_path, file_hash, file_size,
        page_offset, vault_rel_dir, status, version, supersedes_id, created, updated)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      const insUnit = db.prepare(`INSERT INTO resource_units(
        id, resource_id, seq, unit_type, title, file_rel_path, page_start, page_end,
        content_sha256, updated) VALUES(?,?,?,?,?,?,?,?,?,?)`)

      for (const r of resources) {
        insResource.run(
          r.id, r.subjectId, r.docRole, r.title, r.sourceFormat, r.sourcePath,
          r.fileHash, r.fileSize, 0, r.vaultRelDir, r.status, 1, null, r.createdAt, r.createdAt,
        )
        insUnit.run(
          shortId('unit', `${r.id}|1`), r.id, 1,
          r.docRole === 'exam_sample' ? 'exam_paper' : 'chapter',
          r.title, `${r.vaultRelDir}/${basename(r.sourcePath)}`,
          null, null, r.fileHash, r.createdAt,
        )
      }

      // source_path + subject → resource, for card attribution
      const resKey = new Map()
      for (const r of resources) resKey.set(`${r.subjectId}|${r.sourcePath}`, r)
      const unitOf = new Map()
      for (const row of db.prepare('SELECT id, resource_id FROM resource_units').all()) {
        unitOf.set(row.resource_id, row.id)
      }

      const insCard = db.prepare(`INSERT INTO cards(
        id, subj, chap, src, kind, front, back, tag, extra,
        s, d, reps, lapses, state, last, due, last_grade,
        subject_id, resource_id, unit_id, difficulty, tags, audit)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)

      let attributed = 0
      let orphan = 0
      let archivedSkipped = 0
      let dedupSkipped = 0
      let rejected = 0
      const seenIdentity = new Set()
      for (const c of cards) {
        const srcAbs = c.src ? join(SOURCE_ROOT, c.src).replaceAll('\\', '/') : ''
        const res = srcAbs ? resKey.get(`${c.subjectId}|${srcAbs}`) : undefined
        // 门禁①：已归档资源的卡不再进库。
        if (res && res.status === 'archived') { archivedSkipped++; continue }
        // 门禁②：完全重复（学科 + 正面 + 背面）只留第一张。
        const ident = cardIdentity(c.subjectId ?? c.subj, c.front, c.back)
        if (seenIdentity.has(ident)) { dedupSkipped++; continue }
        seenIdentity.add(ident)
        if (res) attributed++
        else orphan++
        // 门禁③④：噪声正面 / 过短 / 带问号却标成 term·note。
        const verdict = checkCard({ front: c.front, back: c.back, kind: c.kind, enforceLength: true })
        const audit = verdict.ok ? 'pending' : 'rejected'
        if (!verdict.ok) rejected++
        insCard.run(
          c.id, c.subj, c.chap, c.src, coerceKind(c.front, c.kind), c.front, c.back, c.tag, c.extra,
          0, 0, 0, 0, 0, 0, 0, 0,
          c.subjectId, res ? res.id : '', res ? unitOf.get(res.id) ?? '' : '', c.difficulty, c.tags, audit,
        )
      }

      // ── assertions that gate the phase, checked inside the transaction
      const total = countRows(db, 'cards')
      const pending = db.prepare("SELECT COUNT(*) n FROM cards WHERE audit='pending'").get().n
      const rejectedRows = db.prepare("SELECT COUNT(*) n FROM cards WHERE audit='rejected'").get().n
      const badSubject = db.prepare(
        'SELECT COUNT(*) n FROM cards c LEFT JOIN subjects s ON s.id = c.subject_id WHERE s.id IS NULL',
      ).get().n
      const migrated = cards.length - archivedSkipped - dedupSkipped
      if (total !== migrated) throw new Error(`card count mismatch: ${total} != ${migrated}`)
      if (Number(pending) + Number(rejectedRows) !== migrated) {
        throw new Error(`audit mismatch: ${pending}+${rejectedRows} != ${migrated}`)
      }
      if (Number(badSubject) !== 0) throw new Error(`${badSubject} cards point at unknown subjects`)

      plan.assertions = {
        cardsTotal: Number(total),
        auditPending: Number(pending),
        auditRejected: Number(rejectedRows),
        cardsSkippedArchived: archivedSkipped,
        cardsSkippedDuplicate: dedupSkipped,
        subjectOrphans: Number(badSubject),
        cardsWithResource: attributed,
        cardsWithoutResource: orphan,
        subjects: countRows(db, 'subjects'),
        resources: countRows(db, 'resources'),
        units: countRows(db, 'resource_units'),
        vaultFiles: copied,
        addedColumns,
      }
    })

    writeFileSync(join(DATA_DIR, 'migration-report.json'), JSON.stringify(plan, null, 2), 'utf8')
    plan.durationMs = Date.now() - t0
    console.log(JSON.stringify(plan.assertions, null, 2))
    console.log(`\nwrote ${dbPath} (+ search_index.db) in ${plan.durationMs} ms`)
  } finally {
    search.db.close()
    db.close()
  }
}

main()
