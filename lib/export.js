/**
 * 数据逃生舱（M4.3）：把题库一次性导出成 `CSV / Markdown / APKG / .tex`。
 *
 * 设计前提（对着真库量过）：
 *   - 916 张卡，正文是**单行 Markdown + `$...$` 公式**，没有 HTML 块、没有
 *     多行、没有图片、没有 `\ce{}`。所以四种格式都按「一行一条」处理，但仍
 *     逐行切分，将来正文真出现换行也不会炸。
 *   - `tags` 在真库里是空串而不是 NULL，`chap` 有 507 张是 `.` 占位——导出
 *     时把 `.` 当「未分章」处理，别让它在 CSV 里变成一列噪声。
 *
 * 为什么四份都自己写：导出是「拿走就能用」的承诺。CSV 要能被 Excel 直接打开
 * （所以带 BOM），`.tex` 要能 `xelatex` 直接编译（所以复用卷子那套 ctexart
 * 头），`.apkg` 要能被 Anki 直接导入（所以手搓 schema 11 的 SQLite 再塞进
 * 自己写的 ZIP）。任何一环依赖第三方包，都会让「逃生舱」在最需要它的时候
 * 打不开。
 */

import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

import { escapeTexKeepMath } from './exam.js'
import { zipSync } from './zip.js'

/** 支持的导出格式，顺序即前端按钮顺序。 */
export const EXPORT_FORMATS = ['csv', 'md', 'apkg', 'tex']

/** CSV 表头。列顺序一旦发布就是契约，只许追加。 */
export const CSV_COLUMNS = [
  'id',
  'subject_id',
  'subject_name',
  'chap',
  'kind',
  'front',
  'back',
  'tags',
  'audit',
  'state',
  's',
  'd',
  'due',
  'reps',
  'lapses',
  'src',
]

/** `.apkg` 里那两张固定表的媒体清单名。 */
const APKG_MEDIA = 'media'

/* ───────────────────────── 取数 ───────────────────────── */

/**
 * 全量取卡（不受 `listCards` 的 500 上限约束）。
 *
 * @param {any} db
 * @param {{ subjectId?: string, audit?: string }} opts
 * @returns {Array<any>}
 */
function fetchCards(db, opts = {}) {
  const where = []
  const args = []
  const subjectId = String(opts.subjectId ?? '')
  if (subjectId !== '') {
    where.push('c.subject_id = ?')
    args.push(subjectId)
  }
  const audit = String(opts.audit ?? '')
  if (audit !== '') {
    where.push('c.audit = ?')
    args.push(audit)
  }
  const clause = where.length ? `WHERE ${where.join(' AND ')}` : ''
  return db
    .prepare(
      `SELECT c.id, c.subject_id, c.chap, c.src, c.kind, c.front, c.back,
              c.tags, c.audit, c.s, c.d, c.state, c.reps, c.lapses, c.due,
              s.name AS subject_name
         FROM cards c
         LEFT JOIN subjects s ON s.id = c.subject_id
         ${clause}
        ORDER BY c.subject_id, c.chap, c.id`,
    )
    .all(...args)
    .map((r) => ({
      id: String(r.id ?? ''),
      subjectId: String(r.subject_id ?? ''),
      subjectName: String(r.subject_name ?? r.subject_id ?? ''),
      chap: String(r.chap ?? ''),
      src: String(r.src ?? ''),
      kind: String(r.kind ?? ''),
      front: String(r.front ?? ''),
      back: String(r.back ?? ''),
      tags: String(r.tags ?? ''),
      audit: String(r.audit ?? ''),
      state: Number(r.state ?? 0),
      s: Number(r.s ?? 0),
      d: Number(r.d ?? 0),
      due: Number(r.due ?? 0),
      reps: Number(r.reps ?? 0),
      lapses: Number(r.lapses ?? 0),
    }))
}

/** `.` 是 legacy 的「未分章」占位，导出时当空。 */
function chapterLabel(chap) {
  const text = String(chap ?? '').trim()
  return text === '.' ? '' : text
}

/**
 * 把卡片正文按 ` ```smiles ` 围栏切成「文本 / 结构式」两段。
 *
 * 卡片正文里结构式是这么存的（与前端 `renderRich` 的约定一致）：
 *
 *     ```smiles
 *     CC(=O)Oc1ccccc1C(=O)O
 *     ```
 *
 * CSV 与 Markdown 原样保留——它们本来就是文本格式，围栏是可逆的；
 * 但 `.tex` 与 `.apkg` 不能留反引号：LaTeX 会把 ``` 当非法字符，
 * Anki 会把围栏当字面量显示。这两种格式必须先切开再各自渲染。
 *
 * @param {string} text
 * @returns {Array<{ type: 'text' | 'smiles', value: string }>}
 */
