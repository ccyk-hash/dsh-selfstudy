#!/usr/bin/env node
/**
 * verify-agent.mjs — M3.4 验收：DOCX 导入 / agent 工具 / `/study` 命令
 *
 * 覆盖（对应 dsh_selfstudy_v16.md §M3.4 验收）：
 *   ① `.docx` 解析：标题分级、粗体、GFM 表格、项目符号列表、内嵌图片落盘、
 *      两个一级标题切成两个单元、`chapterKey` 与章号对齐
 *   ② `.docx` 导入入库：`source_format='docx'`、`unit_type='section'`、
 *      单元文件与图片真的落在 `vault/` 下、`index.md` 里图片引用可解析
 *   ③ 校验学科与角色：缺 `subjectId`、未知 `docRole`、归档学科、非 docx 字节
 *      四种拒绝都要给可读原因（不是静默成功）
 *   ④ `study_due` 的口径：`weight=0` 单元排除、`weight>0` 保留、`audit<>'ok'`
 *      不计、**到期数超过 200 张也不被截断**（回归 `reviewQueueDetailed`
 *      的 `cap=200`）
 *   ⑤ `resolveSubject`：id / 全名 / 唯一包含 命中，多义与未知都报错并给候选
 *   ⑥ `study_search`：索引空 → `engine='like'`；索引灌了行 → `engine='bm25'`
 *   ⑦ 4 个工具的**真实注册**：用宿主 `dsh-tools` 的 `defineTool` 编译，
 *      参数必填项与类型由宿主校验（缺 `subject` 必须抛 INVALID_ARGS）
 *   ⑧ `/study` 命令族：`due` / `search` / `card` / `mistake` / `subjects` /
 *      `help` 与未知子命令，返回值形状是宿主认可的 `{kind,text}`
 *
 * 全程在**临时 dataDir** 上跑，不碰 `D:/dsh/selfstudy/data`。
 *
 * 用法：node scripts/verify-agent.mjs [--quiet] [--keep]
 * 退出码：0 全绿 / 1 有失败项
 */

import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const QUIET = process.argv.includes('--quiet')
const KEEP = process.argv.includes('--keep')

let pass = 0
const failures = []
function check(label, ok, detail = '') {
  if (ok) { pass += 1; if (!QUIET) console.log(`  ✔ ${label}${detail ? ` — ${detail}` : ''}`); return }
  failures.push(`${label}${detail ? ` — ${detail}` : ''}`)
  console.log(`  ✗ ${label}${detail ? ` — ${detail}` : ''}`)
}
function section(title) { if (!QUIET) console.log(`\n${title}`) }
async function rejects(label, fn, matcher) {
  try {
    await fn()
    check(label, false, '没有抛错')
  } catch (error) {
    const msg = String(error?.message ?? error)
    check(label, matcher.test(msg), msg.slice(0, 120))
  }
}

const docx = await import(pathToFileURL(join(ROOT, 'lib/docx.js')).href)
const agent = await import(pathToFileURL(join(ROOT, 'lib/agent.js')).href)
const importer = await import(pathToFileURL(join(ROOT, 'lib/importer.js')).href)
const { openStudyDb } = await import(pathToFileURL(join(ROOT, 'lib/db.js')).href)

const FIXTURE = join(ROOT, 'fixtures', 'notes-basic.docx')

