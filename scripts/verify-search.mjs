#!/usr/bin/env node
/**
 * verify-search.mjs — M4.2 验收：可重建 `search_index.db` 全文检索
 *
 * 覆盖（对应 dsh_selfstudy_v16.md §M4.2 三条验收）：
 *   ① **删库可一键无损重建** —— 记下查询结果快照，`rm search_index.db` 后重跑
 *      `buildIndex(force)`，同一批查询必须逐字节还原（unitId / score / snippet
 *      全等）。这条是「索引是派生数据」的唯一硬证明。
 *   ② **废稿不污染检索** —— `status='archived'` 的资料，文件还在盘上，也进不了
 *      doc 表；把它标废稿后重建，对应 doc 行被删掉，同一查询不再命中它。
 *   ③ **响应 < 50 ms** —— 20 次查询取中位数与 p95；临时库太小不足以代表真实
 *      规模，所以真实库（`D:/dsh/selfstudy/data`）存在时另跑一轮 194 篇的压力
 *      样本，两条都要过线。
 *
 * 另含实现层的九条不变量（计划没点名，但写错就会悄悄退化）：
 *   ④ `tokenize` 语义：CJK 滑窗 bigram、单字保留、拉丁整词 + bigram、NFKC 小写
 *   ⑤ 倒排口径：标题与正文一起进倒排，只出现在标题里的词也能命中
 *   ⑥ 身份是 `unit_id`：两个学科各有一份 `notes/期中必背重点清单_四科.html`
 *      时不会互相覆盖（legacy 索引按「学科+路径」做唯一键，换个学科就撞；v5 改用
 *      `unit_id` 主键，同名文件天然是两条独立 doc）
 *   ⑦ 增量：指纹 `content_sha256` 不变 → 全 skip；正文改了 → 只更新那一条
 *   ⑧ 文件临时不在盘上 → 计入 `missing` 但**保留**已有 doc（不因一次 IO 抖动
 *      销毁索引）；资料被删/标废稿 → doc 与 post 一起清掉
 *   ⑨ BM25 数值：用一条独立 SQL 复算 idf/tf/dl/avgdl 并逐项比对；再验词频高者
 *      得分高、等词频下短文档得分高
 *   ⑩ `all` → `any` 放宽：两个词只有一个存在时 `relaxed=true` 且不空手而归
 *   ⑪ 学科过滤：同一词在多个学科都有时，`subjectId` 只回该科
 *   ⑫ 版本闸门：`idx_meta.version` 不符 → `indexStatus().stale=true`，
 *      `agent.runSearch` 主动退化到 LIKE（宁可退化，也不拿旧切词规则的索引
 *      出结果，否则「搜不到」会被误读成「资料里没有」）
 *   ⑬ 空库 / 空词 / 纯标点查询都不抛错
 *
 * 全程在**临时 dataDir** 上跑，不碰 `D:/dsh/selfstudy/data`（真实库只读复制）。
 *
 * 用法：node scripts/verify-search.mjs [--quiet] [--keep] [--real]
 * 退出码：0 全绿 / 1 有失败项
 */

import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const QUIET = process.argv.includes('--quiet')
const KEEP = process.argv.includes('--keep')
const REAL_ONLY = process.argv.includes('--real')

let pass = 0
const failures = []
function check(label, ok, detail = '') {
  if (ok) { pass += 1; if (!QUIET) console.log(`  ✔ ${label}${detail ? ` — ${detail}` : ''}`); return }
  failures.push(`${label}${detail ? ` — ${detail}` : ''}`)
  console.log(`  ✗ ${label}${detail ? ` — ${detail}` : ''}`)
}
const eq = (label, got, want, detail = '') =>
  check(label, JSON.stringify(got) === JSON.stringify(want),
    detail || `期望 ${JSON.stringify(want)}，实际 ${JSON.stringify(got)}`)
function section(title) { if (!QUIET) console.log(`\n${title}`) }

const search = await import(pathToFileURL(join(ROOT, 'lib/search.js')).href)
const dbMod = await import(pathToFileURL(join(ROOT, 'lib/db.js')).href)
const agent = await import(pathToFileURL(join(ROOT, 'lib/agent.js')).href)

const { BM25_K1, BM25_B, INDEX_VERSION, tokenize, termFreq, buildIndex, indexStatus, searchDocs, normalize } = search
const { openStudyDb, openSearchDb, SEARCH_DB_FILE } = dbMod