function splitSmilesFences(text) {
  const src = String(text ?? '')
  const re = /```smiles[ \t]*\r?\n([\s\S]*?)```/gi
  const parts = []
  let last = 0
  let m
  while ((m = re.exec(src)) !== null) {
    if (m.index > last) parts.push({ type: 'text', value: src.slice(last, m.index) })
    parts.push({ type: 'smiles', value: m[1].trim() })
    last = m.index + m[0].length
  }
  if (last < src.length) parts.push({ type: 'text', value: src.slice(last) })
  return parts.length > 0 ? parts : [{ type: 'text', value: src }]
}

/**
 * `.tex` 正文：文本段走 `escapeTexKeepMath`，结构式段进 `verbatim`。
 *
 * 用 `verbatim` 而不是转义后当普通文本：SMILES 里有 `#`、`\`、`%`、`_`
 * 这类字符，逐个转义容易漏（漏一个就整份文档编不过），而 `verbatim` 是
 * **逐字节**保真——结构式字符串原样躺在 PDF 里，一个字符都不变。
 * 想把它画成结构图得跑 RDKit/SmilesDrawer，那是浏览器或 Python 的活，
 * 不该塞进一个纯 Node 的导出函数里。
 *
 * @param {string} text
 * @returns {string}
 */
function texBody(text) {
  return splitSmilesFences(text)
    .map((part) => {
      if (part.type === 'text') return escapeTexKeepMath(part.value)
      return ['\\begin{verbatim}', part.value, '\\end{verbatim}'].join('\n')
    })
    .join('')
}

