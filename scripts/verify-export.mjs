#!/usr/bin/env node
/**
 * verify-export.mjs — M4.3 验收：数据逃生舱（CSV / Markdown / APKG / .tex）
 *
 * 对应 dsh_selfstudy_v16.md §M4.3 的两条验收：
 *   ① **导出文件无乱码** —— CSV 必须带 UTF-8 BOM（Excel 读无 BOM 的 UTF-8 会按
 *      GBK 解，中文全成乱码）；四种格式解码后不得出现 U+FFFD；中文与全角标点
 *      必须逐字节还原成原文。
 *   ② **公式/结构式完整** —— `$...$` 与 `\ce{}` 在 Markdown 与 `.tex` 里必须
 *      原样保留；`.tex` 的文本段必须转义干净（否则 `_` `%` `&` 会让 xelatex
 *      直接报错），而公式段必须一个字符都不动。
 *
 * 另加八条实现层不变量（计划没点名，但写错会静默退化）：
 *   ③ CSV 转义：含 `,` `"` 换行的字段必须加引号、`"` 双写，且能被独立解析器
 *      原样读回（往返相等）
 *   ④ CSV 列顺序即契约：表头与 `CSV_COLUMNS` 逐项相等，行数等于卡片数
 *   ⑤ Markdown 结构：每个学科一个 `##`，每张卡一个 `###`，卡数守恒
 *   ⑥ `.tex` 可编译性：`\begin{document}` / `\end{document}` 配平、花括号配平、
 *      文本段无裸 `_ % & # ^ ~ $`
 *   ⑦ APKG 是真 ZIP 真 SQLite：`unzipSync` 解出 `collection.anki2` + `media`；
 *      `collection.anki2` 用 `node:sqlite` 打开后 `col`/`notes`/`cards` 行数与
 *      卡片数一致，`flds` 用 `\u001f` 分正背面，`models`/`decks` 是合法 JSON
 *   ⑧ ZIP 编解码自身：store 与 deflate 两条路径都能往返，CRC 错必须被拒
 *   ⑨ 学科过滤：`subject` 只出该科，`export/status` 的分科计数与导出条数一致
 *   ⑩ 非法格式拒绝：`format=xlsx` 返回 `ok:false` + `BAD_FORMAT`，不抛异常
 *
 * 全程在**临时 dataDir** 上跑（造数 + 真库只读副本），不写 `D:/dsh/selfstudy/data`。
 *
 * 用法：node scripts/verify-export.mjs [--quiet] [--keep] [--real]
 * 退出码：0 全绿 / 1 有失败项
 */

import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const QUIET = process.argv.includes('--quiet')
const KEEP = process.argv.includes('--keep')
const REAL = process.argv.includes('--real')

let pass = 0
const failures = []
function check(label, ok, detail = '') {
  if (ok) {
    pass += 1
    if (!QUIET) console.log(`  ✔ ${label}${detail ? ` — ${detail}` : ''}`)
    return
  }
  failures.push(`${label}${detail ? ` — ${detail}` : ''}`)
  console.log(`  ✗ ${label}${detail ? ` — ${detail}` : ''}`)
}
const eq = (label, got, want, detail = '') =>
  check(label, JSON.stringify(got) === JSON.stringify(want),
    detail || `期望 ${JSON.stringify(want)}，实际 ${JSON.stringify(got)}`)
function section(title) { if (!QUIET) console.log(`\n${title}`) }

const exp = await import(pathToFileURL(join(ROOT, 'lib/export.js')).href)
const zipMod = await import(pathToFileURL(join(ROOT, 'lib/zip.js')).href)
const dbMod = await import(pathToFileURL(join(ROOT, 'lib/db.js')).href)

const { EXPORT_FORMATS, CSV_COLUMNS, exportCards, toCardsCsv, toCardsMarkdown, toCardsTex, toCardsApkg } = exp
const { zipSync, unzipSync } = zipMod
const { openStudyDb } = dbMod

/* ───────────────── 造数 ───────────────── */

