/**
 * Storage layer for dsh-selfstudy.
 *
 * Two databases live side by side under `<dataDir>`:
 *
 * - `study.db` — the ledger. Schema for the ten tables is pinned by the plan
 *   (§2.2). `cards` and `log` are *shared* with the legacy `study.py` CLI, so
 *   their column order is frozen: `study.py` performs `SELECT *` and
 *   `INSERT INTO log VALUES(?,?,?,?,?,?)`, which both break the moment a column
 *   is inserted rather than appended. New fields therefore arrive through
 *   `ALTER TABLE ... ADD COLUMN` only.
 * - `search_index.db` — rebuildable derived state (bigram postings). Losing it
 *   costs a reindex, never data.
 *
 * One connection per database per process, WAL, `busy_timeout=5000`: the DSH
 * host and an external `python study.py stats` may read the same file at once.
 */

import { DatabaseSync } from 'node:sqlite'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'

import { ensureDailyBackup } from './backup.js'

export const STUDY_DB_FILE = 'study.db'
export const SEARCH_DB_FILE = 'search_index.db'

/**
 * Frozen legacy shape of `cards`. `study.py` reads `s/d/state/reps/lapses/
 * last/due/last_grade` by name and inserts the first ten by name, so every one
 * of these has to exist with exactly this spelling.
 */
const CARDS_LEGACY_DDL = `CREATE TABLE IF NOT EXISTS cards(
  id TEXT PRIMARY KEY, subj TEXT, chap TEXT, src TEXT, kind TEXT,
  front TEXT, back TEXT, tag TEXT, extra TEXT,
  s REAL DEFAULT 0, d REAL DEFAULT 0, reps INT DEFAULT 0, lapses INT DEFAULT 0,
  state INT DEFAULT 0, last REAL DEFAULT 0, due REAL DEFAULT 0, last_grade INT DEFAULT 0)`

/** Columns appended for the v16 schema; order matches the plan. */
const CARDS_EXTRA_COLUMNS = [
  ['subject_id', "TEXT DEFAULT ''"],
  ['resource_id', "TEXT DEFAULT ''"],
  ['unit_id', "TEXT DEFAULT ''"],
  ['difficulty', "TEXT DEFAULT ''"],
  ['tags', "TEXT DEFAULT ''"],
  ['audit', "TEXT DEFAULT 'pending'"],
  // v17：卡片归属到的课时。存量卡片一律留空，由出卡请求写入（见 lib/course.js）。
  ['lesson_id', "TEXT DEFAULT ''"],
]

/**
 * 教材 Markdown 归一化的库版本号。
 *
 * v17 = 「全量 Markdown 切片 + `media_assets` 资产池 + `char_count`/`heading_outline`
 * 缓存 + `cards.lesson_id` + `search_index.doc` 1:1 绑定 `unit_id`」。
 * 迁移脚本用 `PRAGMA user_version` 判断是否已经跑过，所以这个数字只增不减。
 */
export const SCHEMA_VERSION = 17

/** `resources` 上后加的列（主路径 KI-3 与归一化状态）。 */
const RESOURCES_EXTRA_COLUMNS = [
  ['file_rel_path', "TEXT DEFAULT ''"],
  ['normalized_at', 'REAL DEFAULT 0'],
  // 考纲 v2 章归属（M5.1 Q4）：用户/自动给资料指定章，取值 `''` | `chNN` | `appendix` | `multi`。
  // 不加表级 CHECK，靠应用层校验——SQLite 改不了 CHECK，加约束等于整表重建。
  ['chapter_hint', "TEXT DEFAULT ''"],
  ['chapter_hint_source', "TEXT DEFAULT ''"],
]

/** `resource_units` 上后加的列（正文长度与二级/三级标题缓存）。 */
const UNITS_EXTRA_COLUMNS = [
  ['char_count', 'INTEGER DEFAULT 0'],
  ['heading_outline', "TEXT DEFAULT '[]'"],
]

/**
 * Frozen legacy shape of `log`. Positional insert in `study.py:501` and
 * `study.py:731` means no column may ever be added here.
 */
const LOG_LEGACY_DDL = `CREATE TABLE IF NOT EXISTS log(
  ts REAL, card TEXT, grade INT, s REAL, d REAL, interval REAL)`