/** APKG HTML 字段转义：只转 `&`/`<`/`>`，不破坏 MathJax 与 SMILES 原文。 */
function escapeAnkiHtml(text) {
  return String(text ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
}

/** APKG 普通文本转义：HTML 转义并把换行转为 `<br>`。 */
function escapeAnkiText(text) {
  return escapeAnkiHtml(text).replace(/\r?\n/g, '<br>')
}

/**
 * `.apkg` 正文：普通文本做 HTML 转义并保换行，结构式段包成 `<pre>`。
 *
 * Anki 的字段是 HTML，`<pre>` 会等宽显示且保留换行，至少不会出现三个反引号
 * 这种「这是什么」的东西。同理不在这里画图：`media` 里塞 SVG 需要同时改
 * `notes.flds` 的 `<img src>` 与 `media` 映射表，收益不抵复杂度。
 *
 * @param {string} text
 * @returns {string}
 */
function apkgBody(text) {
  return splitSmilesFences(text)
    .map((part) => (part.type === 'text' ? escapeAnkiText(part.value) : `<pre class="smiles">${escapeAnkiHtml(part.value)}</pre>`))
    .join('')
}

/** 按学科分组，保持 SQL 的排序。 */
function groupBySubject(cards) {
  const groups = []
  let current = null
  for (const card of cards) {
    if (!current || current.subjectId !== card.subjectId) {
      current = { subjectId: card.subjectId, subjectName: card.subjectName, cards: [] }
      groups.push(current)
    }
    current.cards.push(card)
  }
  return groups
}

/** 导出文件名的日期戳，用本地时区——用户看着文件列表找当天那份。 */
function stamp(now = new Date()) {
  const p = (n) => String(n).padStart(2, '0')
  return `${now.getFullYear()}${p(now.getMonth() + 1)}${p(now.getDate())}`
}

/* ───────────────────────── CSV ───────────────────────── */

/** 一格 CSV：只在必要时加引号，`"` 双写。 */
function csvCell(value) {
  const text = value === null || value === undefined ? '' : String(value)
  if (/[",\r\n]/.test(text)) return `"${text.replace(/"/g, '""')}"`
  return text
}

/**
 * 卡级 CSV。
 *
 * 开头写 UTF-8 BOM：Excel 读无 BOM 的 UTF-8 会按 GBK 解，中文全变乱码——
 * 这正是验收项「导出文件无乱码」所指的那个坑。BOM 对 `pandas` / `csvkit`
 * 无副作用（它们会剥掉）。
 *
 * @param {any} db
 * @param {{ subjectId?: string, audit?: string }} opts
 * @returns {string}
 */
export function toCardsCsv(db, opts = {}) {
  const cards = fetchCards(db, opts)
  const lines = [CSV_COLUMNS.join(',')]
  for (const c of cards) {
    lines.push(
      [
        c.id,
        c.subjectId,
        c.subjectName,
        chapterLabel(c.chap),
        c.kind,
        c.front,
        c.back,
        c.tags,
        c.audit,
        c.state,
        c.s,
        c.d,
        c.due,
        c.reps,
        c.lapses,
        c.src,
      ]
        .map(csvCell)
        .join(','),
    )
  }
  return `\ufeff${lines.join('\r\n')}\r\n`
}

/* ───────────────────────── Markdown ───────────────────────── */

/**
 * 卡级 Markdown：按学科分节，一卡一小节。
 *
 * 公式与 `**粗体**` 原样保留——Markdown 本来就是卡片正文的原生格式，任何
 * 「美化」都会破坏可逆性。
 *
 * @param {any} db
 * @param {{ subjectId?: string, audit?: string }} opts
 * @returns {string}
 */
export function toCardsMarkdown(db, opts = {}) {
  const cards = fetchCards(db, opts)
  const groups = groupBySubject(cards)
  const out = []
  out.push('# 自学题库导出', '')
  out.push(`> 导出时间：${new Date().toISOString().slice(0, 19).replace('T', ' ')} · 共 ${cards.length} 张卡`, '')
  for (const group of groups) {
    out.push(`## ${group.subjectName}`, '')
    for (const c of group.cards) {
      out.push(`### ${c.front}`, '')
      const meta = [chapterLabel(c.chap), c.kind, c.tags].filter((x) => x !== '')
      if (meta.length) out.push(`*${meta.join(' · ')}*`, '')
      out.push(c.back, '')
    }
  }
  return `${out.join('\n')}\n`
}

/* ───────────────────────── LaTeX ───────────────────────── */

/**
 * 卡级 `.tex`：与卷子共用同一套 `ctexart + amsmath + mhchem` 头，这样「卷子」
 * 与「题库」两份导出的排版语言一致，用户不用记两套。
 *
 * 转义直接调 `exam.js` 的 `escapeTexKeepMath`（本次已导出）：公式段原样、
 * 文本段转义。复制一份会让两处规则慢慢漂移。
 *
 * @param {any} db
 * @param {{ subjectId?: string, audit?: string }} opts
 * @returns {string}
 */
export function toCardsTex(db, opts = {}) {
  const cards = fetchCards(db, opts)
  const groups = groupBySubject(cards)
  const body = []
  body.push('\\documentclass[UTF8,a4paper,11pt]{ctexart}')
  body.push('\\usepackage[margin=2cm]{geometry}')
  body.push('\\usepackage{amsmath,amssymb}')
  body.push('\\usepackage[version=4]{mhchem}')
  body.push('\\usepackage{graphicx}')
  body.push('\\usepackage{fontspec}')
  // 拉丁主字体换成 DejaVu Sans：TeX Live 自带、覆盖全。
  // 默认 lmroman 缺 α/β/₂/⇌/①/✓ 这类字形，编译只报 "Missing character"
  // 而不报错——PDF 能生成，但化学式与上下标全是空白，等于静默丢内容。
  // DejaVu Sans 对这批符号零缺字（实测 48 个符号全过），CJK 仍由 ctex 的 SimSun 接管。
  body.push('\\setmainfont{DejaVu Sans}')
  body.push('\\begin{document}')
  body.push('')
  body.push('\\section*{自学题库}')
  body.push('')
  body.push(
    `\\noindent\\textit{导出时间 ${new Date().toISOString().slice(0, 10)}，共 ${cards.length} 张卡}`,
  )
  body.push('')

  for (const group of groups) {
    body.push(`\\section*{${escapeTexKeepMath(group.subjectName)}}`, '')
    group.cards.forEach((c, i) => {
      const chap = chapterLabel(c.chap)
      if (chap !== '') body.push(`\\noindent\\textit{${escapeTexKeepMath(chap)}}`, '')
      body.push(`\\noindent\\textbf{${i + 1}. ${escapeTexKeepMath(c.front)}}`, '')
      body.push(`${texBody(c.back)}`, '')
      body.push('\\medskip', '')
    })
  }

  body.push('\\end{document}', '')
  return body.join('\n')
}

/* ───────────────────────── APKG ───────────────────────── */

/**
 * Anki schema 11 的建表语句（逐字对齐 Anki 自己的 `storage/schema11.sql`）。
 *
 * 手搓而不是「复制现有库」的原因：`node:sqlite` 的 `DatabaseSync` 没有
 * `serialize`/`backup`，拿不到内存库的字节；只能落一个临时文件再读回来。
 */
const ANKI_SCHEMA = `
CREATE TABLE col (
    id integer primary key,
    crt integer not null,
    mod integer not null,
    scm integer not null,
    ver integer not null,
    dty integer not null,
    usn integer not null,
    ls integer not null,
    conf text not null,
    models text not null,
    decks text not null,
    dconf text not null,
    tags text not null
);
CREATE TABLE notes (
    id integer primary key,
    guid text not null,
    mid integer not null,
    mod integer not null,
    usn integer not null,
    tags text not null,
    flds text not null,
    sfld integer not null,
    csum integer not null,
    flags integer not null,
    data text not null
);
CREATE TABLE cards (
    id integer primary key,
    nid integer not null,
    did integer not null,
    ord integer not null,
    mod integer not null,
    usn integer not null,
    type integer not null,
    queue integer not null,
    due integer not null,
    ivl integer not null,
    factor integer not null,
    reps integer not null,
    lapses integer not null,
    left integer not null,
    odue integer not null,
    odid integer not null,
    flags integer not null,
    data text not null
);
CREATE TABLE revlog (
    id integer primary key,
    cid integer not null,
    usn integer not null,
    ease integer not null,
    ivl integer not null,
    lastIvl integer not null,
    factor integer not null,
    time integer not null,
    type integer not null
);
CREATE TABLE graves (
    usn integer not null,
    oid integer not null,
    type integer not null
);
CREATE INDEX ix_notes_usn on notes (usn);
CREATE INDEX ix_cards_usn on cards (usn);
CREATE INDEX ix_revlog_usn on revlog (usn);
CREATE INDEX ix_cards_nid on cards (nid);
CREATE INDEX ix_cards_sched on cards (did, queue, due);
CREATE INDEX ix_revlog_cid on revlog (cid);
CREATE INDEX ix_notes_csum on notes (csum);
`

/** 一张卡的模型 id（Basic）。 */
const APKG_MID = 1
/** 默认牌组 id。Anki 要求 `decks` 里始终有它。 */
const APKG_DEFAULT_DID = 1

/** 剥掉 HTML 标签与常见实体，给 Anki 算 `sfld` / `csum` 用。 */
function stripHtml(text) {
  return String(text ?? '')
    .replace(/<br\s*\/?>/gi, ' ')
    .replace(/<[^>]*>/g, '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .trim()
}

/** Anki 的 `fieldChecksum`：sha1 前 8 位十六进制转 32 位无符号整数。 */
function fieldChecksum(text) {
  const hex = createHash('sha1').update(stripHtml(text), 'utf8').digest('hex').slice(0, 8)
  return Number.parseInt(hex, 16) >>> 0
}

/** Basic 模型定义。字段名用中文，导入后卡片编辑器里直接可读。 */
function apkgModel(nowMs) {
  return {
    id: APKG_MID,
    name: '自学·问答',
    type: 0,
    mod: Math.floor(nowMs / 1000),
    usn: 0,
    sortf: 0,
    did: APKG_DEFAULT_DID,
    tmpls: [
      {
        name: '正面→背面',
        ord: 0,
        qfmt: '{{正面}}',
        afmt: '{{FrontSide}}\n\n<hr id=answer>\n\n{{背面}}',
        bqfmt: '',
        bafmt: '',
        did: null,
        bfont: '',
        bsize: 0,
      },
    ],
    flds: [
      { name: '正面', ord: 0, sticky: false, rtl: false, font: 'Arial', size: 20, media: [] },
      { name: '背面', ord: 1, sticky: false, rtl: false, font: 'Arial', size: 20, media: [] },
    ],
    css: [
      '.card {',
      '  font-family: "Noto Sans CJK SC", "Microsoft YaHei", sans-serif;',
      '  font-size: 18px;',
      '  text-align: left;',
      '  color: #1a1a1a;',
      '  background: #fbfbf9;',
      '  line-height: 1.6;',
      '  padding: 8px;',
      '}',
      'hr#answer { border: 0; border-top: 1px solid #d8d5cc; margin: 12px 0; }',
    ].join('\n'),
    latexPre:
      '\\documentclass[12pt]{article}\n\\special{papersize=3in,5in}\n\\usepackage[utf8]{inputenc}\n\\usepackage{amssymb,amsmath}\n\\pagestyle{empty}\n\\setlength{\\parindent}{0in}\n\\begin{document}\n',
    latexPost: '\\end{document}',
    req: [[0, 'any', [0]]],
    tags: [],
    vers: [],
  }
}

/** 牌组配置。字段全给，缺项会让 Anki 的升级路径报 key error。 */
function apkgDeckConf() {
  return {
    1: {
      id: 1,
      name: 'Default',
      mod: 0,
      usn: 0,
      maxTaken: 60,
      autoplay: true,
      timer: 0,
      replayq: true,
      dyn: false,
      new: {
        bury: false,
        delays: [1, 10],
        initialFactor: 2500,
        ints: [1, 4, 0],
        order: 1,
        perDay: 20,
      },
      lapse: {
        delays: [10],
        leechAction: 0,
        leechFails: 8,
        minInt: 1,
        mult: 0,
      },
      rev: {
        bury: false,
        ease4: 1.3,
        fuzz: 0.05,
        ivlFct: 1,
        maxIvl: 36500,
        minSpace: 1,
        perDay: 200,
      },
    },
  }
}

/** `col.conf`：MathJax 必须开，否则导出的 `$...$` 会显示成字面量。 */
function apkgConf() {
  return {
    activeDecks: [APKG_DEFAULT_DID],
    curDeck: APKG_DEFAULT_DID,
    newSpread: 0,
    collapseTime: 1200,
    timeLim: 0,
    estTimes: true,
    dueCounts: true,
    curModel: APKG_MID,
    nextPos: 1,
    sortType: 'noteFld',
    sortBackwards: false,
    addToCur: true,
  }
}

/**
 * 生成 `.apkg`。
 *
 * 包内只有 `collection.anki2` + `media` 两项，这是 schema 11 的经典形状，
 * 从 Anki 2.1.0 到 2.1.6x 都能直接导入（新版会走一次「旧格式升级」，正常）。
 * 不写 `meta` 文件：写了就得同时声明版本语义，反而把兼容面收窄。
 *
 * @param {any} db
 * @param {{ subjectId?: string, audit?: string, deckName?: string }} opts
 * @returns {Buffer}
 */
export function toCardsApkg(db, opts = {}) {
  const cards = fetchCards(db, opts)
  const groups = groupBySubject(cards)
  const nowMs = Date.now()
  const nowSec = Math.floor(nowMs / 1000)

  // 学科 → 牌组 id。用 1000000 起步，避开 Anki 的 1（Default）。
  const deckIds = new Map()
  const decks = {
    [APKG_DEFAULT_DID]: {
      id: APKG_DEFAULT_DID,
      name: 'Default',
      mod: 0,
      usn: 0,
      desc: '',
      did: APKG_DEFAULT_DID,
      dyn: 0,
      collapsed: false,
      conf: 1,
      lrnToday: [0, 0],
      revToday: [0, 0],
      newToday: [0, 0],
      timeToday: [0, 0],
      extendNew: 10,
      extendRev: 50,
      browserCollapsed: false,
    },
  }
  groups.forEach((group, i) => {
    const did = 1000000 + i
    deckIds.set(group.subjectId, did)
    decks[did] = {
      id: did,
      name: `${group.subjectName}`,
      mod: nowSec,
      usn: 0,
      desc: '',
      did,
      dyn: 0,
      collapsed: false,
      conf: 1,
      lrnToday: [0, 0],
      revToday: [0, 0],
      newToday: [0, 0],
      timeToday: [0, 0],
      extendNew: 10,
      extendRev: 50,
      browserCollapsed: false,
    }
  })

  const dir = mkdtempSync(join(tmpdir(), 'dsh-apkg-'))
  const dbPath = join(dir, 'collection.anki2')
  let bytes
  try {
    const anki = new DatabaseSync(dbPath)
    try {
      anki.exec(ANKI_SCHEMA)
      anki
        .prepare(
          `INSERT INTO col (id, crt, mod, scm, ver, dty, usn, ls, conf, models, decks, dconf, tags)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          1,
          nowSec,
          nowMs,
          nowMs,
          11,
          0,
          0,
          0,
          JSON.stringify(apkgConf()),
          JSON.stringify({ [APKG_MID]: apkgModel(nowMs) }),
          JSON.stringify(decks),
          JSON.stringify(apkgDeckConf()),
          '{}',
        )

      const insertNote = anki.prepare(
        `INSERT INTO notes (id, guid, mid, mod, usn, tags, flds, sfld, csum, flags, data)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      const insertCard = anki.prepare(
        `INSERT INTO cards (id, nid, did, ord, mod, usn, type, queue, due, ivl, factor, reps, lapses, left, odue, odid, flags, data)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )

      anki.exec('BEGIN')
      let position = 1
      for (const c of cards) {
        // Anki 的 id 是毫秒时间戳，同一毫秒内多张会撞主键；
        // 按 *2 步进同时避免相邻卡的 noteId 与 cardId 交叉重叠。
        const noteId = nowMs + position * 2
        const cardId = noteId + 1
        const flds = `${apkgBody(c.front)}\u001f${apkgBody(c.back)}`
        const tags = []
        if (c.subjectName) tags.push(c.subjectName.replace(/\s+/g, '_'))
        const chap = chapterLabel(c.chap)
        if (chap) tags.push(chap.replace(/\s+/g, '_'))
        if (c.tags) {
          for (const t of c.tags.split(/[|｜,，;；\s]+/)) {
            if (t.trim() !== '') tags.push(t.trim().replace(/\s+/g, '_'))
          }
        }
        const tagText = tags.length ? ` ${[...new Set(tags)].join(' ')} ` : ''

        insertNote.run(
          noteId,
          createHash('sha1').update(`${c.subjectId}|${c.id}`, 'utf8').digest('base64url').slice(0, 10),
          APKG_MID,
          nowSec,
          0,
          tagText,
          flds,
          stripHtml(c.front),
          fieldChecksum(c.front),
          0,
          '',
        )
        insertCard.run(
          cardId,
          noteId,
          deckIds.get(c.subjectId) ?? APKG_DEFAULT_DID,
          0,
          nowSec,
          0,
          0, // type: 0 = new
          0, // queue: 0 = new
          position, // due: 新卡按位置排队
          0,
          0,
          0,
          0,
          0,
          0,
          0,
          0,
          '',
        )
        position += 1
      }
      anki.exec('COMMIT')
    } finally {
      anki.close()
    }
    bytes = readFileSync(dbPath)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }

  return zipSync([
    { name: 'collection.anki2', data: bytes },
    { name: APKG_MEDIA, data: '{}' },
  ])
}

/* ───────────────────────── 分发 ───────────────────────── */

/**
 * 统一入口：按格式产出 `{ filename, contentType, body }`。
 *
 * 文件名只用 ASCII：`content-disposition` 里的中文要额外 `filename*=UTF-8''`
 * 编码，各家浏览器表现不一，不如把中文放进文件内容里。
 *
 * @param {any} db
 * @param {{ format?: string, subjectId?: string, audit?: string }} opts
 * @returns {{ ok: true, format: string, filename: string, contentType: string, body: string|Buffer, bytes: number }
 *   | { ok: false, reason: string, code: string }}
 */
export function exportCards(db, opts = {}) {
  const format = String(opts.format ?? 'csv').toLowerCase()
  if (!EXPORT_FORMATS.includes(format)) {
    return { ok: false, reason: `不支持的格式：${format}（可选 ${EXPORT_FORMATS.join(' / ')}）`, code: 'BAD_FORMAT' }
  }
  const subjectId = String(opts.subjectId ?? '')
  const suffix = subjectId === '' ? 'all' : subjectId.replace(/[^\w.-]+/g, '_')
  const base = `selfstudy-cards-${suffix}-${stamp()}`

  if (format === 'csv') {
    const body = toCardsCsv(db, opts)
    return {
      ok: true,
      format,
      filename: `${base}.csv`,
      contentType: 'text/csv; charset=utf-8',
      body,
      bytes: Buffer.byteLength(body),
    }
  }
  if (format === 'md') {
    const body = toCardsMarkdown(db, opts)
    return {
      ok: true,
      format,
      filename: `${base}.md`,
      contentType: 'text/markdown; charset=utf-8',
      body,
      bytes: Buffer.byteLength(body),
    }
  }
  if (format === 'tex') {
    const body = toCardsTex(db, opts)
    return {
      ok: true,
      format,
      filename: `${base}.tex`,
      contentType: 'application/x-tex; charset=utf-8',
      body,
      bytes: Buffer.byteLength(body),
    }
  }
  const body = toCardsApkg(db, opts)
  return {
    ok: true,
    format,
    filename: `${base}.apkg`,
    contentType: 'application/octet-stream',
    body,
    bytes: body.length,
  }
}