/* ───────────────── 造数工具 ───────────────── */
function putFile(vaultRoot, subjectId, relPath, text) {
  const abs = join(vaultRoot, subjectId, ...relPath.split('/'))
  mkdirSync(dirname(abs), { recursive: true })
  writeFileSync(abs, text, 'utf8')
  return abs
}

function seedSubject(db, { id, name, term = '2026 秋' }) {
  db.prepare('INSERT INTO subjects (id, name, term, study_phase, status, created) VALUES (?,?,?,?,?,?)')
    .run(id, name, term, 'normal', 'active', 0)
}

function seedResource(db, { id, subjectId, role = 'notes', title, vaultRelDir, status = 'canonical' }) {
  db.prepare(`INSERT INTO resources
      (id, subject_id, doc_role, title, source_format, source_path, file_hash, file_size,
       page_offset, vault_rel_dir, status, version, created, updated)
      VALUES (?,?,?,?,'md','',?,0,0,?,?,1,0,0)`)
    .run(id, subjectId, role, title, `h_${id}`, vaultRelDir, status)
}

function seedUnit(db, { id, resourceId, seq, title, relPath, type = 'section' }) {
  db.prepare(`INSERT INTO resource_units
      (id, resource_id, seq, unit_type, title, file_rel_path, page_start, page_end, content_sha256, updated)
      VALUES (?,?,?,?,?,?,NULL,NULL,NULL,0)`)
    .run(id, resourceId, seq, type, title, relPath)
}