/** The ten plan tables (cards/log handled separately because of the ALTERs). */
const PLAN_DDL = `
CREATE TABLE IF NOT EXISTS subjects (
  id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, term TEXT DEFAULT '',
  study_phase TEXT DEFAULT 'normal' CHECK(study_phase IN ('normal','midterm','final')),
  status TEXT DEFAULT 'active' CHECK(status IN ('active','archived')), created REAL
);

CREATE TABLE IF NOT EXISTS resources (
  id TEXT PRIMARY KEY, subject_id TEXT NOT NULL REFERENCES subjects(id),
  doc_role TEXT NOT NULL CHECK(doc_role IN ('textbook','slides','notes','exam_sample')),
  title TEXT NOT NULL,
  source_format TEXT NOT NULL CHECK(source_format IN ('pdf_mineru','pdf_text','mineru_zip','html','md','docx')),
  source_path TEXT, file_hash TEXT, file_size INTEGER DEFAULT 0, page_offset INTEGER DEFAULT 0,
  vault_rel_dir TEXT NOT NULL,
  status TEXT DEFAULT 'canonical' CHECK(status IN ('canonical','supplement','archived')),
  version INTEGER DEFAULT 1, supersedes_id TEXT, created REAL, updated REAL
);
CREATE INDEX IF NOT EXISTS idx_res_sub_role ON resources(subject_id, doc_role, status);
CREATE INDEX IF NOT EXISTS idx_res_hash     ON resources(file_hash);

CREATE TABLE IF NOT EXISTS resource_units (
  id TEXT PRIMARY KEY, resource_id TEXT NOT NULL REFERENCES resources(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL, unit_type TEXT NOT NULL CHECK(unit_type IN ('chapter','slide_deck','section','exam_paper')),
  title TEXT NOT NULL, file_rel_path TEXT NOT NULL, page_start INTEGER, page_end INTEGER,
  content_sha256 TEXT, updated REAL
);
CREATE INDEX IF NOT EXISTS idx_units_res ON resource_units(resource_id, seq);

CREATE TABLE IF NOT EXISTS topic_weights (
  id TEXT PRIMARY KEY, subject_id TEXT NOT NULL REFERENCES subjects(id),
  phase TEXT NOT NULL CHECK(phase IN ('normal','midterm','final')),
  unit_id TEXT, topic_name TEXT NOT NULL,
  weight INTEGER NOT NULL DEFAULT 2 CHECK(weight BETWEEN 0 AND 3),
  source_type TEXT NOT NULL CHECK(source_type IN ('ppt_extracted','manual')), updated REAL
);
CREATE INDEX IF NOT EXISTS idx_weights_sub_phase ON topic_weights(subject_id, phase);

CREATE TABLE IF NOT EXISTS review_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT, card_id TEXT NOT NULL, grade INTEGER NOT NULL, elapsed_ms INTEGER,
  before_s REAL, after_s REAL, before_d REAL, after_d REAL, ts REAL NOT NULL, undone INTEGER DEFAULT 0
);

CREATE TABLE IF NOT EXISTS mistakes (
  id TEXT PRIMARY KEY, subject_id TEXT NOT NULL REFERENCES subjects(id), chap TEXT DEFAULT '.',
  resource_id TEXT, unit_id TEXT, stem TEXT NOT NULL, wrong_answer TEXT, correct TEXT,
  err_type TEXT NOT NULL CHECK(err_type IN ('知识缺口','记忆错误','计算失误','审题失误')),
  card_id TEXT, ai_note TEXT, created REAL, updated REAL
);
CREATE INDEX IF NOT EXISTS idx_mistakes_sub ON mistakes(subject_id, chap);

CREATE TABLE IF NOT EXISTS study_courses (
  id TEXT PRIMARY KEY, subject_id TEXT NOT NULL REFERENCES subjects(id), title TEXT NOT NULL,
  source_type TEXT NOT NULL CHECK(source_type IN ('topic','resource')),
  resource_id TEXT REFERENCES resources(id),
  depth TEXT DEFAULT 'standard' CHECK(depth IN ('simple','standard','deep')),
  syllabus_json TEXT NOT NULL, created REAL, updated REAL
);
CREATE INDEX IF NOT EXISTS idx_courses_sub ON study_courses(subject_id);

CREATE TABLE IF NOT EXISTS study_lessons (
  id TEXT PRIMARY KEY, course_id TEXT NOT NULL, seq INTEGER NOT NULL,
  unit_id TEXT, title TEXT NOT NULL, content_md TEXT, source_pages TEXT,
  questions_json TEXT DEFAULT '[]', feynman_note TEXT,
  mastery_level INTEGER DEFAULT 0 CHECK(mastery_level BETWEEN 0 AND 5),
  status TEXT DEFAULT 'pending' CHECK(status IN ('pending','learning','completed')), updated REAL
);
CREATE INDEX IF NOT EXISTS idx_lessons_course ON study_lessons(course_id, seq);

CREATE TABLE IF NOT EXISTS study_exams (
  id TEXT PRIMARY KEY, subject_id TEXT NOT NULL REFERENCES subjects(id), title TEXT NOT NULL,
  scope_json TEXT NOT NULL, sample_resource_id TEXT REFERENCES resources(id),
  blueprint_json TEXT NOT NULL, paper_md TEXT, answer_md TEXT, created REAL
);
CREATE INDEX IF NOT EXISTS idx_exams_sub ON study_exams(subject_id);
`