async function main() {
  console.log('dsh-selfstudy · verify-agent (M3.4 验收)')
  console.log('─'.repeat(64))

  if (!existsSync(FIXTURE)) {
    console.error('  夹具缺失，先跑 python fixtures/make-docx.py')
    return 1
  }

  const work = mkdtempSync(join(tmpdir(), 'selfstudy-agent-'))
  const dataDir = join(work, 'data')
  const vaultRoot = join(dataDir, 'vault')
  mkdirSync(dataDir, { recursive: true })
  const { db } = openStudyDb(dataDir)

  try {
    /* ───────────── ① DOCX 解析 ───────────── */
    section('① DOCX 解析')
    const buf = readFileSync(FIXTURE)
    check('looksLikeDocx 认这份夹具', docx.looksLikeDocx(buf) === true)
    check('非 docx 字节被拒', docx.looksLikeDocx(Buffer.from('not a zip at all')) === false)

    const parsed = await docx.parseDocx(buf, { title: 'notes-basic' })
    check('切成 3 个单元（前言未生成）', parsed.units.length === 3, String(parsed.units.length))
    check('三个单元的标题按序',
      parsed.units.map((u) => u.title).join('|') === '第9章 糖类|9.1 单糖的结构|第3章 蛋白质',
      parsed.units.map((u) => u.title).join('|'))
    check('标题级别 1/2/1',
      parsed.units.map((u) => u.level).join(',') === '1,2,1',
      parsed.units.map((u) => u.level).join(','))
    check('chapterKey 与章号对齐',
      JSON.stringify(parsed.units.map((u) => u.chapterKey)) === '[[9,0,0],[9,1,0],[3,0,0]]',
      JSON.stringify(parsed.units.map((u) => u.chapterKey)))

    const md1 = parsed.units[0].markdown
    check('一级标题渲染成 `#`', md1.startsWith('# 第9章 糖类'))
    check('粗体 run 渲染成 `**关键：**`', md1.includes('**关键：**变旋现象'))
    check('正文段落保留', md1.includes('葡萄糖是醛糖，果糖是酮糖'))

    const md2 = parsed.units[1].markdown
    check('二级标题渲染成 `##`', md2.startsWith('## 9.1 单糖的结构'))
    check('GFM 表格有表头与分隔行',
      md2.includes('| 名称 | 碳数 |') && md2.includes('| --- | --- |'),
      md2.split('\n').find((l) => l.startsWith('|')) ?? '')
    check('表格数据行', md2.includes('| 核糖 | 5 |'))
    check('项目符号列表（List Bullet 样式也认）',
      md2.includes('- 常见单糖按碳数分类') && md2.includes('- 丙糖、丁糖、戊糖、己糖'))
    check('图片引用写进正文', md2.includes('![图片](images/docx_image1.png)'))
    check('图片本体进了 imageBuffers',
      parsed.imageBuffers.size === 1 && parsed.imageBuffers.has('docx_image1.png'),
      [...parsed.imageBuffers.keys()].join(','))
    const png = parsed.imageBuffers.get('docx_image1.png')
    check('图片字节是 PNG 头', png?.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) === true)
    check('没有缺失的图片', parsed.missingImages === 0, String(parsed.missingImages))

    /* ───────────── ② DOCX 导入入库 ───────────── */
    section('② DOCX 导入入库')
    const SUB = 'biochem'
    importer.ensureSubject(db, SUB, '生物化学_上册', '2026 秋')

    const res = await importer.commitImport(db, {
      subjectId: SUB, docRole: 'notes', sourcePath: FIXTURE,
      title: '糖类讲义', vaultRoot, mineruPath: '',
    })
    check('返回 resourceId 与单元数', res.resourceId.startsWith('res') && res.units === 3,
      `${res.resourceId} / ${res.units}`)

    const row = db.prepare('SELECT * FROM resources WHERE id = ?').get(res.resourceId)
    check('source_format 记为 docx', row.source_format === 'docx', row.source_format)
    check('status 为 canonical', row.status === 'canonical', row.status)
    check('vault_rel_dir 落在 notes/ 下', row.vault_rel_dir.startsWith('notes/'), row.vault_rel_dir)

    const units = db.prepare('SELECT * FROM resource_units WHERE resource_id = ? ORDER BY seq').all(res.resourceId)
    check('库里 3 个单元', units.length === 3, String(units.length))
    check('unit_type 全是 section', units.every((u) => u.unit_type === 'section'),
      [...new Set(units.map((u) => u.unit_type))].join(','))
    check('单元标题与解析一致',
      units.map((u) => u.title).join('|') === '第9章 糖类|9.1 单糖的结构|第3章 蛋白质',
      units.map((u) => u.title).join('|'))

    const unitAbs = join(vaultRoot, SUB, units[0].file_rel_path.split('/').join('\\'))
    check('单元文件真的落盘', existsSync(unitAbs), units[0].file_rel_path)
    const unitText = existsSync(unitAbs) ? readFileSync(unitAbs, 'utf8') : ''
    check('落盘文件含解析后的 Markdown', unitText.includes('# 第9章 糖类'))

    // v17 起图片进学科级资产池 `vault/<subject>/assets/<sha256>.<ext>`，
    // 单元与 index 里一律写 `../assets/<sha>.<ext>` 相对引用（不再有 images/ 目录）。
    const imgDir = join(vaultRoot, SUB, 'assets')
    const imgFiles = existsSync(imgDir) ? readdirSync(imgDir) : []
    check('图片落进 vault/<subject>/assets/', imgFiles.some((f) => /^[a-f0-9]{64}\.png$/.test(f)), imgFiles.join(','))
    const indexPath = join(vaultRoot, SUB, row.vault_rel_dir.split('/').join('\\'), 'index.md')
    const indexText = existsSync(indexPath) ? readFileSync(indexPath, 'utf8') : ''
    check('index.md 有 unit 锚点', indexText.includes('<!-- unit:'))
    const refs = [...indexText.matchAll(/\]\((?:(\.\.\/)+)assets\/([a-f0-9]{64}\.[a-z0-9]+)\)/g)].map((m) => m[2])
    check('index.md 引用 ../assets/<sha>.<ext> 且文件都在资产池里',
      refs.length > 0 && refs.every((r) => imgFiles.includes(r)) && !/\]\(images\//.test(indexText),
      refs.join(','))

    /* ───────────── ③ 校验拒绝 ───────────── */
    section('③ 导入校验')
    await rejects('缺 subjectId 被拒', () => importer.commitImport(db, {
      docRole: 'notes', sourcePath: FIXTURE, vaultRoot, mineruPath: '',
    }), /缺少 subject_id/)
    await rejects('未知 docRole 被拒', () => importer.commitImport(db, {
      subjectId: SUB, docRole: 'homework', sourcePath: FIXTURE, vaultRoot, mineruPath: '',
    }), /doc_role 必须是/)
    db.prepare("INSERT INTO subjects (id,name,term,study_phase,status,created) VALUES ('old','旧学科','',?, 'archived',0)")
      .run('normal')
    await rejects('归档学科被拒', () => importer.commitImport(db, {
      subjectId: 'old', docRole: 'notes', sourcePath: FIXTURE, vaultRoot, mineruPath: '',
    }), /已归档/)

    const fakeDocx = join(work, 'fake.docx')
    writeFileSync(fakeDocx, Buffer.from('this is not a zip'))
    await rejects('非 docx 字节被拒', () => importer.commitImport(db, {
      subjectId: SUB, docRole: 'notes', sourcePath: fakeDocx, vaultRoot, mineruPath: '',
    }), /docx 校验失败/)
    await rejects('重复导入被 file_hash 拦截', () => importer.commitImport(db, {
      subjectId: SUB, docRole: 'notes', sourcePath: FIXTURE, title: '糖类讲义', vaultRoot, mineruPath: '',
    }), /重复导入被拦截/)

    /* ───────────── ④ study_due 口径 ───────────── */
    section('④ study_due 口径')
    const now = Math.floor(Date.now() / 1000)
    const insertCard = db.prepare(`
      INSERT INTO cards (id, subj, chap, src, kind, front, back, tag, extra,
        s, d, reps, lapses, state, last, due, last_grade,
        subject_id, resource_id, unit_id, difficulty, tags, audit)
      VALUES (?,?,?,?,'qa',?,'答案','','',0,0,0,0,0,0,?,-1,?,?,?, '2','','ok')
    `)

    const uIn = units[0].id      // 第9章：会录 weight=2
    const uOut = units[2].id     // 第3章：会录 weight=0

    // 250 张到期卡挂在 uIn 上：超过 reviewQueueDetailed 的 200 上限，
    // 用来回归「到期数被截断成 200」这个坑。
    for (let i = 0; i < 250; i += 1) {
      insertCard.run(`bulk/${i}`, '生物化学_上册', '第9章', 'fixture', `到期卡 ${i}`, now - 60, SUB, res.resourceId, uIn)
    }
    for (let i = 0; i < 5; i += 1) {
      insertCard.run(`skip/${i}`, '生物化学_上册', '第3章', 'fixture', `不考卡 ${i}`, now - 60, SUB, res.resourceId, uOut)
    }
    // 未到期 3 张、待审 3 张：都不该进到期数。
    for (let i = 0; i < 3; i += 1) {
      insertCard.run(`future/${i}`, '生物化学_上册', '第9章', 'fixture', `未来卡 ${i}`, now + 86400, SUB, res.resourceId, uIn)
    }
    const pendingStmt = db.prepare(`
      INSERT INTO cards (id, subj, chap, src, kind, front, back, tag, extra,
        s, d, reps, lapses, state, last, due, last_grade,
        subject_id, resource_id, unit_id, difficulty, tags, audit)
      VALUES (?,?,?,?,'qa',?,'答案','','',0,0,0,0,0,0,?,-1,?,?,?, '2','','pending')
    `)
    for (let i = 0; i < 3; i += 1) {
      pendingStmt.run(`pend/${i}`, '生物化学_上册', '第9章', 'fixture', `待审卡 ${i}`, now - 60, SUB, res.resourceId, uIn)
    }

    // 考纲权重：uIn=2（考），uOut=0（不考）
    const wStmt = db.prepare(`
      INSERT INTO topic_weights (id, subject_id, phase, unit_id, topic_name, weight, source_type, updated)
      VALUES (?,?,?,?,?,?, 'manual', ?)
    `)
    wStmt.run('w1', SUB, 'final', uIn, '糖类', 2, now)
    wStmt.run('w2', SUB, 'final', uOut, '蛋白质（不考）', 0, now)

    const normalDue = agent.countDue(db, { subject: SUB })
    check('normal 阶段不按考纲过滤：到期 255 张',
      normalDue.due === 255, `${normalDue.due}（raw ${normalDue.totalDueRaw}）`)
    check('normal 阶段 weighted=false', normalDue.weighted === false)
    check('phaseSource 为 subject', normalDue.phaseSource === 'subject', normalDue.phaseSource)

    const finalDue = agent.countDue(db, { subject: SUB, phase: 'final' })
    check('final 阶段排除 weight=0 单元：到期 250 张',
      finalDue.due === 250, `${finalDue.due}（raw ${finalDue.totalDueRaw}）`)
    check('final 阶段 weighted=true', finalDue.weighted === true)
    check('phaseSource 为 argument', finalDue.phaseSource === 'argument', finalDue.phaseSource)
    check('未到期与待审都没被算进来', finalDue.due === 250 && finalDue.totalDueRaw === 255,
      `due=${finalDue.due} raw=${finalDue.totalDueRaw}`)
    check('byWeight 只落在 2 这一档',
      finalDue.byWeight[2] === 250 && finalDue.byWeight[0] === 0 && finalDue.byWeight[1] === 0,
      JSON.stringify(finalDue.byWeight))
    check('oldest 取到逾期最久的三张', finalDue.oldest.length === 3, String(finalDue.oldest.length))

    await rejects('未知阶段被拒', async () => agent.countDue(db, { subject: SUB, phase: 'sprint' }), /phase 只能是/)

    /* ───────────── ⑤ resolveSubject ───────────── */
    section('⑤ resolveSubject')
    check('按 id 命中', agent.resolveSubject(db, SUB).id === SUB)
    check('按全名命中', agent.resolveSubject(db, '生物化学_上册').id === SUB)
    check('按唯一包含命中', agent.resolveSubject(db, '生物化学').id === SUB)
    await rejects('空学科被拒', async () => agent.resolveSubject(db, ''), /缺少学科/)
    await rejects('未知学科被拒并给候选',
      async () => agent.resolveSubject(db, '物理学'), /没有学科「物理学」.*生物化学_上册/s)

    db.prepare("INSERT INTO subjects (id,name,term,study_phase,status,created) VALUES ('bio2','生物化学_下册','','normal','active',0)").run()
    await rejects('多义时报错并列出候选',
      async () => agent.resolveSubject(db, '生物化学'), /匹配到多个学科/)

    /* ───────────── ⑥ study_search ───────────── */
    section('⑥ study_search')
    const likeHit = agent.runSearch(db, dataDir, { query: '到期卡 1', subject: SUB })
    check('索引空时 engine=like', likeHit.engine === 'like', likeHit.engine)
    check('like 兜底给出提示', /全文索引尚未建立/.test(likeHit.notice ?? ''))
    check('卡片正面命中', likeHit.hits.some((h) => h.kind === 'card'), String(likeHit.hits.length))

    const unitHit = agent.runSearch(db, dataDir, { query: '单糖', subject: SUB })
    check('单元标题命中', unitHit.hits.some((h) => h.kind === 'unit' && /单糖/.test(h.title)),
      unitHit.hits.map((h) => `${h.kind}:${h.title}`).join(' | '))

    const noHit = agent.runSearch(db, dataDir, { query: '不存在的词zzz', subject: SUB })
    check('搜不到时返回空列表而不是抛错', noHit.hits.length === 0, String(noHit.hits.length))

    await rejects('空检索词被拒', async () => agent.runSearch(db, dataDir, { query: '   ' }), /缺少检索词/)

    // 灌一条索引行，验证「有行就走索引」这条分支。
    // M4.2 起索引带格式版本：只写 doc 不写 idx_meta，`indexStatus()` 会判定
    // 「格式过期」并主动退化到 LIKE——那是正确行为，所以这里必须把版本号
    // 一起写上，才是在测「索引可用」这条路。
    const searchDb = await import(pathToFileURL(join(ROOT, 'lib/db.js')).href)
    const searchMod = await import(pathToFileURL(join(ROOT, 'lib/search.js')).href)
    const sdb = searchDb.openSearchDb(dataDir).db
    try {
      sdb.exec(`CREATE TABLE IF NOT EXISTS idx_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)`)
      sdb.exec(searchMod.LEN_DDL)
      // v5 的 `doc` 以 `unit_id` 为主键，不再有 `path/chars/id`；长度另存 `doc_len`。
      const bodyText = '葡萄糖 变旋现象 环状结构 单糖'
      sdb.prepare(`INSERT INTO doc
          (unit_id, subject_id, resource_id, doc_role, status, title, content_sha256, body_plain, updated)
          VALUES (?,?,?,?,?,?,?,?,?)`)
        .run(uIn, SUB, 'r_x', 'notes', 'canonical', '第9章 糖类 单糖', 'h_x', bodyText, now)
      sdb.prepare('INSERT INTO doc_len (unit_id, dl) VALUES (?,?) ON CONFLICT(unit_id) DO UPDATE SET dl = excluded.dl')
        .run(uIn, bodyText.length)
      // 倒排也要一起灌：M4.2 的查询走 `post`，光有 `doc.body_plain` 是查不到的。
      const ins = sdb.prepare('INSERT INTO post (g, doc, tf) VALUES (?,?,?)')
      for (const [g, tf] of searchMod.termFreq(`第9章 糖类 单糖\n${bodyText}`)) ins.run(g, uIn, tf)
      sdb.prepare('INSERT INTO idx_meta (key, value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
        .run('version', String(searchMod.INDEX_VERSION))
    } finally {
      sdb.close()
    }
    const bm25 = agent.runSearch(db, dataDir, { query: '变旋', subject: SUB })
    check('索引有行时 engine=bm25', bm25.engine === 'bm25', bm25.engine)
    check('索引命中带 snippet', (bm25.hits[0]?.snippet ?? '').includes('变旋'), bm25.hits[0]?.snippet ?? '')
    // 真 BM25 在「语料只有 1 篇、词出现在该篇」时 idf = ln(1 + 0.5/1.5) ≈ 0.2877，
    // 得分必然是 0.288 量级——以前那条 `score >= 1` 是给假 BM25（标题权重拍脑袋）
    // 写的基线，换成真倒排后就不成立了。这里改成对真公式做断言。
    {
      const N = 1
      const df = 1
      const idf = Math.log(1 + (N - df + 0.5) / (df + 0.5))
      const chars = '葡萄糖 变旋现象 环状结构 单糖'.length
      const avgdl = chars
      const tfOf = (t) => searchMod.termFreq('第9章 糖类 单糖\n葡萄糖 变旋现象 环状结构 单糖').get(t)
      const tf = tfOf('变旋')
      const want = (idf * (tf * (searchMod.BM25_K1 + 1)))
        / (tf + searchMod.BM25_K1 * (1 - searchMod.BM25_B + (searchMod.BM25_B * chars) / avgdl))
      check('得分与 BM25 手算一致', Math.abs(bm25.hits[0].score - Math.round(want * 1000) / 1000) <= 1e-3,
        `实得 ${bm25.hits[0]?.score} / 手算 ${Math.round(want * 1000) / 1000}`)
      check('得分是正数（idf 未塌成 0）', bm25.hits[0].score > 0, String(bm25.hits[0].score))
    }

    /* ───────────── ⑦ 工具真实注册 ───────────── */
    section('⑦ 工具注册（自带 defineTool）')
    {
      const registered = new Map()
      const ctx = {
        tools: { register: (def) => { registered.set(def.name, def); return () => registered.delete(def.name) } },
        commands: { register: (def) => { registered.set(`cmd:${def.name}`, def); return () => registered.delete(`cmd:${def.name}`) } },
        effect: (fn) => { fn(); return () => {} },
      }
      const deps = {
        withStudyDb: async (fn) => fn(db),
        withData: async (fn) => fn(db, { dataDir, vaultRoot }),
        logger: { info() {}, warn() {} },
      }

      const disposers = agent.registerStudyTools(ctx, deps)
      check('注册了 4 个工具', disposers.length === 4, String(disposers.length))
      check('工具名齐全',
        [...registered.keys()].sort().join(',') === 'study_card_add,study_due,study_mistake_add,study_search',
        [...registered.keys()].join(','))

      const dueDef = registered.get('study_due')
      check('study_due 的 parameters 是 object 根',
        dueDef.parameters.type === 'object' && dueDef.parameters.properties.subject.type === 'string')
      check('subject 是必填项',
        JSON.stringify(dueDef.parameters.required) === '["subject"]',
        JSON.stringify(dueDef.parameters.required))

      const dueValue = await dueDef.execute({ subject: SUB, phase: 'final' })
      check('study_due 执行成功且数字正确', dueValue.due === 250, String(dueValue.due))
      const dueRendered = dueDef.output.render({}, dueValue)
      check('render 返回 text 块', dueRendered[0]?.type === 'text' && /到期 250 张/.test(dueRendered[0].text),
        dueRendered[0]?.text?.split('\n')[1] ?? '')

      await rejects('缺必填 subject 被宿主拦下（INVALID_ARGS）',
        async () => dueDef.execute({ phase: 'final' }), /invalid arguments/)

      const searchDef = registered.get('study_search')
      const searchValue = await searchDef.execute({ query: '单糖', subject: SUB })
      check('study_search 执行成功', Array.isArray(searchValue.hits), String(searchValue.hits.length))

      const cardDef = registered.get('study_card_add')
      const cardValue = await cardDef.execute({ subject: SUB, front: '糖酵解发生在哪？', back: '细胞质基质' })
      check('study_card_add 返回新 id', String(cardValue.id).startsWith('desk/'), cardValue.id)
      const newCard = db.prepare('SELECT audit, subject_id FROM cards WHERE id = ?').get(cardValue.id)
      check('新卡进 pending 且归属正确', newCard?.audit === 'pending' && newCard?.subject_id === SUB,
        `${newCard?.audit}/${newCard?.subject_id}`)
      await rejects('空背面被拒', async () => cardDef.execute({ subject: SUB, front: 'a', back: '  ' }), /不能为空/)

      const mistakeDef = registered.get('study_mistake_add')
      const mistakeValue = await mistakeDef.execute({
        subject: SUB, stem: '果糖是醛糖还是酮糖？', correct: '酮糖', wrong_answer: '醛糖', err_type: '记忆错误',
      })
      check('study_mistake_add 返回 id 与类型',
        String(mistakeValue.id).startsWith('mistake/') && mistakeValue.errType === '记忆错误',
        `${mistakeValue.id} / ${mistakeValue.errType}`)
      await rejects('非法错误类型被拒',
        async () => mistakeDef.execute({ subject: SUB, stem: 'x', correct: 'y', err_type: '手滑' }),
        /errType 必须是/)

      // 命令：同一份 ctx/deps
      const cmdDisposers = agent.registerStudyCommand(ctx, deps)
      check('注册了 /study 命令', cmdDisposers.length === 1 && registered.has('cmd:study'))
      const cmdDef = registered.get('cmd:study')
      check('命令有 input hint', typeof cmdDef.input?.hint === 'string' && cmdDef.input.hint.length > 0)

      for (const d of disposers) d()
      for (const d of cmdDisposers) d()
      check('disposer 清空注册表', registered.size === 0, String(registered.size))
    }

    /* ───────────── ⑧ /study 命令族 ───────────── */
    section('⑧ /study 命令族')
    const deps = {
      withStudyDb: async (fn) => fn(db),
      withData: async (fn) => fn(db, { dataDir, vaultRoot }),
      logger: { info() {}, warn() {} },
    }

    const split1 = agent.splitStudyArgs('card biochem | 正面 | 背面')
    check('`|` 分隔被正确切分',
      split1.verb === 'card' && split1.parts.length === 3 && split1.parts[1] === '正面',
      JSON.stringify(split1.parts))
    const split2 = agent.splitStudyArgs('due 生物化学_上册 final')
    check('无 `|` 时按空白切分',
      split2.verb === 'due' && split2.parts.join(',') === '生物化学_上册,final',
      JSON.stringify(split2.parts))
    check('空输入得到空 verb', agent.splitStudyArgs('   ').verb === '')

    const help = await agent.handleStudyCommand(deps, 'help')
    check('/study help 是 success 且列出全部子命令',
      help.kind === 'success' && ['due', 'search', 'card', 'mistake', 'subjects'].every((v) => help.text.includes(v)))

    const subjects = await agent.handleStudyCommand(deps, 'subjects')
    check('/study subjects 列出学科', subjects.kind === 'success' && subjects.text.includes('生物化学_上册'))

    const dueCmd = await agent.handleStudyCommand(deps, 'due 生物化学_上册 final')
    check('/study due 数字与工具一致',
      dueCmd.kind === 'success' && dueCmd.text.includes('到期 250 张'), dueCmd.text.split('\n')[1] ?? '')
    check('/study due 标注「按参数」', dueCmd.text.includes('(按参数)'), dueCmd.text.split('\n')[0] ?? '')

    const dueBad = await agent.handleStudyCommand(deps, 'due')
    check('/study due 缺学科给用法', dueBad.kind === 'error' && /用法/.test(dueBad.text), dueBad.text)

    const searchCmd = await agent.handleStudyCommand(deps, 'search 单糖 生物化学_上册')
    check('/study search 有命中', searchCmd.kind === 'success' && /命中 \d+ 条/.test(searchCmd.text),
      searchCmd.text.split('\n')[0] ?? '')

    const cardCmd = await agent.handleStudyCommand(deps, 'card 生物化学_上册 | 三羧酸循环在哪 | 线粒体基质')
    check('/study card 建卡成功',
      cardCmd.kind === 'success' && /已加入待审核：desk\//.test(cardCmd.text), cardCmd.text)

    const cardBad = await agent.handleStudyCommand(deps, 'card 生物化学_上册 | 只有正面')
    check('/study card 缺背面给用法', cardBad.kind === 'error' && /用法/.test(cardBad.text), cardBad.text)

    const mistakeCmd = await agent.handleStudyCommand(deps, 'mistake 生物化学_上册 | 麦芽糖由哪两分子单糖组成 | 两分子葡萄糖 | 知识缺口')
    check('/study mistake 记题成功',
      mistakeCmd.kind === 'success' && /已记错题：mistake\//.test(mistakeCmd.text), mistakeCmd.text)

    const unknown = await agent.handleStudyCommand(deps, 'frobnicate')
    check('未知子命令报错并附帮助',
      unknown.kind === 'error' && /不认识的子命令/.test(unknown.text) && unknown.text.includes('/study due'))

    const badSubject = await agent.handleStudyCommand(deps, 'due 物理学')
    check('未知学科经命令面报错', badSubject.kind === 'error' && /没有学科/.test(badSubject.text), badSubject.text)

    check('命令返回值只含 kind/text（宿主校验通过）',
      Object.keys(help).every((k) => k === 'kind' || k === 'text'), Object.keys(help).join(','))
  } finally {
    try { db.close() } catch { /* 已关闭 */ }
    if (!KEEP) rmSync(work, { recursive: true, force: true })
    else console.log(`\n  (保留临时库 ${work})`)
  }

  console.log('─'.repeat(64))
  if (failures.length === 0) {
    console.log(`全绿：${pass}/${pass} 项通过`)
    return 0
  }
  console.log(`失败 ${failures.length} 项（通过 ${pass}）`)
  for (const f of failures) console.log(`  ✗ ${f}`)
  return 1
}

process.exit(await main())
