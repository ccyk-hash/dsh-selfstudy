/**
 * 全文检索（M4.2）：bigram 倒排 + BM25。
 *
 * 设计约束来自计划 4.2 三条验收：
 *   1. 删库可一键无损重建 —— 索引里**不放任何源数据**，只放从 `study.db` + 金库
 *      文件重新推导出来的东西。所以 `search_index.db` 天生是可丢弃产物，
 *      任何时候 `rm` 掉再 `rebuild` 都得到同一份索引。
 *   2. 废稿不污染检索 —— 只遍历 `status IN ('canonical','supplement')` 的资料。
 *      `archived`（废稿）即使文件还在盘上，也进不了 doc 表。
 *   3. 响应 < 50 ms —— 倒排表 `idx_post_g` 命中后只回表取候选，打分在内存里做，
 *      不扫全表、不 LIKE。
 *
 * 与 M3.4 那个占位实现（`lib/agent.js: searchIndexedDocs`）的区别：那个是
 * 「全表扫 + body.includes」的假 BM25，本文是真倒排 + 真 BM25。
 *
 * 词元化约定（`tokenize`）：
 *   - 先做 NFKC + 小写 + 全角标点归一；
 *   - 连续的 CJK 片段按**滑窗 bigram** 切（「葡萄糖」→ 葡萄 / 萄糖）；
 *     单字片段保留该单字（查询「糖」仍能命中）；
 *   - 连续的拉丁字母/数字片段保留整词，另补 bigram（「glucose」→ glucose + gl/lu/…），
 *     这样 `glu` 这种前缀也能命中；
 *   - 标点、空白、emoji 一律当分隔符，不入索引。
 *
 * 为什么是 bigram 而不是分词：金库里有化学式、拉丁学名、中英混排，任何词典分词
 * 都会在专业词上切错；bigram 不依赖词典，召回稳定，代价只是索引体积大一些。
 */

import { existsSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'

import { transact } from './db.js'
import { toPlainText } from './text.js'

/** BM25 词频饱和参数。计划 4.2 指定 1.2。 */
export const BM25_K1 = 1.2
/** BM25 长度归一参数。计划 4.2 指定 0.6。 */
export const BM25_B = 0.6
/**
 * 索引格式版本。改了 `tokenize` 或 DDL 语义就必须 +1，
 * 否则老索引会被当成有效索引继续用，检索结果会悄悄变差。
 */
export const INDEX_VERSION = 4
/** 参与建索引的资料状态。`archived` 是废稿，故意不在其中。 */
export const INDEXED_STATUS = ['canonical', 'supplement']

/**
 * 索引自述表。`SEARCH_DDL` 的 doc/post 形状是对 legacy 索引的兼容承诺，
 * 不能动；版本号这类新信息另开一张表加，老库读不到就当没建过。
 */
const META_DDL = `
CREATE TABLE IF NOT EXISTS idx_meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
`

const CJK = '\\u3400-\\u4dbf\\u4e00-\\u9fff\\uf900-\\ufaff\\u3040-\\u30ff'
const CJK_RUN = new RegExp(`[${CJK}]+`, 'g')
const WORD_RUN = /[a-z0-9]+/g

/**
 * 归一化：全角→半角、去变音符、小写。
 *
 * 先 NFKD 拆开合成字符再剥掉组合记号（`\p{M}`），最后 NFKC 收回去：
 * 这样 `Schrödinger` 与 `Schrodinger`、`Café` 与 `Cafe` 能互相命中。
 * 希腊字母（α/β）不属于组合记号，不受影响——化学里的 `α/β 异构体` 照旧。
 *
 * @param {string} text
 * @returns {string}
 */
export function normalize(text) {
  return String(text ?? '')
    .normalize('NFKD')
    .replace(/\p{M}+/gu, '')
    .normalize('NFKC')
    .toLowerCase()
}

/**
 * 切词元。返回值可重复（同一词元出现多次 = 词频）。
 * @param {string} text
 * @returns {string[]}
 */
export function tokenize(text) {
  const source = normalize(text)
  const tokens = []

  for (const run of source.match(CJK_RUN) ?? []) {
    if (run.length === 1) {
      tokens.push(run)
      continue
    }
    for (let i = 0; i + 1 < run.length; i += 1) tokens.push(run.slice(i, i + 2))
  }

  for (const run of source.match(WORD_RUN) ?? []) {
    tokens.push(run)
    if (run.length >= 3) {
      for (let i = 0; i + 1 < run.length; i += 1) tokens.push(run.slice(i, i + 2))
    }
  }

  return tokens
}

/** 词频表：`Map<gram, tf>`。 */
export function termFreq(text) {
  const tf = new Map()
  for (const token of tokenize(text)) tf.set(token, (tf.get(token) ?? 0) + 1)
  return tf
}

/** 建索引时要抓的单元清单（只读，不写库）。 */
function listIndexableUnits(studyDb) {
  const rows = studyDb
    .prepare(
      `SELECT u.id           AS unit_id,
              u.resource_id  AS resource_id,
              u.title        AS unit_title,
              u.file_rel_path AS file_rel_path,
              r.subject_id   AS subject_id,
              r.title        AS resource_title
         FROM resource_units u
         JOIN resources r ON r.id = u.resource_id
        WHERE r.status IN (${INDEXED_STATUS.map(() => '?').join(',')})
        ORDER BY r.subject_id, u.resource_id, u.seq`,
    )
    .all(...INDEXED_STATUS)
  return rows
}

/** 单元正文：html 走 `toPlainText`，md/txt 原样。 */
function readUnitBody(vaultRoot, subjectId, relPath) {
  const abs = join(vaultRoot, subjectId, ...String(relPath).split('/'))
  if (!existsSync(abs)) return { abs, text: null, mtime: 0 }
  const raw = readFileSync(abs, 'utf8')
  const text = /\.html?$/i.test(abs) ? toPlainText(raw) : raw
  return { abs, text, mtime: statSync(abs).mtimeMs / 1000 }
}

/** 写一条 meta。 */
function setMeta(db, key, value) {
  db.prepare('INSERT INTO idx_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(
    key,
    String(value),
  )
}

/** 读一条 meta，缺失返回 null。 */
function getMeta(db, key) {
  const row = db.prepare('SELECT value FROM idx_meta WHERE key = ?').get(key)
  return row ? String(row.value) : null
}

/**
 * 索引现状。给 `/api/search/status` 与前端「索引」面板用。
 *
 * `stale` 是**格式**过期（版本号不符），不是内容过期——内容过期由
 * `syncIndex` 的增量比对负责，查询时看不出来（检索不会因为新导入一份资料就失效）。
 *
 * @param {import('node:sqlite').DatabaseSync} searchDb
 */
export function indexStatus(searchDb) {
  searchDb.exec(META_DDL)
  const docs = Number(searchDb.prepare('SELECT COUNT(*) AS n FROM doc').get()?.n ?? 0)
  const grams = Number(searchDb.prepare('SELECT COUNT(DISTINCT g) AS n FROM post').get()?.n ?? 0)
  const postings = Number(searchDb.prepare('SELECT COUNT(*) AS n FROM post').get()?.n ?? 0)
  const version = getMeta(searchDb, 'version')
  return {
    docs,
    grams,
    postings,
    version: version === null ? null : Number(version),
    expectedVersion: INDEX_VERSION,
    stale: version === null ? docs > 0 : Number(version) !== INDEX_VERSION,
    builtAt: getMeta(searchDb, 'built_at'),
    k1: BM25_K1,
    b: BM25_B,
  }
}

/**
 * 建/更新索引。
 *
 * 增量策略：以 `path` 为身份，`mtime + chars` 为指纹。
 *   - 指纹相同 → 跳过（不重读文件、不重写倒排），这是「一键重建」能快到
 *     可以随手点的原因；
 *   - 指纹不同 → 删该 doc 的 post 重写；
 *   - 库里多出来的 path → 连同 post 一起删（资料被删/被标废稿）。
 *
 * `force` 为真时先清空整库，用于验证「删库可无损重建」。
 *
 * @param {import('node:sqlite').DatabaseSync} studyDb
 * @param {import('node:sqlite').DatabaseSync} searchDb
 * @param {{ dataDir: string, force?: boolean, now?: () => number }} opts
 * @returns {{ docs: number, added: number, updated: number, removed: number, skipped: number, missing: number, grams: number, ms: number }}
 */
export function buildIndex(studyDb, searchDb, opts) {
  const started = Date.now()
  const vaultRoot = join(opts.dataDir, 'vault')
  searchDb.exec(META_DDL)

  if (opts.force) {
    searchDb.exec('DELETE FROM post')
    searchDb.exec('DELETE FROM doc')
  }

  const units = listIndexableUnits(studyDb)

  // path 必须带 subject 前缀：金库里 `notes/期中必背重点清单_四科.html` 这种文件名
  // 在四个学科下各有一份，而 doc.path 是 UNIQUE。只存 relPath 会让它们互相覆盖。
  const seen = new Set()
  const stats = { docs: 0, added: 0, updated: 0, removed: 0, skipped: 0, missing: 0, grams: 0 }

  const findDoc = searchDb.prepare('SELECT id, mtime, chars FROM doc WHERE path = ?')
  const insertDoc = searchDb.prepare(
    'INSERT INTO doc (path, subject_id, unit_id, title, chars, mtime, body) VALUES (?, ?, ?, ?, ?, ?, ?)',
  )
  const updateDoc = searchDb.prepare(
    'UPDATE doc SET subject_id = ?, unit_id = ?, title = ?, chars = ?, mtime = ?, body = ? WHERE id = ?',
  )
  const deletePosts = searchDb.prepare('DELETE FROM post WHERE doc = ?')
  const insertPost = searchDb.prepare('INSERT INTO post (g, doc, tf) VALUES (?, ?, ?)')
  const deleteDoc = searchDb.prepare('DELETE FROM doc WHERE id = ?')

  transact(searchDb, () => {
    for (const unit of units) {
      const relPath = String(unit.file_rel_path ?? '')
      if (relPath === '') {
        stats.missing += 1
        continue
      }
      const path = `${unit.subject_id}/${relPath}`
      if (seen.has(path)) continue
      seen.add(path)

      const { text, mtime } = readUnitBody(vaultRoot, unit.subject_id, relPath)
      if (text === null) {
        // 行在库里、文件不在盘上：不算索引错误，但要在报告里显形。
        stats.missing += 1
        continue
      }

      const body = text.trim()
      const chars = body.length
      const title = String(unit.unit_title ?? '') || String(unit.resource_title ?? '') || relPath
      const existing = findDoc.get(path)

      if (existing && Number(existing.mtime) === mtime && Number(existing.chars) === chars) {
        stats.skipped += 1
        stats.docs += 1
        continue
      }

      // 标题也进倒排（拼在正文前），这样「搜标题词」天然拿到更高的 tf。
      const tf = termFreq(`${title}\n${body}`)
      let docId
      if (existing) {
        docId = Number(existing.id)
        updateDoc.run(unit.subject_id, unit.unit_id, title, chars, mtime, body, docId)
        deletePosts.run(docId)
        stats.updated += 1
      } else {
        const info = insertDoc.run(path, unit.subject_id, unit.unit_id, title, chars, mtime, body)
        docId = Number(info.lastInsertRowid)
        stats.added += 1
      }
      for (const [gram, count] of tf) insertPost.run(gram, docId, count)
      stats.docs += 1
    }

    // 清掉不再属于 canonical/supplement 的 doc（含被标废稿的）。
    for (const row of searchDb.prepare('SELECT id, path FROM doc').all()) {
      if (seen.has(String(row.path))) continue
      deletePosts.run(Number(row.id))
      deleteDoc.run(Number(row.id))
      stats.removed += 1
    }
  })

  stats.grams = Number(searchDb.prepare('SELECT COUNT(DISTINCT g) AS n FROM post').get()?.n ?? 0)
  setMeta(searchDb, 'version', INDEX_VERSION)
  setMeta(searchDb, 'built_at', new Date().toISOString())
  setMeta(searchDb, 'k1', BM25_K1)
  setMeta(searchDb, 'b', BM25_B)
  setMeta(searchDb, 'docs', stats.docs)
  stats.ms = Date.now() - started
  return stats
}

/** 取片段：在正文里找第一个命中词的位置，前后各留一点。 */
function snippetAround(body, terms, width = 140) {
  const source = String(body ?? '').replace(/\s+/g, ' ')
  if (source === '') return ''
  const lower = normalize(source)
  let at = -1
  for (const term of terms) {
    const hit = lower.indexOf(term)
    if (hit >= 0 && (at < 0 || hit < at)) at = hit
  }
  if (at < 0) return source.slice(0, width)
  const start = Math.max(0, at - Math.floor(width / 3))
  const end = Math.min(source.length, start + width)
  return `${start > 0 ? '…' : ''}${source.slice(start, end)}${end < source.length ? '…' : ''}`
}

/**
 * 查询。
 *
 * 打分 = Σ 每个命中词元的 BM25 分项。`mode` 默认 `'all'`（要求全部词元命中，
 * 精确）；全部命中为空时自动放宽到 `'any'` 并在结果里标 `relaxed`，
 * 免得学生搜一句长问句得到「没有命中」。
 *
 * @param {import('node:sqlite').DatabaseSync} searchDb
 * @param {{ query: string, subjectId?: string|null, limit?: number }} opts
 */
export function searchDocs(searchDb, opts) {
  const started = Date.now()
  const query = String(opts.query ?? '').trim()
  const limit = Math.min(50, Math.max(1, Number(opts.limit ?? 10) || 10))
  const subjectId = opts.subjectId ?? null

  const terms = [...new Set(tokenize(query))]
  if (terms.length === 0) {
    return { engine: 'bm25', query, terms: [], hits: [], total: 0, relaxed: false, ms: Date.now() - started }
  }

  searchDb.exec(META_DDL)
  const totalDocs = Number(searchDb.prepare('SELECT COUNT(*) AS n FROM doc').get()?.n ?? 0)
  if (totalDocs === 0) {
    return {
      engine: 'bm25',
      query,
      terms,
      hits: [],
      total: 0,
      relaxed: false,
      empty: true,
      ms: Date.now() - started,
    }
  }
  const avgdl = Number(searchDb.prepare('SELECT AVG(chars) AS a FROM doc').get()?.a ?? 1) || 1

  // 每个词元的 df 与候选 postings 一次取全。倒排表按 g 索引，这里是主路径。
  const postStmt = searchDb.prepare(
    `SELECT p.doc AS doc, p.tf AS tf, d.chars AS chars
       FROM post p
       JOIN doc d ON d.id = p.doc
      WHERE p.g = ?${subjectId ? ' AND d.subject_id = ?' : ''}`,
  )

  const perTerm = []
  for (const term of terms) {
    const rows = subjectId ? postStmt.all(term, subjectId) : postStmt.all(term)
    const df = rows.length
    const idf = Math.log(1 + (totalDocs - df + 0.5) / (df + 0.5))
    const scores = new Map()
    for (const row of rows) {
      const tf = Number(row.tf)
      const dl = Number(row.chars) || 1
      const denom = tf + BM25_K1 * (1 - BM25_B + (BM25_B * dl) / avgdl)
      scores.set(Number(row.doc), (idf * (tf * (BM25_K1 + 1))) / denom)
    }
    perTerm.push({ term, scores, df })
  }

  const combine = (mode) => {
    const acc = new Map()
    for (const { scores } of perTerm) {
      for (const [doc, score] of scores) acc.set(doc, (acc.get(doc) ?? 0) + score)
    }
    const required = mode === 'all' ? perTerm.length : 1
    const out = []
    for (const [doc, score] of acc) {
      let matched = 0
      for (const { scores } of perTerm) if (scores.has(doc)) matched += 1
      if (matched < required) continue
      out.push({ doc, score })
    }
    out.sort((a, b) => b.score - a.score)
    return out
  }

  let ranked = combine('all')
  let relaxed = false
  if (ranked.length === 0 && perTerm.length > 1) {
    ranked = combine('any')
    relaxed = true
  }

  const top = ranked.slice(0, limit)
  const metaStmt = searchDb.prepare('SELECT id, path, subject_id, unit_id, title, body FROM doc WHERE id = ?')
  const hits = []
  for (const item of top) {
    const row = metaStmt.get(item.doc)
    if (!row) continue
    hits.push({
      kind: 'unit',
      id: String(row.unit_id ?? ''),
      docId: Number(row.id),
      subjectId: String(row.subject_id ?? ''),
      title: String(row.title ?? ''),
      path: String(row.path ?? ''),
      snippet: snippetAround(row.body, terms),
      score: Math.round(item.score * 1000) / 1000,
    })
  }

  return {
    engine: 'bm25',
    query,
    terms,
    hits,
    total: ranked.length,
    relaxed,
    docs: totalDocs,
    ms: Date.now() - started,
  }
}

/**
 * 一条龙：打开索引库→查→关。给 `/api/search` 与 agent 工具用。
 *
 * @param {{ openSearchDb: (dataDir: string) => { db: any, path: string } }} dbModule
 * @param {string} dataDir
 * @param {{ query: string, subjectId?: string|null, limit?: number }} opts
 */
export function searchOnce(dbModule, dataDir, opts) {
  const { db } = dbModule.openSearchDb(dataDir)
  try {
    return searchDocs(db, opts)
  } finally {
    try {
      db.close()
    } catch {
      /* 关两次不值得报错 */
    }
  }
}