/**
 * Auxiliary table, **not** one of the plan's ten.
 *
 * `u` (undo) has to restore a card to its exact pre-review state, and
 * `review_log`'s columns are pinned by the plan — `before_s`/`before_d` are not
 * enough, because `state` is genuinely ambiguous: a card that lands in
 * `state=1` after `grade=1` may have come from `state=1` (still learning) or
 * `state=2` (review, lapsed). `reps`/`lapses`/`due`/`last` are likewise not
 * recoverable. So the full snapshot lives here, keyed by `review_log.id`.
 *
 * This is a deliberate extension, recorded in `docs/ENV-NOTES.md` (ENV-005).
 */
const REVIEW_SNAPSHOT_DDL = `
CREATE TABLE IF NOT EXISTS review_snapshot (
  review_id INTEGER PRIMARY KEY, before_json TEXT NOT NULL
);
`

/**
 * 教材资产池：正文图片按内容寻址存储。
 *
 * `rel_path` 恒为 `<vault>/<subject_id>/assets/<sha256>.<ext>`，正文以相对
 * 路径引用它（见 `lib/md-normalizer.js` 的 `assetRef`）。图片落盘前先算
 * sha256，同一张图在同一学科内只存一份，`ref_count` 记录被多少切片引用；
 * 切片被删除或重编译时调用 `decrementMediaAsset`，归零才真正删盘。
 */
const MEDIA_ASSETS_DDL = `
CREATE TABLE IF NOT EXISTS media_assets (
  sha256 TEXT PRIMARY KEY,
  subject_id TEXT NOT NULL REFERENCES subjects(id),
  rel_path TEXT NOT NULL,
  mime_type TEXT DEFAULT 'image/png',
  byte_size INTEGER DEFAULT 0,
  source_type TEXT NOT NULL CHECK(source_type IN ('mineru_crop','html_img','user_paste')),
  ref_count INTEGER DEFAULT 1,
  created REAL
);
CREATE INDEX IF NOT EXISTS idx_assets_sub ON media_assets(subject_id);
`

/**
 * Rebuildable half.
 *
 * v17 起 `doc` 与 `resource_units` **一对一**：主键就是 `unit_id`，不再有独立
 * 自增 id，也没有 `path`/`mtime`（切片位置与修改时间以 `study.db` 为准）。
 * 旧版 `doc(id, path, ...)` 与新版列不兼容，`ensureSearchSchema` 会整表重建。
 */
const SEARCH_DDL = `
CREATE TABLE IF NOT EXISTS doc(
  unit_id TEXT PRIMARY KEY, subject_id TEXT NOT NULL, resource_id TEXT NOT NULL,
  doc_role TEXT NOT NULL, status TEXT NOT NULL, title TEXT NOT NULL,
  content_sha256 TEXT NOT NULL, body_plain TEXT NOT NULL, updated REAL);
CREATE INDEX IF NOT EXISTS idx_doc_sub_status ON doc(subject_id, status);
CREATE TABLE IF NOT EXISTS post(g TEXT NOT NULL, doc TEXT NOT NULL, tf INT NOT NULL);
CREATE INDEX IF NOT EXISTS idx_post_g ON post(g);
CREATE INDEX IF NOT EXISTS idx_post_doc ON post(doc);
`