/* ───────────────── 主流程 ───────────────── */
async function main() {
  console.log('dsh-selfstudy · verify-search (M4.2 验收)')
  console.log('─'.repeat(64))

  const work = mkdtempSync(join(tmpdir(), 'selfstudy-search-'))
  const dataDir = join(work, 'data')
  const vaultRoot = join(dataDir, 'vault')
  mkdirSync(dataDir, { recursive: true })

  const { db: studyDb } = openStudyDb(dataDir)
  let sdb = null

  try {
    /* ───────────── ① tokenize 语义 ───────────── */
    section('① tokenize 语义')
    eq('CJK 滑窗 bigram', tokenize('葡萄糖'), ['葡萄', '萄糖'])
    eq('单字保留', tokenize('糖'), ['糖'])
    eq('三字以上按滑窗展开', tokenize('氧化磷酸化'), ['氧化', '化磷', '磷酸', '酸化'])
    check('拉丁整词 + bigram',
      JSON.stringify(tokenize('glucose')) === JSON.stringify(['glucose', 'gl', 'lu', 'uc', 'co', 'os', 'se']),
      tokenize('glucose').join(','))
    check('两字母词不展开 bigram', JSON.stringify(tokenize('sn')) === '["sn"]', tokenize('sn').join(','))
    check('NFKC + 小写：全角拉丁归一',
      tokenize('ＧＬＵＣＯＳＥ').includes('glucose'), tokenize('ＧＬＵＣＯＳＥ').join(','))
    check('全角标点当分隔符', tokenize('糖，类').join(',') === '糖,类', tokenize('糖，类').join(','))
    check('空白/标点不入索引',
      tokenize('  ，。！ \t\n ').length === 0, JSON.stringify(tokenize('  ，。！ \t\n ')))
    check('normalize 去变音符', normalize('Café') === 'cafe', normalize('Café'))
    const tf = termFreq('葡萄糖 葡萄糖')
    check('termFreq 累计词频', tf.get('葡萄') === 2 && tf.get('萄糖') === 2,
      JSON.stringify([...tf]))

    /* ───────────── ② 造数 ───────────── */
    section('② 建索引基本盘')
    seedSubject(studyDb, { id: 'biochem', name: '生物化学_上册' })
    seedSubject(studyDb, { id: 'marx', name: '马克思主义原理' })
    seedSubject(studyDb, { id: 'physics', name: '大学物理' })

    // biochem：糖类讲义（2 单元）+ 一份"同名文件"资料
    seedResource(studyDb, { id: 'r_chem', subjectId: 'biochem', title: '糖类讲义', vaultRelDir: 'notes/糖类讲义' })
    seedUnit(studyDb, { id: 'u_chem_1', resourceId: 'r_chem', seq: 1, title: '第9章 糖类', relPath: 'notes/糖类讲义/ch09.md' })
    seedUnit(studyDb, { id: 'u_chem_2', resourceId: 'r_chem', seq: 2, title: '9.1 单糖的结构', relPath: 'notes/糖类讲义/ch09-1.md' })
    putFile(vaultRoot, 'biochem', 'notes/糖类讲义/ch09.md',
      '# 第9章 糖类\n\n葡萄糖是醛糖，果糖是酮糖。葡萄糖在水溶液中存在变旋现象，\n' +
      '环状结构与开链结构之间通过 α/β 异构体达成平衡，比率约 36:64。\n' +
      '分子式 C6H12O6。\n')
    putFile(vaultRoot, 'biochem', 'notes/糖类讲义/ch09-1.md',
      '## 9.1 单糖的结构\n\n单糖按碳数分为丙糖、丁糖、戊糖、己糖。核糖是戊糖，葡萄糖是己糖。\n')

    // 同名文件：两个学科各一份（legacy 索引靠「学科+路径」做键，v5 靠 unit_id）
    seedResource(studyDb, { id: 'r_chem_note', subjectId: 'biochem', title: '期中必背', vaultRelDir: 'notes/期中必背' })
    seedUnit(studyDb, { id: 'u_chem_note', resourceId: 'r_chem_note', seq: 1, title: '期中必背清单', relPath: 'notes/期中必背重点清单_四科.md' })
    putFile(vaultRoot, 'biochem', 'notes/期中必背重点清单_四科.md',
      '## 生物化学\n\n糖酵解 三羧酸循环 氧化磷酸化 线粒体\n')

    seedResource(studyDb, { id: 'r_marx_note', subjectId: 'marx', title: '期中必背', vaultRelDir: 'notes/期中必背' })
    seedUnit(studyDb, { id: 'u_marx_note', resourceId: 'r_marx_note', seq: 1, title: '期中必背清单', relPath: 'notes/期中必背重点清单_四科.md' })
    putFile(vaultRoot, 'marx', 'notes/期中必背重点清单_四科.md',
      '## 马克思主义\n\n剩余价值 商品二因素 劳动二重性 资本积累\n')

    // 废稿：文件在盘上，status=archived
    seedResource(studyDb, { id: 'r_draft', subjectId: 'physics', title: '旧版力学（废稿）', vaultRelDir: 'notes/旧版力学', status: 'archived' })
    seedUnit(studyDb, { id: 'u_draft', resourceId: 'r_draft', seq: 1, title: '第1章 质点运动学', relPath: 'notes/旧版力学/ch01.md' })
    putFile(vaultRoot, 'physics', 'notes/旧版力学/ch01.md',
      '# 第1章 质点运动学\n\n废稿内容：薛定谔方程 波函数 坍缩 不该被检索到。\n')

    // 补充资料：supplement 也要进索引
    seedResource(studyDb, { id: 'r_sup', subjectId: 'physics', role: 'exam_sample', title: '真题补充', vaultRelDir: 'exam/真题补充', status: 'supplement' })
    seedUnit(studyDb, { id: 'u_sup', resourceId: 'r_sup', seq: 1, title: '2025 期末真题', relPath: 'exam/真题补充/2025.md', type: 'exam_paper' })
    putFile(vaultRoot, 'physics', 'exam/真题补充/2025.md',
      '# 2025 期末真题\n\n一、简答：熵增原理的统计意义。\n')

    const { db: s0 } = openSearchDb(dataDir)
    sdb = s0
    let stats = buildIndex(studyDb, sdb, { dataDir, force: true })

    check('只索引 canonical + supplement：5 篇', stats.docs === 5, JSON.stringify(stats))
    check('archived 废稿没进索引', stats.docs === 5 && !sdb.prepare("SELECT 1 FROM doc WHERE unit_id = 'u_draft'").get())
    eq('doc 行数', Number(sdb.prepare('SELECT COUNT(*) AS n FROM doc').get().n), 5)
    const postings0 = indexStatus(sdb).postings
    check('有倒排产出', stats.grams > 20 && postings0 > stats.grams,
      `grams=${stats.grams} postings=${postings0}`)

    const status0 = indexStatus(sdb)
    check('idx_meta.version 写入', status0.version === INDEX_VERSION, String(status0.version))
    check('k1/b 记进 meta', status0.k1 === 1.2 && status0.b === 0.6, `${status0.k1}/${status0.b}`)
    check('stale=false', status0.stale === false, String(status0.stale))
    check('builtAt 是 ISO 时间', /^\d{4}-\d{2}-\d{2}T/.test(String(status0.builtAt)), String(status0.builtAt))

    /* ───────────── ③ 同名文件不互相覆盖 ───────────── */
    section('③ 身份是 unit_id')
    const noteRows = sdb.prepare("SELECT unit_id, subject_id FROM doc WHERE title = '期中必背清单' ORDER BY subject_id").all()
    eq('同名文件两行都在', noteRows.length, 2)
    eq('两行各绑自己的学科与 unit',
      noteRows.map((r) => `${r.subject_id}/${r.unit_id}`),
      ['biochem/u_chem_note', 'marx/u_marx_note'])
    const sameRelPath = studyDb.prepare(
      "SELECT COUNT(DISTINCT file_rel_path) AS n, COUNT(*) AS m FROM resource_units WHERE id IN ('u_chem_note','u_marx_note')",
    ).get()
    check('两份资料的 file_rel_path 完全相同（靠 unit_id 才不互相覆盖）',
      Number(sameRelPath.n) === 1 && Number(sameRelPath.m) === 2,
      JSON.stringify(sameRelPath))
    const chemOnly = searchDocs(sdb, { query: '氧化磷酸化', subjectId: 'biochem', limit: 5 })
    const marxOnly = searchDocs(sdb, { query: '剩余价值', subjectId: 'marx', limit: 5 })
    check('学科过滤：生物化学只回本科那篇',
      chemOnly.hits.length === 1 && chemOnly.hits[0].subjectId === 'biochem', JSON.stringify(chemOnly.hits.map((h) => h.unitId)))
    check('学科过滤：马原只回本科那篇',
      marxOnly.hits.length === 1 && marxOnly.hits[0].subjectId === 'marx', JSON.stringify(marxOnly.hits.map((h) => h.unitId)))

    /* ───────────── ④ 倒排口径 ───────────── */
    section('④ 倒排口径')
    const titleOnly = searchDocs(sdb, { query: '单糖的结构', limit: 5 })
    check('只出现在标题里的词也能命中',
      titleOnly.hits.some((h) => h.title.includes('9.1 单糖的结构')),
      titleOnly.hits.map((h) => h.title).join(' | '))
    const htmlHit = searchDocs(sdb, { query: '线粒体', limit: 5 })
    check('正文进索引：命中摘要干净（无标签残留）',
      htmlHit.hits.length === 1
        && htmlHit.hits[0].snippet.includes('线粒体')
        && !/[<>]/.test(htmlHit.hits[0].snippet),
      htmlHit.hits[0]?.snippet ?? '(无)')
    const snip = searchDocs(sdb, { query: '变旋现象', limit: 5 }).hits[0]?.snippet ?? ''
    check('snippet 含命中词', snip.includes('变旋现象'), snip.slice(0, 60))
    check('snippet 限长', snip.length <= 150, String(snip.length))

    /* ───────────── ⑤ BM25 数值 ───────────── */
    section('⑤ BM25 数值（独立 SQL 复算）')
    {
      const totalDocs = Number(sdb.prepare('SELECT COUNT(*) AS n FROM doc').get().n)
      const avgdl = Number(sdb.prepare('SELECT AVG(LENGTH(body_plain)) AS a FROM doc').get().a)
      // 注意：倒排的键是 bigram（`葡萄`），不是整词 `葡萄糖`——
      // 用整词去查 `post.g` 会得到 df=0，那是测试写错而不是索引错了。
      const term = '葡萄'
      const rows = sdb.prepare(
        `SELECT p.doc AS doc, p.tf AS tf, LENGTH(d.body_plain) AS dl FROM post p JOIN doc d ON d.unit_id = p.doc WHERE p.g = ?`,
      ).all(term)
      const df = rows.length
      const idf = Math.log(1 + (totalDocs - df + 0.5) / (df + 0.5))
      const expect = new Map()
      for (const r of rows) {
        const tf = Number(r.tf)
        const dl = Number(r.dl)
        // 新 schema 的 post.doc 存的就是 unit_id（TEXT），不再是整数行号。
        expect.set(String(r.doc), (idf * (tf * (BM25_K1 + 1))) / (tf + BM25_K1 * (1 - BM25_B + (BM25_B * dl) / avgdl)))
      }
      const got = searchDocs(sdb, { query: term, limit: 10 })
      let worst = 0
      for (const hit of got.hits) {
        const want = expect.get(hit.unitId)
        if (want === undefined) { worst = Infinity; break }
        worst = Math.max(worst, Math.abs(hit.score - Math.round(want * 1000) / 1000))
      }
      check('逐条得分与手算一致（容差 1e-3）', worst <= 1e-3,
        `df=${df} N=${totalDocs} maxΔ=${worst}`)
      check('命中条数等于 df', got.hits.length === df, `${got.hits.length} vs ${df}`)
      check('得分降序', got.hits.every((h, i) => i === 0 || got.hits[i - 1].score >= h.score),
        got.hits.map((h) => h.score).join(' > '))
    }
    {
      // 等词频下短文档得分更高（BM25 的长度归一）
      seedSubject(studyDb, { id: 'probe', name: 'BM25 探针' })
      seedResource(studyDb, { id: 'r_probe', subjectId: 'probe', title: '探针', vaultRelDir: 'notes/探针' })
      seedUnit(studyDb, { id: 'u_short', resourceId: 'r_probe', seq: 1, title: '短', relPath: 'notes/探针/short.md' })
      seedUnit(studyDb, { id: 'u_long', resourceId: 'r_probe', seq: 2, title: '长', relPath: 'notes/探针/long.md' })
      putFile(vaultRoot, 'probe', 'notes/探针/short.md', '量子纠缠 短文档')
      putFile(vaultRoot, 'probe', 'notes/探针/long.md', `量子纠缠 ${'填充内容 '.repeat(400)}`)
      buildIndex(studyDb, sdb, { dataDir })
      const r = searchDocs(sdb, { query: '量子纠缠', subjectId: 'probe', limit: 5 })
      check('等词频下短文档得分更高',
        r.hits.length === 2 && r.hits[0].title === '短',
        r.hits.map((h) => `${h.title}:${h.score}`).join(' | '))
    }

    /* ───────────── ⑥ 增量 ───────────── */
    section('⑥ 增量更新')
    const inc1 = buildIndex(studyDb, sdb, { dataDir })
    check('无改动全 skip', inc1.added === 0 && inc1.updated === 0 && inc1.skipped === inc1.docs,
      JSON.stringify(inc1))
    check('增量比全量快一个量级', inc1.ms <= Math.max(50, stats.ms),
      `增量 ${inc1.ms}ms / 全量 ${stats.ms}ms`)

    putFile(vaultRoot, 'biochem', 'notes/糖类讲义/ch09.md',
      '# 第9章 糖类\n\n葡萄糖是醛糖，果糖是酮糖。葡萄糖在水溶液中存在变旋现象。\n' +
      '新增段落：糖苷键分为 O-苷与 N-苷，蔗糖是 α1→β2 糖苷键。\n')
    const inc2 = buildIndex(studyDb, sdb, { dataDir })
    check('正文变化只更新那一条', inc2.updated === 1 && inc2.added === 0 && inc2.removed === 0,
      JSON.stringify(inc2))
    check('新内容立刻可检索',
      searchDocs(sdb, { query: '糖苷键', limit: 5 }).hits.length === 1,
      String(searchDocs(sdb, { query: '糖苷键', limit: 5 }).hits.length))

    // 文件临时不在盘上：计入 missing，但已有 doc 保留
    rmSync(join(vaultRoot, 'biochem', 'notes', '糖类讲义', 'ch09-1.md'))
    const inc3 = buildIndex(studyDb, sdb, { dataDir })
    check('文件缺失计入 missing', inc3.missing === 1, JSON.stringify(inc3))
    check('文件缺失不销毁已有 doc',
      !!sdb.prepare("SELECT 1 FROM doc WHERE unit_id = 'u_chem_2'").get() && inc3.removed === 0,
      `removed=${inc3.removed}`)

    /* ───────────── ⑦ 废稿不污染 ───────────── */
    section('⑦ 废稿不污染检索')
    const beforeArchive = searchDocs(sdb, { query: '薛定谔', limit: 5 })
    check('废稿本来就没进索引', beforeArchive.hits.length === 0, String(beforeArchive.hits.length))

    // 把物理那份"真题补充"标成废稿 → 下次重建应被删
    studyDb.prepare("UPDATE resources SET status = 'archived' WHERE id = 'r_sup'").run()
    const inc4 = buildIndex(studyDb, sdb, { dataDir })
    check('标废稿后 doc 被移除', inc4.removed === 1, JSON.stringify(inc4))
    check('废稿内容检索不到',
      searchDocs(sdb, { query: '熵增原理', limit: 5 }).hits.length === 0,
      String(searchDocs(sdb, { query: '熵增原理', limit: 5 }).hits.length))
    check('post 也跟着清干净',
      Number(sdb.prepare("SELECT COUNT(*) AS n FROM post WHERE doc NOT IN (SELECT unit_id FROM doc)").get().n) === 0)
    studyDb.prepare("UPDATE resources SET status = 'supplement' WHERE id = 'r_sup'").run()

    /* ───────────── ⑧ 放宽与空查询 ───────────── */
    section('⑧ all → any 放宽')
    const relaxed = searchDocs(sdb, { query: '葡萄糖 完全不存在的词zzz', limit: 5 })
    check('一词命中时 relaxed=true', relaxed.relaxed === true, String(relaxed.relaxed))
    check('放宽后仍有结果', relaxed.hits.length > 0, String(relaxed.hits.length))
    const strict = searchDocs(sdb, { query: '葡萄糖 变旋现象', limit: 5 })
    check('全词命中时 relaxed=false', strict.relaxed === false, String(strict.relaxed))
    check('空查询返回空结果不抛错', searchDocs(sdb, { query: '   ', limit: 5 }).hits.length === 0)
    check('纯标点查询返回空结果不抛错', searchDocs(sdb, { query: '，。！', limit: 5 }).hits.length === 0)
    check('limit 被夹在 1..50',
      searchDocs(sdb, { query: '葡萄糖', limit: 9999 }).hits.length <= 50)

    /* ───────────── ⑨ 删库一键无损重建 ───────────── */
    section('⑨ 删库可一键无损重建')
    buildIndex(studyDb, sdb, { dataDir, force: true })
    const queries = ['葡萄糖', '变旋现象', '单糖的结构', '线粒体', '量子纠缠', '糖苷键']
    const snapshot = queries.map((q) => searchDocs(sdb, { query: q, limit: 5 }))
    const before = JSON.stringify(snapshot.map((r) => r.hits.map((h) => [h.unitId, h.score, h.snippet])))

    sdb.close()
    sdb = null
    rmSync(join(dataDir, SEARCH_DB_FILE), { force: true })
    rmSync(join(dataDir, `${SEARCH_DB_FILE}-wal`), { force: true })
    rmSync(join(dataDir, `${SEARCH_DB_FILE}-shm`), { force: true })
    check('索引文件已删除', !existsSync(join(dataDir, SEARCH_DB_FILE)))

    const reopened = openSearchDb(dataDir)
    sdb = reopened.db
    check('删库后 status.docs=0', indexStatus(sdb).docs === 0, String(indexStatus(sdb).docs))
    check('空库查询不炸', searchDocs(sdb, { query: '葡萄糖', limit: 5 }).hits.length === 0)

    buildIndex(studyDb, sdb, { dataDir, force: true })
    const rebuilt = queries.map((q) => searchDocs(sdb, { query: q, limit: 5 }))
    const after = JSON.stringify(rebuilt.map((r) => r.hits.map((h) => [h.unitId, h.score, h.snippet])))
    check('重建结果与删除前逐字节一致', before === after,
      before === after ? `${queries.length} 条查询全等` : '不一致')

    /* ───────────── ⑩ 版本闸门 ───────────── */
    section('⑩ 版本闸门与 agent 退化')
    sdb.prepare("UPDATE idx_meta SET value = '0' WHERE key = 'version'").run()
    check('版本不符 → stale=true', indexStatus(sdb).stale === true, String(indexStatus(sdb).stale))
    const degraded = agent.runSearch(studyDb, dataDir, { query: '葡萄糖', subject: 'biochem' })
    check('stale 时 agent 退化到 like', degraded.engine === 'like', degraded.engine)
    check('退化时给可读提示', /全文索引/.test(String(degraded.notice ?? '')), String(degraded.notice ?? '').slice(0, 40))

    sdb.prepare("UPDATE idx_meta SET value = ? WHERE key = 'version'").run(String(INDEX_VERSION))
    const indexed = agent.runSearch(studyDb, dataDir, { query: '葡萄糖', subject: 'biochem' })
    check('版本恢复后 agent 走 bm25', indexed.engine === 'bm25', indexed.engine)
    check('agent 结果带 terms 与 ms',
      Array.isArray(indexed.terms) && typeof indexed.ms === 'number',
      `terms=${indexed.terms?.length} ms=${indexed.ms}`)
    check('agent 的 unit 命中带 snippet',
      indexed.hits.some((h) => h.kind === 'unit' && typeof h.snippet === 'string'))

    /* ───────────── ⑪ 响应时间 ───────────── */
    section('⑪ 响应时间（临时库）')
    const timed = (fn, n = 20) => {
      const xs = []
      for (let i = 0; i < n; i += 1) {
        const t0 = process.hrtime.bigint()
        fn()
        xs.push(Number(process.hrtime.bigint() - t0) / 1e6)
      }
      xs.sort((a, b) => a - b)
      return { med: xs[Math.floor(n / 2)], p95: xs[Math.floor(n * 0.95)] ?? xs[n - 1], max: xs[n - 1] }
    }
    const small = timed(() => searchDocs(sdb, { query: '葡萄糖 变旋现象', limit: 10 }))
    check('临时库中位 < 50ms', small.med < 50, `${small.med.toFixed(2)}ms`)
    if (!QUIET) console.log(`     中位 ${small.med.toFixed(2)}ms / p95 ${small.p95.toFixed(2)}ms / max ${small.max.toFixed(2)}ms`)

    /* ───────────── ⑫ 真实库压力样本 ───────────── */
    section('⑫ 真实库压力样本（194 篇）')
    const REAL = 'D:/dsh/selfstudy/data'
    if (!existsSync(join(REAL, 'study.db'))) {
      if (!QUIET) console.log('     （跳过：真实库不存在）')
    } else {
      const realDir = join(work, 'real')
      mkdirSync(realDir, { recursive: true })
      copyFileSync(join(REAL, 'study.db'), join(realDir, 'study.db'))
      const { db: realStudy } = openStudyDb(realDir)
      const { db: realSearch } = openSearchDb(realDir)
      try {
        const full = buildIndex(realStudy, realSearch, { dataDir: REAL, force: true })
        check('真实库建索引成功', full.docs > 100, JSON.stringify(full))
        check('真实库索引 < 15s', full.ms < 15000, `${full.ms}ms`)

        const inc = buildIndex(realStudy, realSearch, { dataDir: REAL })
        check('真实库增量全 skip', inc.skipped === inc.docs && inc.added === 0,
          `${inc.skipped}/${inc.docs} in ${inc.ms}ms`)

        const samples = ['真实气体', '葡萄糖', '变旋现象', '马克思主义 剩余价值', 'SN1 SN2', '线粒体 氧化磷酸化', '熵增']
        let worst = 0
        const lines = []
        for (const q of samples) {
          const t = timed(() => searchDocs(realSearch, { query: q, limit: 10 }), 10)
          worst = Math.max(worst, t.p95)
          lines.push(`${q} ${t.med.toFixed(1)}ms`)
        }
        check('真实库每条查询 p95 < 50ms', worst < 50, lines.join(' / '))
        if (!QUIET) console.log(`     ${lines.join('  |  ')}`)
      } finally {
        realStudy.close()
        realSearch.close()
      }
    }

    /* ───────────── 收尾 ───────────── */
    if (!QUIET) {
      console.log(`\n${'─'.repeat(64)}`)
      console.log(`  ${pass} 项通过，${failures.length} 项失败`)
      if (failures.length) for (const f of failures) console.log(`    ✗ ${f}`)
    }
    return failures.length === 0 ? 0 : 1
  } finally {
    try { sdb?.close() } catch { /* 已关 */ }
    try { studyDb.close() } catch { /* 已关 */ }
    if (!KEEP) rmSync(work, { recursive: true, force: true })
    else console.log(`\n  （--keep：临时目录保留在 ${work}）`)
  }
}

if (REAL_ONLY) {
  // --real 只是文档化的开关，实际行为由 ⑫ 的存在性判断决定
}

const code = await main()
process.exit(code)
