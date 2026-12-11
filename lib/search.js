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

import { createHash } from 'node:crypto'

import { transact } from './db.js'
import { readUnitBody } from './md-normalizer.js'

/** BM25 词频饱和参数。计划 4.2 指定 1.2。 */
export const BM25_K1 = 1.2
/** BM25 长度归一参数。计划 4.2 指定 0.6。 */
export const BM25_B = 0.6
/**
 * 索引格式版本。改了 `tokenize` 或 DDL 语义就必须 +1，
 * 否则老索引会被当成有效索引继续用，检索结果会悄悄变差。
 *
 * v5：`doc` 从 legacy 的 `doc(id, path, chars, mtime, body)` 换成
 * `doc(unit_id PRIMARY KEY, subject_id, resource_id, doc_role, status, title,
 * content_sha256, body_plain, updated)`，身份从「学科+路径」变成 `unit_id`，
 * 增量指纹从 `mtime+chars` 换成 `content_sha256`。旧索引必须整体重建，
 * 所以版本号必须 +1（`indexStatus().stale` 会把老库挡在检索之外）。
 */
export const INDEX_VERSION = 5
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

/**
 * 文档长度缓存（`dl` = 正文字符数）。
 *
 * BM25 要对每条 posting 取「文档长度」，如果每次都 `LENGTH(body_plain)`，
 * SQLite 就得为每个候选把几万字的正文读出来量一遍——1884 篇的库里这一项就是
 * 50–100ms，计划 4.2 的「< 50ms」根本过不去。长度是纯派生量，单独一张小表存着，
 * 打分路径就只碰整数列；正文只在最后给 top-N 取摘要时才读。
 */
