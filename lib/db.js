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

/** Rebuildable half: same shape as the legacy index so a copy stays valid. */
const SEARCH_DDL = `
CREATE TABLE IF NOT EXISTS doc(
  id INTEGER PRIMARY KEY, path TEXT UNIQUE, subject_id TEXT, unit_id TEXT,
  title TEXT, chars INT, mtime REAL, body TEXT);
CREATE TABLE IF NOT EXISTS post(g TEXT NOT NULL, doc INT NOT NULL, tf INT NOT NULL);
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
 * Open (and, on first use, create) `study.db`.
 * @param {string} dataDir - absolute data directory.
 * @returns {{ db: DatabaseSync, path: string, addedColumns: string[] }}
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
  const addedColumns = ensureCardColumns(db)
  // 每日滚动备份（M3.1）：只在这个唯一开库入口做，任何调用方都不会漏。
  // 备份失败不回传错误——库能用比备份更重要，失败原因挂在返回值里供排查。
  const backup = ensureDailyBackup(db, dataDir)
  return { db, path, addedColumns, backup }
}

/**
 * Open (and, on first use, create) `search_index.db`.
 * @param {string} dataDir - absolute data directory.
 * @returns {{ db: DatabaseSync, path: string }}
 */
export function openSearchDb(dataDir) {
  mkdirSync(dataDir, { recursive: true })
  const path = join(dataDir, SEARCH_DB_FILE)
  const db = new DatabaseSync(path)
  tune(db)
  db.exec(SEARCH_DDL)
  return { db, path }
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