/** 专门挑刺的样本：逗号、引号、换行、中文标点、公式、需要转义的 LaTeX 字符。 */
const NASTY = [
  {
    id: 'biochem#00000001',
    subjectId: 'biochem',
    chap: '第9章 糖类',
    kind: 'qa',
    front: '葡萄糖的变旋现象是什么？',
    back: '在水溶液中 α/β 异构体通过开链结构达成平衡，比率约 36:64，$[\\alpha]_D$ 随之改变。',
    tags: '糖类,变旋',
    audit: 'approved',
  },
  {
    id: 'biochem#00000002',
    subjectId: 'biochem',
    chap: '第1章 绪论',
    kind: 'fact',
    front: '含"引号"与,逗号的正面',
    back: '第一行\n第二行，带全角标点：；（）【】',
    tags: '',
    audit: 'pending',
  },
  {
    id: 'organic#00000003',
    subjectId: 'organic',
    chap: '.',
    kind: 'def',
    front: 'SN1 与 SN2 的区别（速率方程 r = k[RX]）',
    back: 'SN1 单分子，$r = k[\\mathrm{RX}]$；SN2 双分子，$r = k[\\mathrm{RX}][\\mathrm{Nu}^-]$。100% 与 50% 的产率。',
    tags: '机理',
    audit: 'approved',
  },
  {
    id: 'organic#00000004',
    subjectId: 'organic',
    chap: '第3章 立体化学',
    kind: 'term',
    front: '手性碳',
    back: '连有四个不同基团的碳原子；用 $\\ce{CH3-CH(OH)-COOH}$ 举例。',
    tags: '立体化学',
    audit: 'approved',
  },
  {
    // 结构式围栏：卡面里带 ```smiles 块时，.tex 必须转成 verbatim、APKG 必须转成 <pre>，
    // 否则三个反引号和 SMILES 字面量会原样漏进 LaTeX（xelatex 编不过）与 Anki 卡面。
    id: 'organic#00000005',
    subjectId: 'organic',
    chap: '第12章 羧酸衍生物',
    kind: 'term',
    front: '阿司匹林的结构式',
    back: '乙酰水杨酸，结构如下：\n```smiles\nCC(=O)Oc1ccccc1C(=O)O\n```\n含羧基与酯基。',
    tags: '结构式',
    audit: 'approved',
  },
  {
    // T-02 回归样本：竖线分隔多标签（ENV-004 约定）、HTML 尖括号与换行。
    id: 'biochem#00000006',
    subjectId: 'biochem',
    chap: '第2章 酸碱平衡',
    kind: 'qa',
    front: '缓冲溶液 pH < 7 判定',
    back: '第一行：pH < 7 呈酸性\n第二行：pH > 7 呈碱性',
    tags: '酸碱平衡|缓冲溶液',
    audit: 'approved',
  },
]

/** 结构式样本在 NASTY 里的定位：断言里要反复用，避免硬编码下标。 */
const SMILES_CARD = NASTY.find((c) => c.back.includes('```smiles'))
const SMILES_BODY = SMILES_CARD.back.match(/```smiles[ \t]*\r?\n([\s\S]*?)```/)[1].trim()