/**
 * Apply the pragmas every connection here shares.
 * @param {DatabaseSync} db
 */
function tune(db) {
  db.exec('PRAGMA journal_mode=WAL')
  db.exec('PRAGMA busy_timeout=5000')
  db.exec('PRAGMA synchronous=NORMAL')
  db.exec('PRAGMA foreign_keys=ON')
}

/**
 * Add the v16 columns to `cards` when an older database predates them.
 *
 * A fresh database is created with the legacy shape first so that migration and
 * first boot walk the same path — there is only one code path that produces the
 * final table.
 * @param {DatabaseSync} db
 * @returns {string[]} names of the columns this call had to add.
 */
function ensureCardColumns(db) {
  const present = new Set(db.prepare('PRAGMA table_info(cards)').all().map((r) => r.name))
  const added = []
  for (const [name, decl] of CARDS_EXTRA_COLUMNS) {
    if (present.has(name)) continue
    db.exec(`ALTER TABLE cards ADD COLUMN ${name} ${decl}`)
    added.push(name)
  }
  db.exec('CREATE INDEX IF NOT EXISTS idx_cards_sub_due ON cards(subject_id, audit, due)')
  return added
}

/**
 * 补上 v17 的两处尾部列，并建立归一化后新增的检索索引。
 *
 * 与 `ensureCardColumns` 同一套路：新库也先按旧形状建表，再走 ALTER，这样
 * 「首次建库」和「老库升级」永远执行同一段代码，不会出现两套表结构。
 * @param {DatabaseSync} db
 * @returns {{ addedResources: string[], addedUnits: string[] }}
 */