export const LEN_DDL = `
CREATE TABLE IF NOT EXISTS doc_len (
  unit_id TEXT PRIMARY KEY,
  dl      INTEGER NOT NULL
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
      `SELECT u.id            AS unit_id,
              u.resource_id   AS resource_id,
              u.title         AS unit_title,
              u.file_rel_path AS file_rel_path,
              u.content_sha256 AS content_sha256,
              u.char_count    AS char_count,
              r.subject_id    AS subject_id,
              r.doc_role      AS doc_role,
              r.status        AS status,
              r.title         AS resource_title
         FROM resource_units u
         JOIN resources r ON r.id = u.resource_id
        WHERE r.status IN (${INDEXED_STATUS.map(() => '?').join(',')})
        ORDER BY r.subject_id, u.resource_id, u.seq`,
    )
    .all(...INDEXED_STATUS)
  return rows
}

/** 内容指纹：与迁移脚本/导入器写进 `resource_units.content_sha256` 的口径一致。 */
function sha256of(text) {
  return createHash('sha256').update(Buffer.from(String(text), 'utf8')).digest('hex')
}

/**
 * 读一个切片的正文本体。
 *
 * 迁移完成后金库里只有 `.md`，所以唯一的读法就是 `readUnitBody()`（它会剥掉
 * YAML frontmatter）。文件不在盘上或路径不是 `.md` 时返回 `text: null`，
 * 由调用方计入 `missing`——索引是派生数据，不能因为一次 IO 抖动就报错退出。
 *
 * @param {string} dataDir
 * @param {{ file_rel_path?: string }} unit
 */
function readBody(dataDir, unit) {
  try {
    const text = readUnitBody(dataDir, unit)
    return { text, sha256: sha256of(text) }
  } catch {
    return { text: null, sha256: '' }
  }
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
 * 身份是 `unit_id`（新 `doc` 表的主键），增量指纹是 `content_sha256`
 * —— 与 `resource_units.content_sha256`、与迁移脚本同口径，正文没变就整条跳过：
 *
 *   - 指纹相同 → 跳过（不重读文件、不重写倒排）；
 *   - 指纹不同 → 删该 doc 的 post 重写；
 *   - 库里多出来的 unit → 连同 post 一起删（资料被删/被标废稿）。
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
  const dataDir = String(opts.dataDir)
  const nowSec = Math.floor((opts.now ? opts.now() : Date.now()) / 1000)
  searchDb.exec(META_DDL)
  searchDb.exec(LEN_DDL)

  if (opts.force) {
    searchDb.exec('DELETE FROM post')
    searchDb.exec('DELETE FROM doc')
    searchDb.exec('DELETE FROM doc_len')
  }

  const units = listIndexableUnits(studyDb)
  const seen = new Set()
  const stats = { docs: 0, added: 0, updated: 0, removed: 0, skipped: 0, missing: 0, grams: 0 }

  const findDoc = searchDb.prepare('SELECT unit_id, content_sha256 FROM doc WHERE unit_id = ?')
  const upsertDoc = searchDb.prepare(
    `INSERT INTO doc (unit_id, subject_id, resource_id, doc_role, status, title,
                      content_sha256, body_plain, updated)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(unit_id) DO UPDATE SET
          subject_id = excluded.subject_id, resource_id = excluded.resource_id,
          doc_role = excluded.doc_role, status = excluded.status,
          title = excluded.title, content_sha256 = excluded.content_sha256,
          body_plain = excluded.body_plain, updated = excluded.updated`,
  )
  const deletePosts = searchDb.prepare('DELETE FROM post WHERE doc = ?')
  const insertPost = searchDb.prepare('INSERT INTO post (g, doc, tf) VALUES (?, ?, ?)')
  const deleteDoc = searchDb.prepare('DELETE FROM doc WHERE unit_id = ?')
  const upsertLen = searchDb.prepare(
    'INSERT INTO doc_len (unit_id, dl) VALUES (?, ?) ON CONFLICT(unit_id) DO UPDATE SET dl = excluded.dl',
  )
  const deleteLen = searchDb.prepare('DELETE FROM doc_len WHERE unit_id = ?')

  transact(searchDb, () => {
    for (const unit of units) {
      const unitId = String(unit.unit_id ?? '')
      if (unitId === '' || String(unit.file_rel_path ?? '') === '') {
        stats.missing += 1
        continue
      }
      // 先登记「本库仍然有效」，再读文件：文件临时读不到时保留旧 doc，
      // 不因为一次 IO 抖动就把索引里的正文删掉。
      if (seen.has(unitId)) continue
      seen.add(unitId)

      const { text, sha256 } = readBody(dataDir, unit)
      if (text === null) {
        stats.missing += 1
        continue
      }

      const body = text.trim()
      const title = String(unit.unit_title ?? '') || String(unit.resource_title ?? '') || unitId
      const existing = findDoc.get(unitId)
      if (existing && String(existing.content_sha256 ?? '') === sha256) {
        stats.skipped += 1
        stats.docs += 1
        continue
      }

      // 标题也进倒排（拼在正文前），这样「搜标题词」天然拿到更高的 tf。
      const tf = termFreq(`${title}\n${body}`)
      upsertDoc.run(
        unitId,
        String(unit.subject_id ?? ''),
        String(unit.resource_id ?? ''),
        String(unit.doc_role ?? ''),
        String(unit.status ?? ''),
        title,
        sha256,
        body,
        nowSec,
      )
      deletePosts.run(unitId)
      upsertLen.run(unitId, body.length)
      for (const [gram, count] of tf) insertPost.run(gram, unitId, count)
      if (existing) stats.updated += 1
      else stats.added += 1
      stats.docs += 1
    }

    // 清掉不再属于 canonical/supplement 的 doc（含被标废稿的）。
    for (const row of searchDb.prepare('SELECT unit_id FROM doc').all()) {
      const unitId = String(row.unit_id ?? '')
      if (seen.has(unitId)) continue
      deletePosts.run(unitId)
      deleteDoc.run(unitId)
      deleteLen.run(unitId)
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
  // 摘要里出现的 `<!-- page:6 -->` 是编译期留下的分页标记，对学生是噪音；
  // 和标签/CSS 一样属于「不该进摘要」的东西，这里一并抹掉。
  const source = String(body ?? '')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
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
  searchDb.exec(LEN_DDL)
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
  // BM25 的长度归一用正文字符数；新 schema 不再存 `chars` 列，
  // 直接在 SQL 里量 `body_plain`，口径与旧索引一致（都按字符数）。
  const avgdl = Number(searchDb.prepare('SELECT AVG(dl) AS a FROM doc_len').get()?.a ?? 1) || 1

  // 每个词元的 df 与候选 postings 一次取全。倒排表按 g 索引，这里是主路径。
  // 长度走 `doc_len` 缓存；只有按学科过滤时才回 `doc` 取 subject_id（小列）。
  const postStmt = searchDb.prepare(
    subjectId
      ? `SELECT p.doc AS doc, p.tf AS tf, l.dl AS chars
           FROM post p
           JOIN doc d ON d.unit_id = p.doc
           JOIN doc_len l ON l.unit_id = p.doc
          WHERE p.g = ? AND d.subject_id = ?`
      : `SELECT p.doc AS doc, p.tf AS tf, l.dl AS chars
           FROM post p
           JOIN doc_len l ON l.unit_id = p.doc
          WHERE p.g = ?`,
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
      // 身份是 unit_id（TEXT）：早先这里写过 `Number(row.doc)`，把 'u_chem_1'
      // 转成 NaN，整张候选表塌成一个键，查询结果恒空。
      scores.set(String(row.doc), (idf * (tf * (BM25_K1 + 1))) / denom)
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
  const metaStmt = searchDb.prepare(
    'SELECT unit_id, subject_id, resource_id, doc_role, title, body_plain FROM doc WHERE unit_id = ?',
  )
  const hits = []
  for (const item of top) {
    const row = metaStmt.get(item.doc)
    if (!row) continue
    const unitId = String(row.unit_id ?? '')
    hits.push({
      kind: 'unit',
      id: unitId,
      unitId,
      // 新 `doc` 表自带 resource_id/doc_role：前端「点开命中」不必再靠 unit_id
      // 反查它属于哪份资料（legacy 索引没有这两列）。
      resourceId: String(row.resource_id ?? ''),
      docRole: String(row.doc_role ?? ''),
      subjectId: String(row.subject_id ?? ''),
      title: String(row.title ?? ''),
      snippet: snippetAround(row.body_plain, terms),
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