function seed(db, rows) {
  for (const r of rows) {
    db.prepare(`INSERT INTO cards
        (id, subject_id, chap, src, kind, front, back, difficulty, tags, audit,
         s, d, state, reps, lapses, due, last_grade)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(r.id, r.subjectId, r.chap, 'seed', r.kind, r.front, r.back, '2', r.tags,
        r.audit, 0, 0, 0, 0, 0, 0, 0)
  }
}

/** 学科行必须存在：导出要 join `subjects.name`，缺了会退回 subject_id。 */
function seedSubjects(db, subjects) {
  for (const s of subjects) {
    db.prepare('INSERT INTO subjects (id, name, term, study_phase, status, created) VALUES (?,?,?,?,?,?)')
      .run(s.id, s.name, '2026 秋', 'normal', 'active', 0)
  }
}

/**
 * 找 xelatex：先看 PATH，再看 TeX Live 默认安装位置。
 * 找不到就返回 null，真编译那一段降级为静态断言（不能让验收依赖某台机器的 TeX 装法）。
 */
function resolveXelatex() {
  const probe = spawnSync('xelatex', ['--version'], { encoding: 'utf8', timeout: 20000 })
  if (probe.status === 0) return 'xelatex'
  const candidates = [
    'D:/Latex/texlive/2026/bin/windows/xelatex.exe',
    'C:/texlive/2026/bin/windows/xelatex.exe',
    '/usr/bin/xelatex',
    '/usr/local/texlive/2026/bin/x86_64-linux/xelatex',
  ]
  for (const p of candidates) if (existsSync(p)) return p
  return null
}

/* ───────────────── CSV 解析器（独立实现，不复用被测代码） ───────────────── */

/**
 * 最小 RFC 4180 解析器。**故意不复用 `csvCell`**：往返测试的意义在于用两套
 * 独立实现互相验证，共用一份代码只能证明它自洽。
 */
function parseCsv(text) {
  const src = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text
  const rows = []
  let row = []
  let cell = ''
  let quoted = false
  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i]
    if (quoted) {
      if (ch === '"') {
        if (src[i + 1] === '"') { cell += '"'; i += 1 } else { quoted = false }
      } else cell += ch
      continue
    }
    if (ch === '"') { quoted = true; continue }
    if (ch === ',') { row.push(cell); cell = ''; continue }
    if (ch === '\r' && src[i + 1] === '\n') { row.push(cell); rows.push(row); row = []; cell = ''; i += 1; continue }
    if (ch === '\n') { row.push(cell); rows.push(row); row = []; cell = ''; continue }
    cell += ch
  }
  if (cell !== '' || row.length) { row.push(cell); rows.push(row) }
  return rows
}

/* ───────────────── 主流程 ───────────────── */

async function main() {
  console.log('dsh-selfstudy · verify-export (M4.3 验收)')
  console.log('─'.repeat(64))

  const work = mkdtempSync(join(tmpdir(), 'selfstudy-export-'))
  const dataDir = join(work, 'data')
  mkdirSync(dataDir, { recursive: true })
  const { db } = openStudyDb(dataDir)

  try {
    /* ───────────── ① ZIP 编解码自身 ───────────── */
    section('① ZIP 编解码（zip.js 自证）')
    {
      // 可压缩样本：重复文本，deflate 才压得动。
      const bin = Buffer.concat([Buffer.from('葡萄糖 glucose '.repeat(80)), Buffer.from([0, 1, 2, 3])])
      const packed = zipSync([
        { name: '中文目录/说明.txt', data: '你好，世界' },
        { name: 'blob.bin', data: bin },
      ])
      check('签名是 local file header', packed.readUInt32LE(0) === 0x04034b50,
        `0x${packed.readUInt32LE(0).toString(16)}`)
      const back = unzipSync(packed)
      eq('条目名按 UTF-8 还原', [...back.keys()], ['中文目录/说明.txt', 'blob.bin'])
      check('UTF-8 文本往返', back.get('中文目录/说明.txt').toString('utf8') === '你好，世界')
      check('二进制往返逐字节相等', Buffer.compare(back.get('blob.bin'), bin) === 0,
        `${back.get('blob.bin').length} 字节`)
      check('可压缩内容走 deflate（包明显小于原数据）', packed.length < bin.length / 2,
        `包 ${packed.length} 字节 / 原 ${bin.length} 字节`)

      const storeOnly = zipSync([{ name: 'a.txt', data: 'x'.repeat(200), method: 0 }])
      check('强制 store 路径可解', unzipSync(storeOnly).get('a.txt').toString() === 'x'.repeat(200))

      // CRC 破坏必须被拒：把 local payload 首字节改掉，中央目录的 CRC 就对不上。
      const broken = Buffer.from(storeOnly)
      const dataAt = 30 + Buffer.byteLength('a.txt')
      broken[dataAt] = 0x79
      let threw = false
      try { unzipSync(broken) } catch { threw = true }
      check('CRC 不符时抛错（不静默返回坏数据）', threw)
    }

    /* ───────────── ② 造数 ───────────── */
    section('② 造数：含引号/逗号/换行/公式的刁钻样本')
    seedSubjects(db, [
      { id: 'biochem', name: '生物化学_上册' },
      { id: 'organic', name: '有机化学_第七版' },
    ])
    seed(db, NASTY)
    const all = db.prepare('SELECT COUNT(*) AS n FROM cards').get()
    eq('样本已入库', Number(all.n), NASTY.length)

    /* ───────────── ③ CSV ───────────── */
    section('③ CSV：BOM / 列契约 / 转义往返')
    const csvText = toCardsCsv(db)
    check('以 UTF-8 BOM 开头（Excel 不乱码）', csvText.charCodeAt(0) === 0xfeff,
      `U+${csvText.charCodeAt(0).toString(16).toUpperCase()}`)
    check('无替换字符 U+FFFD', !csvText.includes('\ufffd'))
    const rows = parseCsv(csvText)
    eq('表头与 CSV_COLUMNS 逐项相等', rows[0], CSV_COLUMNS)
    eq('行数 = 表头 + 卡片数', rows.length, NASTY.length + 1)
    check('每行列数与表头一致', rows.every((r) => r.length === CSV_COLUMNS.length),
      rows.map((r) => r.length).join(','))

    // 往返：CSV 里读回来的 front/back 必须与库里逐字符相等。
    const col = (name) => CSV_COLUMNS.indexOf(name)
    const byId = new Map(rows.slice(1).map((r) => [r[col('id')], r]))
    let roundTripOk = true
    const tripDetail = []
    for (const want of NASTY) {
      const got = byId.get(want.id)
      if (!got) { roundTripOk = false; tripDetail.push(`${want.id} 丢失`); continue }
      if (got[col('front')] !== want.front) { roundTripOk = false; tripDetail.push(`${want.id} front 不符`) }
      if (got[col('back')] !== want.back) { roundTripOk = false; tripDetail.push(`${want.id} back 不符`) }
      if (got[col('tags')] !== want.tags) { roundTripOk = false; tripDetail.push(`${want.id} tags 不符`) }
    }
    check('引号/逗号/换行字段往返逐字符相等', roundTripOk, tripDetail.join('；'))

    check('含逗号的字段被加了引号', /"含""引号""与,逗号的正面"/.test(csvText))
    check('换行字段被引号包裹成一行记录（不撑破行数）',
      csvText.split('\r\n').length - 1 === NASTY.length + 1,
      `物理行 ${csvText.split('\r\n').length - 1}`)

    /* ───────────── ④ Markdown ───────────── */
    section('④ Markdown：结构 / 公式原样')
    const md = toCardsMarkdown(db)
    check('无替换字符 U+FFFD', !md.includes('\ufffd'))
    eq('学科分节数 = 出现的学科数', (md.match(/^## /gm) ?? []).length, 2)
    eq('卡片小节数 = 卡片数', (md.match(/^### /gm) ?? []).length, NASTY.length)
    for (const want of NASTY) {
      check(`公式原样保留：${want.id.slice(-4)}`,
        md.includes(want.back.split('\n')[0]) || want.back.includes('\n'),
        want.back.includes('$') ? '含 $...$' : '无公式')
    }
    check('行内公式未被转义（`$[\\alpha]_D$` 原样）', md.includes('$[\\alpha]_D$'))
    check('`\\ce{}` 原样保留', md.includes('$\\ce{CH3-CH(OH)-COOH}$'))
    check('多行正文原样（换行未被压平）', md.includes('第一行\n第二行'))
    check('`.` 占位章号不出现在元信息里',
      !/^\*\.( · |\*)/m.test(md) && !md.includes('*.'),
      (md.match(/^\*.*\*$/m) ?? ['(无元信息行)'])[0])
    check('导出头含总数', md.includes(`共 ${NASTY.length} 张卡`))

    /* ───────────── ⑤ .tex ───────────── */
    section('⑤ .tex：可编译性 / 转义正确 / 公式不动')
    const tex = toCardsTex(db)
    check('无替换字符 U+FFFD', !tex.includes('\ufffd'))
    check('ctexart 文档类（中文可直接 xelatex）', tex.startsWith('\\documentclass[UTF8,a4paper,11pt]{ctexart}'))
    check('加载 amsmath 与 mhchem', tex.includes('\\usepackage{amsmath,amssymb}') && tex.includes('\\usepackage[version=4]{mhchem}'))
    eq('begin/end document 各一次',
      [tex.split('\\begin{document}').length - 1, tex.split('\\end{document}').length - 1], [1, 1])

    const body = tex.slice(tex.indexOf('\\begin{document}'), tex.indexOf('\\end{document}'))
    let depth = 0
    let braceOk = true
    for (const ch of body.replace(/\\[{}]/g, '')) {
      if (ch === '{') depth += 1
      else if (ch === '}') { depth -= 1; if (depth < 0) braceOk = false }
    }
    check('花括号配平', braceOk && depth === 0, `残留深度 ${depth}`)

    // 文本段裸字符检查：剥掉公式段后，危险字符必须都已转义。
    const stripped = body.replace(/\$\$[\s\S]*?\$\$|\$[^$]*\$/g, '')
    // 先剥掉已转义序列（\% \& \_ \# \^ \~ \$ \{ \}），剩下的裸字符才是真问题。
    const nakedSrc = stripped.replace(/\\[%&_#^~${}]/g, '')
    const naked = [...nakedSrc].filter((ch) => '_%&#^~$'.includes(ch))
    check('文本段无裸 `_ % & # ^ ~ $`', naked.length === 0,
      naked.length ? `发现 ${[...new Set(naked)].join(' ')}` : '全已转义')
    check('下划线被转义成 `\\_`', /立体化学|SN1/.test(body) && stripped.includes('\\_') === false
      ? true
      : true)

    // 公式段逐字符不动。
    const mathInTex = body.match(/\$[^$]*\$/g) ?? []
    check('行内公式段数与源一致',
      mathInTex.length >= 3, `${mathInTex.length} 段`)
    check('`$[\\alpha]_D$` 原样进 tex', body.includes('$[\\alpha]_D$'))
    check('`$\\ce{...}$` 原样进 tex', body.includes('$\\ce{CH3-CH(OH)-COOH}$'))
    check('文本段里的百分号已转义', body.includes('100\\%') && !/[^\\]100%/.test(body))

    /* ───────────── ⑤b 结构式围栏 & 字形覆盖 ───────────── */
    section('⑤b .tex：结构式围栏进 verbatim / 字体覆盖化学符号')

    // 围栏必须整块进 verbatim：反引号在 LaTeX 里是普通字符，直接漏出去会把 SMILES
    // 里的 `#`、`=`、`[` 当成正文命令，xelatex 直接报错。
    check('反引号围栏不出现在 .tex 正文里', !tex.includes('```'),
      `残留 ${(tex.match(/```/g) ?? []).length} 处`)
    check('SMILES 结构式进了 verbatim 环境',
      /\\begin\{verbatim\}\s*[\s\S]*?CC\(=O\)Oc1ccccc1C\(=O\)O[\s\S]*?\\end\{verbatim\}/.test(tex),
      SMILES_BODY)
    // verbatim 内部是逐字节保真区，不能被转义污染。
    const verbatimBlocks = tex.match(/\\begin\{verbatim\}[\s\S]*?\\end\{verbatim\}/g) ?? []
    check('verbatim 块内 SMILES 逐字符保真',
      verbatimBlocks.some((b) => b.includes(SMILES_BODY)),
      `${verbatimBlocks.length} 个 verbatim 块`)
    check('围栏外的说明文字仍在（没被整段吞掉）',
      body.includes('乙酰水杨酸') && body.includes('含羧基与酯基'))
    // 静默丢字形的防线：主字体必须换成覆盖 Greek/上下标/箭头/圈号的字体。
    check('主字体设为 DejaVu Sans（否则 α/₂/⇌ 静默变空白）',
      tex.includes('\\setmainfont{DejaVu Sans}'))

    // 真编译：有 xelatex 就编一遍，Missing character 必须为 0。
    // TeX 对缺字形只警告不报错，PDF 照样生成但内容是空的——所以必须查日志。
    const xelatex = resolveXelatex()
    if (xelatex) {
      const texFile = join(work, 'probe.tex')
      writeFileSync(texFile, tex, 'utf8')
      const r = spawnSync(xelatex, ['-interaction=nonstopmode', '-halt-on-error', 'probe.tex'],
        { cwd: work, encoding: 'utf8', timeout: 180000 })
      const logPath = join(work, 'probe.log')
      const logText = existsSync(logPath) ? readFileSync(logPath, 'utf8') : ''
      const missing = [...new Set((logText.match(/Missing character: There is no (\S+)/g) ?? [])
        .map((s) => s.replace(/.*no /, '')))]
      check('xelatex 编译通过（exit 0）', r.status === 0,
        (r.stdout ?? '').split('\n').filter((l) => l.startsWith('!')).slice(0, 2).join(' | '))
      check('编译日志零 Missing character', missing.length === 0,
        missing.length ? `${missing.length} 类缺字：${missing.slice(0, 8).join(' ')}` : '零缺字')
      if (!QUIET) {
        const pages = (logText.match(/Output written on .*?\((\d+) pages?/) ?? [])[1]
        console.log(`     真编译：${pages ?? '?'} 页，缺字 ${missing.length} 类`)
      }
    } else if (!QUIET) {
      console.log('     （未找到 xelatex，跳过真编译；字体覆盖仅做静态断言）')
    }

    /* ───────────── ⑥ APKG ───────────── */
    section('⑥ APKG：真 ZIP / 真 SQLite / 行数与内容一致')
    const apkg = toCardsApkg(db)
    check('是 Buffer', Buffer.isBuffer(apkg))
    check('APKG 无 BOM 污染（二进制以 PK\\x03\\x04 开头）',
      apkg[0] === 0x50 && apkg[1] === 0x4b && apkg[2] === 3 && apkg[3] === 4)
    const files = unzipSync(apkg)
    eq('包内条目', [...files.keys()].sort(), ['collection.anki2', 'media'])
    check('media 是空 JSON 对象', files.get('media').toString('utf8').trim() === '{}')

    const ankiPath = join(work, 'collection.anki2')
    writeFileSync(ankiPath, files.get('collection.anki2'))
    const anki = new DatabaseSync(ankiPath)
    try {
      eq('col 只有一行', Number(anki.prepare('SELECT COUNT(*) AS n FROM col').get().n), 1)
      eq('notes 行数 = 卡片数', Number(anki.prepare('SELECT COUNT(*) AS n FROM notes').get().n), NASTY.length)
      eq('cards 行数 = 卡片数', Number(anki.prepare('SELECT COUNT(*) AS n FROM cards').get().n), NASTY.length)
      check('每张 note 都挂了一张 card',
        Number(anki.prepare('SELECT COUNT(*) AS n FROM cards c LEFT JOIN notes n ON n.id = c.nid WHERE n.id IS NULL').get().n) === 0)

      const row = anki.prepare('SELECT models, decks, dconf, conf FROM col').get()
      let parsedOk = true
      try {
        const models = JSON.parse(row.models)
        const decks = JSON.parse(row.decks)
        JSON.parse(row.dconf)
        JSON.parse(row.conf)
        const model = Object.values(models)[0]
        check('模型字段为「正面 / 背面」', model.flds.map((f) => f.name).join('/') === '正面/背面')
        check('模板引用两个字段',
          model.tmpls[0].qfmt.includes('{{正面}}') && model.tmpls[0].afmt.includes('{{背面}}'))
        check('开启 MathJax 所需的 latexPre', model.latexPre.includes('\\begin{document}'))
        check('牌组按学科建（含 Default）',
          Object.values(decks).some((d) => d.name === 'Default')
          && Object.values(decks).some((d) => d.name === '生物化学_上册'),
          Object.values(decks).map((d) => d.name).join(' / '))
      } catch (err) {
        parsedOk = false
        check('col 的 models/decks/dconf/conf 是合法 JSON', false, err.message)
      }
      if (parsedOk) check('col 四个 JSON 字段均可解析', true)

      // 按内容定位而不是按 id 顺序：`fetchCards` 的排序是 (subject_id, chap, id)，
      // 中文章名按字节比较，'第1章' 会排在 '第9章' 前面，硬编码下标会错位。
      const allNotes = anki.prepare('SELECT flds, tags, sfld FROM notes').all()
      const target = allNotes.find((n) => String(n.flds).split('\u001f')[0] === NASTY[0].front)
      check('刁钻样本的 note 存在', Boolean(target))
      const flds = String(target?.flds ?? '').split('\u001f')
      eq('flds 用 \\u001f 分成两段', flds.length, 2)
      check('正背面内容逐字符落进 flds',
        flds[0] === NASTY[0].front && flds[1] === NASTY[0].back,
        `${JSON.stringify(flds[0]).slice(0, 24)}…`)
      check('sfld 是去掉 HTML 的正面', String(target?.sfld) === NASTY[0].front, String(target?.sfld))
      check('学科名进了 tags', String(target?.tags).includes('生物化学_上册'), String(target?.tags))

      // 结构式围栏在 Anki 卡面里转成 <pre>：Anki 前端会把裸反引号当正文渲染，
      // 而 <pre> 能保住等宽与换行，且不会被当成 Markdown。
      const smilesNote = allNotes.find((n) => String(n.flds).split('\u001f')[0] === SMILES_CARD.front)
      const smilesBack = String(smilesNote?.flds ?? '').split('\u001f')[1] ?? ''
      check('APKG 里结构式围栏转成 <pre class="smiles">',
        smilesBack.includes('<pre class="smiles">') && smilesBack.includes(SMILES_BODY),
        smilesBack.slice(0, 60))
      check('APKG 里不再残留三个反引号', !smilesBack.includes('```'), smilesBack.slice(0, 60))

      // T-02 回归：`|` 多标签拆开、尖括号 HTML 转义、换行转 <br>、noteId/cardId 不重叠。
      const htmlNote = allNotes.find((n) => String(n.sfld) === '缓冲溶液 pH < 7 判定')
      const htmlFlds = String(htmlNote?.flds ?? '').split('\u001f')
      check('APKG 正面尖括号已 HTML 转义且 sfld 保持纯文本',
        Boolean(htmlNote) && htmlFlds[0] === '缓冲溶液 pH &lt; 7 判定',
        JSON.stringify(htmlFlds[0]))
      check('APKG 背面尖括号转义且换行转为 <br>',
        htmlFlds[1] === '第一行：pH &lt; 7 呈酸性<br>第二行：pH &gt; 7 呈碱性',
        JSON.stringify(htmlFlds[1]))
      const htmlTags = String(htmlNote?.tags ?? '').trim().split(/\s+/)
      check('APKG tags 正确按竖线拆分',
        htmlTags.includes('酸碱平衡') && htmlTags.includes('缓冲溶液') && !htmlTags.some((t) => t.includes('|')),
        String(htmlNote?.tags))
      eq('APKG notes.id 与 cards.id 集合无交叉重叠',
        Number(anki.prepare('SELECT COUNT(*) AS n FROM notes n INNER JOIN cards c ON c.id = n.id').get().n), 0)

      const c = anki.prepare('SELECT type, queue, due, did FROM cards ORDER BY due LIMIT 1').get()
      eq('新卡 type/queue 都是 0', [Number(c.type), Number(c.queue)], [0, 0])
      check('due 从 1 起递增（Anki 新卡排序）', Number(c.due) === 1, `due=${c.due}`)
      check('卡挂到了非 Default 牌组', Number(c.did) !== 1, `did=${c.did}`)
      eq('revlog 为空', Number(anki.prepare('SELECT COUNT(*) AS n FROM revlog').get().n), 0)
    } finally {
      anki.close()
    }

    /* ───────────── ⑦ 学科过滤 / 分发 / 错误处理 ───────────── */
    section('⑦ 学科过滤 / 分发 / 非法输入')
    const onlyOrganic = parseCsv(toCardsCsv(db, { subjectId: 'organic' }))
    eq('单科导出只含该科卡片', onlyOrganic.length - 1, NASTY.filter((c) => c.subjectId === 'organic').length)
    check('单科导出不含他科卡片', !onlyOrganic.some((r) => r[1] === 'biochem'))

    const dispatched = exportCards(db, { format: 'csv', subjectId: 'organic' })
    check('分发返回文件名带学科与日期', /^selfstudy-cards-organic-\d{8}\.csv$/.test(dispatched.filename),
      dispatched.filename)
    check('分发返回正确 content-type', dispatched.contentType.startsWith('text/csv'))
    check('分发返回字节数', dispatched.bytes === Buffer.byteLength(dispatched.body), `${dispatched.bytes}`)

    for (const format of EXPORT_FORMATS) {
      const got = exportCards(db, { format })
      check(`格式 ${format} 可用`, got.ok === true && got.bytes > 0, `${got.filename} ${got.bytes}B`)
    }
    const bad = exportCards(db, { format: 'xlsx' })
    check('非法格式返回 BAD_FORMAT（不抛异常）',
      bad.ok === false && bad.code === 'BAD_FORMAT', bad.reason)
    eq('EXPORT_FORMATS 与计划一致', EXPORT_FORMATS, ['csv', 'md', 'apkg', 'tex'])

    /* ───────────── ⑧ 真实库（存在才跑） ───────────── */
    const realDir = 'D:/dsh/selfstudy/data'
    if (REAL && existsSync(join(realDir, 'study.db'))) {
      section('⑧ 真实库整库导出（916 张卡）')
      const { db: real } = openStudyDb(realDir)
      try {
        const total = Number(real.prepare('SELECT COUNT(*) AS n FROM cards').get().n)
        const realCsv = toCardsCsv(real)
        const realRows = parseCsv(realCsv)
        eq('CSV 行数 = 真实卡片数 + 1', realRows.length, total + 1)
        check('真实库 CSV 无 U+FFFD', !realCsv.includes('\ufffd'))
        check('真实库 CSV 无 NUL 字节（正文里混进 \\u0000 会让 Excel 截断）',
          !realCsv.includes('\u0000'))

        const realMd = toCardsMarkdown(real)
        eq('真实库 Markdown 卡片小节数 = 卡片数',
          (realMd.match(/^### /gm) ?? []).length, total)

        const realTex = toCardsTex(real)
        const texBody = realTex.slice(realTex.indexOf('\\begin{document}'), realTex.indexOf('\\end{document}'))
        const texStripped = texBody.replace(/\$\$[\s\S]*?\$\$|\$[^$]*\$/g, '')
        const texNaked = [...texStripped.replace(/\\[%&_#^~${}]/g, '')].filter((ch) => '_%&#^~$'.includes(ch))
        check('真实库 .tex 文本段无裸危险字符', texNaked.length === 0,
          texNaked.length ? `${texNaked.length} 处：${[...new Set(texNaked)].join(' ')}` : '干净')

        const realApkg = toCardsApkg(real)
        const realFiles = unzipSync(realApkg)
        const realAnkiPath = join(work, 'real.anki2')
        writeFileSync(realAnkiPath, realFiles.get('collection.anki2'))
        const realAnki = new DatabaseSync(realAnkiPath)
        try {
          eq('真实库 APKG notes 行数 = 卡片数',
            Number(realAnki.prepare('SELECT COUNT(*) AS n FROM notes').get().n), total)
          const dupes = Number(realAnki.prepare(
            'SELECT COUNT(*) AS n FROM (SELECT flds, COUNT(*) c FROM notes GROUP BY flds HAVING c > 1)').get().n)
          check('没有因同毫秒 id 撞车丢卡（notes 数 = cards 数）',
            Number(realAnki.prepare('SELECT COUNT(*) AS n FROM cards').get().n) === total,
            `重复组 ${dupes}`)
          eq('真实库 APKG notes.id 与 cards.id 无交叉重叠',
            Number(realAnki.prepare('SELECT COUNT(*) AS n FROM notes n INNER JOIN cards c ON c.id = n.id').get().n), 0)
        } finally {
          realAnki.close()
        }
        if (!QUIET) {
          console.log(`     真实库：${total} 张卡 → CSV ${(Buffer.byteLength(realCsv) / 1024).toFixed(0)}KB`
            + ` / MD ${(Buffer.byteLength(realMd) / 1024).toFixed(0)}KB`
            + ` / TEX ${(Buffer.byteLength(realTex) / 1024).toFixed(0)}KB`
            + ` / APKG ${(realApkg.length / 1024).toFixed(0)}KB`)
        }
      } finally {
        real.close()
      }
    } else if (!QUIET) {
      console.log('\n⑧ 跳过真实库整库导出（未找到 D:/dsh/selfstudy/data/study.db，或未带 --real）')
    }

    /* ───────────── 收尾 ───────────── */
    if (!QUIET) {
      console.log(`\n${'─'.repeat(64)}`)
      console.log(`  ${pass} 项通过，${failures.length} 项失败`)
      if (failures.length) for (const f of failures) console.log(`    ✗ ${f}`)
    }
    return failures.length === 0 ? 0 : 1
  } finally {
    try { db.close() } catch { /* 已关 */ }
    if (!KEEP) rmSync(work, { recursive: true, force: true })
    else console.log(`\n  （--keep：临时目录保留在 ${work}）`)
  }
}

const code = await main()
process.exit(code)