function ensureStudyColumns(db) {
  const add = (table, columns) => {
    const present = new Set(db.prepare(`PRAGMA table_info(${table})`).all().map((r) => r.name))
    const added = []
    for (const [name, decl] of columns) {
      if (present.has(name)) continue
      db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${decl}`)
      added.push(name)
    }
    return added
  }
  const addedResources = add('resources', RESOURCES_EXTRA_COLUMNS)
  const addedUnits = add('resource_units', UNITS_EXTRA_COLUMNS)
  // 切片正文哈希：迁移/复算时按 sha 找同一份内容，避免重复编译。
  db.exec('CREATE INDEX IF NOT EXISTS idx_units_sha ON resource_units(content_sha256)')
  // 出卡按切片反查（lesson_id 回填与审计都要走这条路）。
  db.exec('CREATE INDEX IF NOT EXISTS idx_cards_unit ON cards(unit_id)')
  return { addedResources, addedUnits }
}

/**
 * 考纲 v2（S1.1）：`topic_weights` 的三列扩展 + `source_type` 取值放宽。
 *
 * SQLite 改不了 CHECK 约束，只能整表重建。四步走：建新表 → 抄旧行 → 删旧表 →
 * 改名并重建索引；整段包在 `BEGIN IMMEDIATE` 里，中途失败不留「一半新一半旧」
 * 的库。幂等靠 `PRAGMA table_info` 探测 `evidence_json`：这一列在就说明重建
 * 跑过了，直接返回，重复开库不会动数据。
 */
const TOPIC_WEIGHTS_V2_DDL = `CREATE TABLE IF NOT EXISTS topic_weights_v2(
  id TEXT PRIMARY KEY, subject_id TEXT NOT NULL REFERENCES subjects(id),
  phase TEXT NOT NULL CHECK(phase IN ('normal','midterm','final')),
  unit_id TEXT, topic_name TEXT NOT NULL,
  weight INTEGER NOT NULL DEFAULT 2 CHECK(weight BETWEEN 0 AND 3),
  source_type TEXT NOT NULL CHECK(source_type IN ('ppt_extracted','multi_extracted','exam_mapped','manual')),
  updated REAL,
  evidence_json TEXT DEFAULT '{}',
  exam_score REAL DEFAULT 0,
  locked INTEGER DEFAULT 0
)`

/**
 * @param {DatabaseSync} db
 * @returns {{ migrated: boolean, rows: number, rowsBefore?: number }}
 */
function ensureTopicWeightSchema(db) {
  const present = new Set(db.prepare('PRAGMA table_info(topic_weights)').all().map((r) => r.name))
  if (present.has('evidence_json')) {
    // 上次重建若崩在 DROP 与 RENAME 之间，残留的临时表要清掉，否则它会一直占名。
    db.exec('DROP TABLE IF EXISTS topic_weights_v2')
    return { migrated: false, rows: countRows(db, 'topic_weights') }
  }

  const rowsBefore = countRows(db, 'topic_weights')
  transact(db, () => {
    db.exec('DROP TABLE IF EXISTS topic_weights_v2')
    db.exec(TOPIC_WEIGHTS_V2_DDL)
    db.exec(`INSERT INTO topic_weights_v2
        (id, subject_id, phase, unit_id, topic_name, weight, source_type, updated)
      SELECT id, subject_id, phase, unit_id, topic_name, weight, source_type, updated
        FROM topic_weights`)
    db.exec('DROP TABLE topic_weights')
    db.exec('ALTER TABLE topic_weights_v2 RENAME TO topic_weights')
    // `DROP TABLE` 会连索引一起带走，所以必须在这之后重建。
    db.exec('CREATE INDEX IF NOT EXISTS idx_weights_sub_phase ON topic_weights(subject_id, phase)')
  })

  const rows = countRows(db, 'topic_weights')
  if (rows !== rowsBefore) {
    throw new Error(`topic_weights rebuild lost rows: ${rowsBefore} -> ${rows}`)
  }
  return { migrated: true, rows, rowsBefore }
}

/**
 * 若 `doc` 还是 v16 的自增 id / path 形状，整表重建。
 *
 * 索引库是可重建的一侧（`search.js` 的 `rebuild` 会全量灌库），所以这里
 * 直接 DROP 而不是逐列迁移——少一套需要长期维护的兼容分支。
 * @param {DatabaseSync} db
 * @returns {boolean} 是否发生了重建
 */
function ensureSearchSchema(db) {
  const columns = db.prepare('PRAGMA table_info(doc)').all().map((r) => r.name)
  if (columns.includes('unit_id')) return false
  db.exec('DROP TABLE IF EXISTS post')
  db.exec('DROP TABLE IF EXISTS doc')
  db.exec(SEARCH_DDL)
  return true
}

/**
 * 记住 / 累加一张图片的引用。
 *
 * @param {DatabaseSync} db
 * @param {{sha256: string, subjectId: string, relPath: string, mimeType?: string,
 *          byteSize?: number, sourceType: string, now?: number}} asset
 * @returns {{ created: boolean, refCount: number }}
 */
/**
 * 出卡时决定 `cards.lesson_id` 该写谁（v17 契约）。
 *
 * 规则来自一次明确的架构裁决：**先按卡片自身的 `unit_id` 反查所属课节**，
 * 反查不到（该单元还没被排进任何课节）再回退到「当前发起出卡请求的课节」。
 * 两者都没有就写空串——存量卡不回填，宁可留空也不要臆测出一个错的归属。
 *
 * @param {any} db
 * @param {string} unitId - 卡片所属切片；空串表示这张卡没挂切片
 * @param {string} [fallback] - 当前出卡请求的课节 id
 * @returns {string}
 */
export function resolveLessonId(db, unitId, fallback = '') {
  const uid = String(unitId ?? '')
  if (uid !== '') {
    const row = db.prepare('SELECT id FROM study_lessons WHERE unit_id = ? ORDER BY seq LIMIT 1').get(uid)
    if (row?.id) return String(row.id)
  }
  return String(fallback ?? '')
}

export function upsertMediaAsset(db, asset) {
  const now = asset.now ?? Date.now() / 1000
  const existing = db.prepare('SELECT ref_count FROM media_assets WHERE sha256 = ?').get(asset.sha256)
  if (existing) {
    db.prepare('UPDATE media_assets SET ref_count = ref_count + 1 WHERE sha256 = ?').run(asset.sha256)
    return { created: false, refCount: Number(existing.ref_count) + 1 }
  }
  db.prepare(
    `INSERT INTO media_assets (sha256, subject_id, rel_path, mime_type, byte_size, source_type, ref_count, created)
     VALUES (?, ?, ?, ?, ?, ?, 1, ?)`,
  ).run(
    asset.sha256,
    asset.subjectId,
    asset.relPath,
    asset.mimeType ?? 'image/png',
    asset.byteSize ?? 0,
    asset.sourceType,
    now,
  )
  return { created: true, refCount: 1 }
}

/**
 * 释放一次图片引用，归零时才真的删盘（由调用方按返回值删）。
 * @param {DatabaseSync} db
 * @param {string} sha256
 * @returns {{ deleted: boolean, relPath: string | null, refCount: number }}
 */
export function decrementMediaAsset(db, sha256) {
  const row = db.prepare('SELECT rel_path, ref_count FROM media_assets WHERE sha256 = ?').get(sha256)
  if (!row) return { deleted: false, relPath: null, refCount: 0 }
  const left = Number(row.ref_count) - 1
  if (left > 0) {
    db.prepare('UPDATE media_assets SET ref_count = ? WHERE sha256 = ?').run(left, sha256)
    return { deleted: false, relPath: row.rel_path, refCount: left }
  }
  db.prepare('DELETE FROM media_assets WHERE sha256 = ?').run(sha256)
  return { deleted: true, relPath: row.rel_path, refCount: 0 }
}

/**
 * Open (and, on first use, create) `study.db`.
 *
 * 建表顺序固定为「旧形状 → ALTER 补列」，因此 `PRAGMA user_version` 由
 * 迁移脚本独占写入（`SCHEMA_VERSION`），开库本身不改它——否则一个只被
 * 打开、没被迁移的库会被误判成「已迁移」。
 *
 * @param {string} dataDir - absolute data directory.
 * @returns {{ db: DatabaseSync, path: string, addedColumns: string[], addedResources: string[],
 *            addedUnits: string[], backup: ReturnType<typeof ensureDailyBackup> }}
 */
export function openStudyDb(dataDir) {
  mkdirSync(dataDir, { recursive: true })
  const path = join(dataDir, STUDY_DB_FILE)
  const db = new DatabaseSync(path)
  tune(db)
  db.exec(CARDS_LEGACY_DDL)
  db.exec(LOG_LEGACY_DDL)
  db.exec(PLAN_DDL)
  db.exec(REVIEW_SNAPSHOT_DDL)
  db.exec(MEDIA_ASSETS_DDL)
  // 每日滚动备份（M3.1）：只在这个唯一开库入口做，任何调用方都不会漏。
  // 备份失败不回传错误——库能用比备份更重要，失败原因挂在返回值里供排查。
  //
  // 顺序上放在所有 ensure* 之前：S1.1 的 `topic_weights` 重建会整表 DROP，
  // 出问题时当天的快照必须是重建之前那一份。`ensureDailyBackup` 按文件名判重，
  // 一天只写一次，提前调用不会让后面多写。
  const backup = ensureDailyBackup(db, dataDir)
  const addedColumns = ensureCardColumns(db)
  const { addedResources, addedUnits } = ensureStudyColumns(db)
  const weightMigration = ensureTopicWeightSchema(db)
  return { db, path, addedColumns, addedResources, addedUnits, weightMigration, backup }
}

/**
 * Open (and, on first use, create) `search_index.db`.
 * @param {string} dataDir - absolute data directory.
 * @returns {{ db: DatabaseSync, path: string, rebuilt: boolean }}
 */
export function openSearchDb(dataDir) {
  mkdirSync(dataDir, { recursive: true })
  const path = join(dataDir, SEARCH_DB_FILE)
  const db = new DatabaseSync(path)
  tune(db)
  db.exec(SEARCH_DDL)
  const rebuilt = ensureSearchSchema(db)
  return { db, path, rebuilt }
}

/**
 * Open both halves. The caller owns closing them.
 * @param {string} dataDir
 */
export function openDatabases(dataDir) {
  return { study: openStudyDb(dataDir), search: openSearchDb(dataDir) }
}

/** Run `fn` inside a transaction, rolling back on any throw. */
export function transact(db, fn) {
  db.exec('BEGIN IMMEDIATE')
  try {
    const result = fn()
    db.exec('COMMIT')
    return result
  } catch (error) {
    try {
      db.exec('ROLLBACK')
    } catch {
      /* the failure that triggered the rollback is the one worth reporting */
    }
    throw error
  }
}

/** Count rows of one table; used by the migration report and by /api/status. */
export function countRows(db, table) {
  const row = db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get()
  return row ? Number(row.n) : 0
}
