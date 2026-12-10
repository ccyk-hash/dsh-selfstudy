/**
 * M2.1 资料导入器：四类角色强校验 + 本机 MinerU `standard` 档 + middle_json 三段胶水
 * + 版本治理 + 哈希自愈。
 *
 * 设计上的几条硬约束（改动前请先读完）：
 *
 * 1. **落盘位置只有一处**：`<dataDir>/vault/<subject_id>/<doc_role>/<slug>/`。
 *    `resources.vault_rel_dir` 与 `resource_units.file_rel_path` 都相对
 *    `<dataDir>/vault/<subject_id>/`，与 M1.1 迁移脚本写下的存量行完全同构，
 *    所以金库浏览代码不需要为「导入的资料」和「迁移来的资料」写两套路径解析。
 *
 * 2. **ZIP 自己解**。运行时不保证有 `unzip`，而 `pdfjs-dist` 只读 PDF 不读 ZIP。
 *    这里用 `node:zlib` 的 `inflateRawSync` 配一个最小的中央目录解析器，
 *    只支持 store(0) 与 deflate(8) —— MinerU 的产物只会是这两种。
 *
 * 3. **块是原子的**。`middle_json` 的 `pages[].blocks[]` 是排版单元，一个 `text`
 *    块里可能塞着十几个行内公式，一个 `table` 块的 `table_caption` 与
 *    `table_body` 是父子关系。切章只能在**块边界**上切，绝不在块内部切，
 *    否则公式会被拦腰截断、表头会掉到上一章。
 *
 * 4. **`^{\wedge}` 是 MinerU 的历史 bug**，不是我们的数据。归一在胶水层做，
 *    并且要在**写盘之前**做，这样 `content_sha256` 记的是归一后的内容。
 *
 * 5. **`file_hash` 是幂等键**。同一 `(subject_id, doc_role, file_hash)` 的
 *    非归档行存在即视为重复导入，直接拒绝；要换版本走 `resolve` 参数。
 */

import { createHash } from 'node:crypto'
import { spawn } from 'node:child_process'
import { inflateRawSync } from 'node:zlib'
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import {
  mkdir, readFile, readdir, rm, stat, writeFile,
} from 'node:fs/promises'
import { basename, extname, join, posix, relative, sep } from 'node:path'
import { tmpdir } from 'node:os'

import { transact } from './db.js'
// 循环引用是有意的：`docx.js` 复用本文件的 `readZip`/`slugify`/`chapterKeyOf`/
// `normaliseWedge`，那些都是**函数声明**（提升），而这里的 `parseDocx` 只在
// `commitImport` 运行时才被调用，所以两个模块的求值顺序不影响任何东西。
import { looksLikeDocx, parseDocx } from './docx.js'

/** 计划 §2.1 点名的四类资料角色。 */
export const DOC_ROLES = ['textbook', 'slides', 'notes', 'exam_sample']

/** 单次 MinerU 调用的页数上限（计划：大书按 50 页切片且并发 1）。 */
export const SLICE_PAGES = 50

/** 版本治理的三种处置。 */
export const CONFLICT_ACTIONS = ['canonical', 'supplement', 'skip']

const nowSec = () => Date.now() / 1000

/** 短 id：与 M1.1 迁移脚本同构，便于肉眼区分来源时仍保持一致的形态。 */
const shortId = (prefix, key) =>
  `${prefix}_${createHash('sha1').update(String(key)).digest('hex').slice(0, 12)}`

const sha256 = (buf) => createHash('sha256').update(buf).digest('hex')

/* ────────────────────────────── 最小 ZIP 读取 ───────────────────────────── */

const EOCD_SIG = 0x06054b50
const CEN_SIG = 0x02014b50
const LOC_SIG = 0x04034b50

/**
 * 解析一个 ZIP 缓冲区，返回按名字取条目的读取器。
 *
 * 只认 store 与 deflate：MinerU 的产物从来不会用别的压缩法，遇到就报错而不是
 * 猜——静默产出半个文件比直接失败更难查。
 *
 * @param {Buffer} buf
 */
export function readZip(buf) {
  let eocd = -1
  const floor = Math.max(0, buf.length - 66000)
  for (let i = buf.length - 22; i >= floor; i--) {
    if (buf.readUInt32LE(i) === EOCD_SIG) { eocd = i; break }
  }
  if (eocd < 0) throw new Error('zip：找不到中央目录结尾（EOCD）')

  const count = buf.readUInt16LE(eocd + 10)
  let off = buf.readUInt32LE(eocd + 16)
  /** @type {Map<string, {method:number, compSize:number, uncompSize:number, localOff:number}>} */
  const entries = new Map()

  for (let i = 0; i < count; i++) {
    if (buf.readUInt32LE(off) !== CEN_SIG) throw new Error(`zip：第 ${i} 个中央目录项签名不符`)
    const method = buf.readUInt16LE(off + 10)
    const compSize = buf.readUInt32LE(off + 20)
    const uncompSize = buf.readUInt32LE(off + 24)
    const nameLen = buf.readUInt16LE(off + 28)
    const extraLen = buf.readUInt16LE(off + 30)
    const commentLen = buf.readUInt16LE(off + 32)
    const localOff = buf.readUInt32LE(off + 42)
    const name = buf.toString('utf8', off + 46, off + 46 + nameLen)
    entries.set(name, { method, compSize, uncompSize, localOff })
    off += 46 + nameLen + extraLen + commentLen
  }

  return {
    /** @returns {string[]} */
    names: () => [...entries.keys()],
    has: (name) => entries.has(name),
    /**
     * @param {string} name
     * @returns {Buffer|null}
     */
    read(name) {
      const e = entries.get(name)
      if (!e) return null
      const lo = e.localOff
      if (buf.readUInt32LE(lo) !== LOC_SIG) throw new Error(`zip：${name} 的本地头签名不符`)
      const nl = buf.readUInt16LE(lo + 26)
      const el = buf.readUInt16LE(lo + 28)
      const start = lo + 30 + nl + el
      const raw = buf.subarray(start, start + e.compSize)
      if (e.method === 0) return Buffer.from(raw)
      if (e.method === 8) return inflateRawSync(raw)
      throw new Error(`zip：${name} 使用了不支持的压缩法 ${e.method}`)
    },
    /** @param {string} name */
    text(name) {
      const b = this.read(name)
      return b === null ? null : b.toString('utf8')
    },
  }
}

/* ─────────────────────────── middle_json 三段胶水 ────────────────────────── */

/**
 * 胶水第一段：`^{\wedge}` → `^{`。
 *
 * MinerU 4.4 在把上标里的 `^` 转成 LaTeX 时会写出 `^{\wedge}`，KaTeX 能渲染但
 * 语义全错（成了逻辑与符号）。历史上还出现过 `^{\land}`、`^{\\wedge}` 与
 * `\wedge` 直接粘在上标后的变体，一并归一。
 *
 * @param {string} text
 * @returns {{ text: string, replaced: number }}
 */
export function normaliseWedge(text) {
  let replaced = 0
  const out = String(text).replace(/\^\{\s*\\?(?:wedge|land)\s*\}/g, () => {
    replaced += 1
    return '^{'
  })
  return { text: out, replaced }
}

/**
 * 把 `middle_json` 的一个 `content` 数组压成行内 Markdown。
 *
 * 行内公式用 `$...$`，这样 `web/index.html` 的 auto-render 直接就能吃，
 * 不需要为导入的资料再写一套渲染分支。
 *
 * @param {any} content
 * @returns {string}
 */
function inlineText(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const node of content) {
    if (!node || typeof node !== 'object') { parts.push(String(node ?? '')); continue }
    const type = node.type
    if (type === 'text') parts.push(String(node.content ?? ''))
    else if (type === 'equation_inline') parts.push(`$${String(node.content ?? '').trim()}$`)
    else if (type === 'equation') parts.push(`$$${String(node.content ?? '').trim()}$$`)
    else if (Array.isArray(node.content)) parts.push(inlineText(node.content))
    else if (typeof node.content === 'string') parts.push(node.content)
  }
  return parts.join('')
}

/**
 * 把 MinerU 的 HTML 表格转成 Markdown 管道表。
 *
 * 单元格里可能出现 `<eq>...</eq>`（MinerU 用它包行内公式），要还原成 `$...$`
 * 再交给下游；否则公式会以字面 `x^{n}` 落进表格，前端既不渲染也不好看。
 *
 * @param {string} html
 * @returns {string}
 */
export function htmlTableToMarkdown(html) {
  const rowMatches = [...String(html).matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/gi)]
  if (rowMatches.length === 0) return ''

  /** @type {string[][]} */
  const rows = []
  for (const m of rowMatches) {
    const cells = [...m[1].matchAll(/<t[dh][^>]*>([\s\S]*?)<\/t[dh]>/gi)].map((c) => c[1]
      .replace(/<eq>([\s\S]*?)<\/eq>/gi, (_all, tex) => `$${String(tex).trim()}$`)
      .replace(/<br\s*\/?>/gi, ' ')
      .replace(/<[^>]+>/g, '')
      .replace(/\|/g, '\\|')
      .replace(/\s+/g, ' ')
      .trim())
    if (cells.length > 0) rows.push(cells)
  }
  if (rows.length === 0) return ''

  // 列数取各行最大值再补齐：Markdown 表格列数不一致会整表失效，
  // 而 MinerU 的跨列单元格经常让某一行少一格。
  const width = rows.reduce((n, r) => Math.max(n, r.length), 0)
  const pad = (r) => {
    const out = r.slice()
    while (out.length < width) out.push('')
    return out
  }
  const lines = [`| ${pad(rows[0]).join(' | ')} |`, `| ${rows[0].map(() => '---').join(' | ')} |`]
  for (let i = 1; i < rows.length; i++) lines.push(`| ${pad(rows[i]).join(' | ')} |`)
  return lines.join('\n')
}

/**
 * 胶水第二段 + 第三段：页码锚点、`page_offset`、裁图回填、章节重排、原子块。
 *
 * 返回「按章切好的单元」而不是一整篇 Markdown：上层要拿每个单元单独落盘并登记
 * `resource_units`，`page_start`/`page_end` 也在这里算出来。
 *
 * @param {any} middle - 解析后的 middle_json 对象
 * @param {object} opts
 * @param {number} [opts.pageOffset] - 物理页 → 教材页 的偏移（教材页 = 物理页 + offset）
 * @param {(imagePath:string)=>string} [opts.rewriteImage] - 把 `images/x.jpg` 换成落盘后的相对路径
 * @returns {{ units: Array<{ title:string, level:number, chapterKey:number[], pageStart:number|null, pageEnd:number|null, markdown:string }>, pageCount:number, wedgeReplaced:number, images:string[], blocks:number }}
 */
export function buildUnits(middle, opts = {}) {
  const pageOffset = Number(opts.pageOffset ?? 0) || 0
  const rewriteImage = opts.rewriteImage ?? ((p) => p)
  const pages = Array.isArray(middle?.pages) ? middle.pages : []
  const pageCount = Number(middle?.metadata?.document?.page_count ?? pages.length) || pages.length

  /** @type {Array<{title:string, level:number, chapterKey:number[], pageStart:number|null, pageEnd:number|null, chunks:string[]}>} */
  const units = []
  const images = []
  let wedgeReplaced = 0
  let blockCount = 0

  /** 当前单元；遇到第一个标题之前的内容挂在一个「前言」单元上。 */
  let current = {
    title: '前言', level: 0, chapterKey: [0, 0], pageStart: null, pageEnd: null, chunks: [],
  }
  units.push(current)

  const physicalPage = (pageIdx) => pageIdx + 1 + pageOffset

  for (const page of pages) {
    const pageIdx = Number(page?.page_idx ?? 0)
    const label = physicalPage(pageIdx)
    let anchorPending = true

    for (const block of Array.isArray(page?.blocks) ? page.blocks : []) {
      blockCount += 1
      const type = block?.type

      // 页眉页脚与页码不进正文：它们是排版噪声，留着会污染检索。
      if (type === 'page_header' || type === 'page_footer' || type === 'page_number') continue

      if (type === 'paragraph_title') {
        const raw = inlineText(block.content).trim()
        const { text, replaced } = normaliseWedge(raw)
        wedgeReplaced += replaced
        const key = chapterKeyOf(text)
        // 标题块开启新单元，并且**自己属于新单元** —— 这样标题永远不会孤立在
        // 上一章末尾（那正是「原子块防撕裂」要防的情形之一）。
        //
        // 锚点必须在「决定归属」之后写：否则前言单元会只剩一个孤零零的
        // `<!-- page:N -->`，既没有内容又占一个 unit 行。
        const startsNew = current.chunks.length > 0 || current.title !== '前言'
        if (startsNew) {
          current = { title: text || '未命名章节', level: key.level, chapterKey: key.key, pageStart: label, pageEnd: label, chunks: [] }
          units.push(current)
        } else {
          current.title = text || current.title
          current.level = key.level
          current.chapterKey = key.key
          current.pageStart ??= label
          current.pageEnd = label
        }
        if (anchorPending) {
          current.chunks.push(`<!-- page:${label} -->`)
          anchorPending = false
        }
        const hashes = '#'.repeat(Math.max(1, Math.min(6, key.level || 2)))
        current.chunks.push(`${hashes} ${text}`)
        continue
      }

      if (anchorPending) {
        current.chunks.push(`<!-- page:${label} -->`)
        anchorPending = false
      }
      if (current.pageStart === null) current.pageStart = label
      current.pageEnd = label

      if (type === 'text' || type === 'abstract' || type === 'reference' || type === 'footnote') {
        const raw = inlineText(block.content).trim()
        if (!raw) continue
        const { text, replaced } = normaliseWedge(raw)
        wedgeReplaced += replaced
        current.chunks.push(text)
        continue
      }

      if (type === 'equation') {
        const raw = inlineText(block.content).trim()
        const { text, replaced } = normaliseWedge(raw)
        wedgeReplaced += replaced
        current.chunks.push(`$$\n${text}\n$$`)
        continue
      }

      if (type === 'table') {
        const parts = Array.isArray(block.content) ? block.content : []
        const captionNode = parts.find((c) => c?.type === 'table_caption')
        const bodyNode = parts.find((c) => c?.type === 'table_body')
        const captionRaw = captionNode ? inlineText(captionNode.content).trim() : ''
        const caption = normaliseWedge(captionRaw)
        wedgeReplaced += caption.replaced
        // caption 与 body 必须落在同一个单元里：这里整体 push，不拆。
        const lines = []
        if (caption.text) lines.push(`*${caption.text}*`)
        const html = typeof bodyNode?.content === 'string' ? bodyNode.content : ''
        const md = html ? htmlTableToMarkdown(html) : ''
        if (md) lines.push(md)
        if (bodyNode?.image_path) {
          const src = String(bodyNode.image_path)
          images.push(src)
          lines.push(`![${caption.text || '表格裁图'}](${rewriteImage(src)})`)
        }
        if (lines.length > 0) current.chunks.push(lines.join('\n\n'))
        continue
      }

      if (type === 'image' || type === 'figure') {
        const parts = Array.isArray(block.content) ? block.content : []
        const imgNode = parts.find((c) => c?.image_path)
        const capNode = parts.find((c) => c?.type === 'image_caption' || c?.type === 'figure_caption')
        const caption = capNode ? normaliseWedge(inlineText(capNode.content).trim()) : { text: '', replaced: 0 }
        wedgeReplaced += caption.replaced
        if (imgNode?.image_path) {
          const src = String(imgNode.image_path)
          images.push(src)
          current.chunks.push(`![${caption.text || '插图'}](${rewriteImage(src)})`)
        }
        continue
      }

      // 未知块型：把能读到的文本留下来，不要静默吞掉内容。
      const fallback = inlineText(block?.content).trim()
      if (fallback) {
        const { text, replaced } = normaliseWedge(fallback)
        wedgeReplaced += replaced
        current.chunks.push(text)
      }
    }
  }

  // 胶水第三段：按 (章, 节) 重排。同键保持原始顺序（稳定排序），因为 OCR 的
  // 物理顺序在章内本来就是对的，只有「章被拆到不同窗口」时才需要重排。
  const withContent = units.filter((u) => u.chunks.length > 0)
  const ordered = withContent
    .map((u, i) => ({ u, i }))
    .sort((a, b) => {
      const ka = a.u.chapterKey
      const kb = b.u.chapterKey
      for (let d = 0; d < Math.max(ka.length, kb.length); d++) {
        const va = ka[d] ?? 0
        const vb = kb[d] ?? 0
        if (va !== vb) return va - vb
      }
      return a.i - b.i
    })
    .map(({ u }) => u)

  return {
    units: ordered.map((u) => ({
      title: u.title,
      level: u.level,
      chapterKey: u.chapterKey,
      pageStart: u.pageStart,
      pageEnd: u.pageEnd,
      markdown: u.chunks.join('\n\n'),
    })),
    pageCount,
    wedgeReplaced,
    images,
    blocks: blockCount,
  }
}

/**
 * 从标题里认出 `(章, 节)` 排序键。
 *
 * 认得三种写法：`第3章`、`3.2 小节`、`3.2.1 子节`。认不出就退到 `[9999, 0]`，
 * 让它在稳定排序里留在原位而不是被甩到最前面。
 *
 * @param {string} title
 * @returns {{ key: number[], level: number }}
 */
export function chapterKeyOf(title) {
  const text = String(title ?? '')
  const cn = text.match(/^第\s*([0-9]+|[一二三四五六七八九十百零]+)\s*章/)
  if (cn) {
    const n = /^[0-9]+$/.test(cn[1]) ? Number(cn[1]) : cnNumber(cn[1])
    return { key: [n, 0, 0], level: 1 }
  }
  const dotted = text.match(/^(\d+)(?:\.(\d+))?(?:\.(\d+))?/)
  if (dotted) {
    const a = Number(dotted[1])
    const b = dotted[2] === undefined ? 0 : Number(dotted[2])
    const c = dotted[3] === undefined ? 0 : Number(dotted[3])
    return { key: [a, b, c], level: dotted[3] !== undefined ? 3 : 2 }
  }
  return { key: [9999, 0, 0], level: 2 }
}

/** 中文数字 → 整数，只覆盖章节号会用到的范围。 */
function cnNumber(s) {
  const digits = { 零: 0, 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 }
  if (s === '十') return 10
  let total = 0
  let cur = 0
  for (const ch of s) {
    if (ch === '百') { total += (cur || 1) * 100; cur = 0 }
    else if (ch === '十') { total += (cur || 1) * 10; cur = 0 }
    else if (ch in digits) cur = digits[ch]
  }
  return total + cur
}

/* ───────────────────────────── PDF 探测与兜底 ───────────────────────────── */

/**
 * 用 `pdfjs-dist` 读页数与文字层字数，决定走 MinerU 还是 `pdf_text` 兜底。
 *
 * 「扫描版」的判据是**首页文字层接近空**，不是文件大小 —— 有些导出的 PDF
 * 内嵌字体但每页只有页眉几个字，那种也该走 OCR。
 *
 * @param {string} pdfPath
 * @returns {Promise<{ pages:number, textChars:number, avgChars:number, scanned:boolean }>}
 */
export async function probePdf(pdfPath) {
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs')
  const data = new Uint8Array(readFileSync(pdfPath))
  const doc = await pdfjs.getDocument({ data, useSystemFonts: true, isEvalSupported: false }).promise
  try {
    const pages = doc.numPages
    const sample = Math.min(pages, 5)
    let chars = 0
    for (let i = 1; i <= sample; i++) {
      const page = await doc.getPage(i)
      const content = await page.getTextContent()
      chars += content.items.reduce((n, it) => n + String(it.str ?? '').length, 0)
      page.cleanup()
    }
    const avgChars = sample > 0 ? chars / sample : 0
    return { pages, textChars: chars, avgChars, scanned: avgChars < 40 }
  } finally {
    await doc.destroy()
  }
}

/**
 * `pdf_text` 兜底：直接从文字层抽 Markdown。
 *
 * 只在「没有本地 MinerU」或「MinerU 产出不可用」时走这条路。它拿不到表格结构，
 * 所以产出的单元按页切，标题靠字号猜——够读，但明显不如 MinerU。
 *
 * @param {string} pdfPath
 * @returns {Promise<{ units: any[], pageCount:number, wedgeReplaced:number, images:string[], blocks:number }>}
 */
export async function extractPdfText(pdfPath) {
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs')
  const data = new Uint8Array(readFileSync(pdfPath))
  const doc = await pdfjs.getDocument({ data, useSystemFonts: true, isEvalSupported: false }).promise
  try {
    const units = []
    let wedgeReplaced = 0
    for (let i = 1; i <= doc.numPages; i++) {
      const page = await doc.getPage(i)
      const content = await page.getTextContent()
      const lines = []
      let buf = ''
      let lastY = null
      for (const item of content.items) {
        const str = String(item.str ?? '')
        const y = item.transform?.[5] ?? null
        if (lastY !== null && y !== null && Math.abs(y - lastY) > 2) {
          if (buf.trim()) lines.push(buf.trim())
          buf = ''
        }
        buf += str
        lastY = y
      }
      if (buf.trim()) lines.push(buf.trim())
      page.cleanup()
      if (lines.length === 0) continue
      const { text, replaced } = normaliseWedge(lines.join('\n\n'))
      wedgeReplaced += replaced
      const title = lines[0].slice(0, 60)
      units.push({
        title,
        level: 2,
        chapterKey: chapterKeyOf(title).key,
        pageStart: i,
        pageEnd: i,
        markdown: `<!-- page:${i} -->\n\n${text}`,
      })
    }
    return { units, pageCount: doc.numPages, wedgeReplaced, images: [], blocks: units.length }
  } finally {
    await doc.destroy()
  }
}

/* ──────────────────────────── MinerU CLI 调用 ──────────────────────────── */

/**
 * 跑一次 `mineru-kit parse`，返回 ZIP 缓冲。
 *
 * `--concurrency 1` 在计划里指的是**同时只跑一个解析进程**：`mineru-kit` 本身
 * 没有并发开关，所以这里靠串行调用来满足，而不是找参数。
 *
 * @param {object} opts
 * @param {string} opts.mineruPath - `mineru-kit` 可执行文件
 * @param {string} opts.pdfPath
 * @param {string} opts.outDir
 * @param {string} [opts.pages] - 形如 `1-50`
 * @param {string} [opts.mineruHome]
 * @param {number} [opts.timeoutMs]
 * @returns {Promise<Buffer>}
 */
export function runMineruParse(opts) {
  const args = ['parse', opts.pdfPath, '-o', opts.outDir, '-f', 'zip', '--tier', 'standard']
  if (opts.pages) args.push('--pages', opts.pages)
  const env = { ...process.env }
  if (opts.mineruHome) env.MINERU_HOME = opts.mineruHome

  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(opts.mineruPath, args, {
      env,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stderr = ''
    const timer = setTimeout(() => {
      child.kill()
      rejectPromise(new Error(`MinerU 解析超时（${Math.round((opts.timeoutMs ?? 1_800_000) / 1000)}s）`))
    }, opts.timeoutMs ?? 1_800_000)

    child.stdout?.on('data', () => { /* 进度条走 stdout，不占内存 */ })
    child.stderr?.on('data', (b) => { stderr += b.toString('utf8').slice(0, 4096) })
    child.on('error', (error) => {
      clearTimeout(timer)
      rejectPromise(new Error(`MinerU 启动失败：${error.message}`))
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      if (code !== 0) {
        rejectPromise(new Error(`MinerU 退出码 ${code}${stderr ? `：${stderr.trim().slice(-600)}` : ''}`))
        return
      }
      try {
        const produced = readdirSync(opts.outDir).filter((f) => f.toLowerCase().endsWith('.zip'))
        if (produced.length === 0) throw new Error('MinerU 未产出 ZIP')
        // 多切片时输出目录是每切片独立的，这里取最新的一个。
        const newest = produced
          .map((f) => ({ f, m: statSync(join(opts.outDir, f)).mtimeMs }))
          .sort((a, b) => b.m - a.m)[0].f
        resolvePromise(readFileSync(join(opts.outDir, newest)))
      } catch (error) {
        rejectPromise(error)
      }
    })
  })
}

/**
 * 把一份 PDF 走完 MinerU：必要时切片、逐片串行、把各片 middle_json 合起来。
 *
 * 图片也在这一步从 ZIP 里取出来 —— 切片时同名文件会互相覆盖，所以键统一用
 * 「全书物理页 + 原文件名」重命名后的 slug，避免第 2 片的 `page_0_table_4.jpg`
 * 盖掉第 1 片的同号文件。
 *
 * @param {object} opts
 * @param {string} opts.mineruPath
 * @param {string} opts.pdfPath
 * @param {number} opts.pages
 * @param {string} [opts.mineruHome]
 * @param {(msg:string)=>void} [opts.onProgress]
 * @returns {Promise<{ middle:any, images:Map<string,Buffer>, slices:number, tier:string }>}
 */
export async function parseWithMineru(opts) {
  const total = Number(opts.pages) || 0
  const sliceCount = total > SLICE_PAGES ? Math.ceil(total / SLICE_PAGES) : 1
  const workRoot = join(tmpdir(), `dsh-import-${process.pid}-${Date.now()}`)
  await mkdir(workRoot, { recursive: true })

  try {
    /** @type {any[]} */
    const mergedPages = []
    /** @type {Map<string, Buffer>} */
    const images = new Map()
    let pageCursor = 0
    let template = null

    for (let s = 0; s < sliceCount; s++) {
      const from = s * SLICE_PAGES + 1
      const to = Math.min(total || (s + 1) * SLICE_PAGES, from + SLICE_PAGES - 1)
      const pages = sliceCount === 1 ? undefined : `${from}-${to}`
      const outDir = join(workRoot, `slice-${s}`)
      await mkdir(outDir, { recursive: true })
      opts.onProgress?.(`MinerU 解析第 ${s + 1}/${sliceCount} 片（${pages ?? '全部'} 页）`)

      const zipBuf = await runMineruParse({
        mineruPath: opts.mineruPath,
        pdfPath: opts.pdfPath,
        outDir,
        pages,
        mineruHome: opts.mineruHome,
      })
      const zip = readZip(zipBuf)
      const middleText = zip.text('middle_json.json')
      if (!middleText) throw new Error('MinerU ZIP 里没有 middle_json.json')
      const middle = JSON.parse(middleText)
      template ??= middle

      // 片内图片先整体收下，等页面偏移算完再改名，避免片间同号覆盖。
      /** @type {Array<{name:string, buf:Buffer}>} */
      const sliceImages = []
      for (const name of zip.names()) {
        if (!name.startsWith('images/') || name.endsWith('/')) continue
        const buf = zip.read(name)
        if (buf) sliceImages.push({ name: basename(name), buf })
      }

      for (const page of Array.isArray(middle.pages) ? middle.pages : []) {
        // 切片返回的 page_idx 是片内相对序号，必须抬到全书坐标系，
        // 否则页码锚点和裁图文件名会全部重叠。
        const rel = Number(page?.page_idx ?? 0)
        mergedPages.push(rewritePageImages({ ...page, page_idx: pageCursor + rel }, pageCursor))
      }
      for (const { name, buf } of sliceImages) {
        images.set(imageKey(name, pageCursor), buf)
      }
      pageCursor += Array.isArray(middle.pages) ? middle.pages.length : 0
    }

    const merged = {
      ...(template ?? {}),
      pages: mergedPages,
      metadata: {
        ...(template?.metadata ?? {}),
        document: {
          ...(template?.metadata?.document ?? {}),
          page_count: total || mergedPages.length,
        },
      },
    }
    return { middle: merged, images, slices: sliceCount, tier: 'standard' }
  } finally {
    await rm(workRoot, { recursive: true, force: true }).catch(() => {})
  }
}

/**
 * 图片键：`page_0_table_4.jpg` 在第 50 页起的片里要变成 `p50_page_0_table_4.jpg`。
 *
 * 首片不加前缀，保持与 `middle_json` 里的 `image_path` 字面一致 —— 胶水层
 * 拿到的是原始 `images/page_0_table_4.jpg`，得能对上键。
 *
 * @param {string} name
 * @param {number} pageBase
 */
function imageKey(name, pageBase) {
  return pageBase === 0 ? name : `p${pageBase}_${name}`
}

/** 由原始 `image_path` + 页面基准推出落盘文件名。 */
function imageSlug(imagePath, pageBase) {
  const base = basename(String(imagePath))
  const key = imageKey(base, pageBase)
  // `slugify` 会把 `.jpg` 里的点保留下来，所以必须先剥扩展名再 slug，
  // 否则得到 `page_0_table_4.jpg.jpg` 这种双扩展名。
  const ext = extname(key).toLowerCase() || '.jpg'
  const stem = extname(key) ? key.slice(0, -extname(key).length) : key
  return slugify(stem, 'image') + ext
}

/**
 * 把一页里所有块的 `image_path` 改写成带页基准的键。
 *
 * 这一步必须在合并前做：`buildUnits` 只认 `image_path`，而片间同号图片要靠
 * 页基准区分，改晚了键就撞了。
 *
 * @param {any} page
 * @param {number} pageBase
 */
function rewritePageImages(page, pageBase) {
  if (pageBase === 0 || !Array.isArray(page?.blocks)) return page
  const fix = (node) => {
    if (!node || typeof node !== 'object') return node
    if (typeof node.image_path === 'string') {
      node.image_path = imageKey(basename(node.image_path), pageBase)
    }
    if (Array.isArray(node.content)) for (const child of node.content) fix(child)
    return node
  }
  for (const block of page.blocks) fix(block)
  return page
}

/* ─────────────────────────────── 落盘 ─────────────────────────────── */

/** 目录名安全化：保留中文，去掉 Windows 不接受与路径敏感的字符。 */
export function slugify(input, fallback = 'untitled') {
  const s = String(input ?? '')
    .replace(/[\\/:*?"<>|]/g, '_')
    .replace(/[\u0000-\u001f]/g, '')
    .replace(/\s+/g, '_')
    .replace(/^[._]+|[._]+$/g, '')
    .slice(0, 80)
  return s || fallback
}

/** 资源落盘的目录名：角色 + 标题 slug，冲突时由调用方加版本后缀。 */
function resourceDirName(docRole, title, version) {
  const base = slugify(title)
  return version > 1 ? `${base}_v${version}` : base
}

/**
 * 把单元写进金库。
 *
 * 顺序刻意是「先写图片 → 再写单元 → 最后写 index.md」：中途失败时留下的是
 * 一堆孤儿图片（无害、可被 `repair` 清掉），而不是指向不存在图片的 Markdown。
 *
 * @param {object} opts
 * @param {string} opts.vaultSubjectDir - `<dataDir>/vault/<subject_id>`
 * @param {string} opts.relDir - 相对 `<vault>/<subject_id>/` 的目录
 * @param {any[]} opts.units
 * @param {Map<string, Buffer>} opts.imageBuffers
 * @param {string} opts.indexMarkdown
 * @returns {Promise<{ unitFiles: Array<{seq:number, relPath:string, sha256:string}>, imageFiles:string[] }>}
 */
export async function writeResourceToVault(opts) {
  const absDir = join(opts.vaultSubjectDir, opts.relDir)
  const chaptersDir = join(absDir, 'chapters')
  const imagesDir = join(absDir, 'images')
  await mkdir(chaptersDir, { recursive: true })
  await mkdir(imagesDir, { recursive: true })

  const imageFiles = []
  for (const [name, buf] of opts.imageBuffers) {
    // 键已是最终文件名（`middleToParsed` 负责改名），这里不再二次 slug，
    // 否则 `p50_page_0_table_4.jpg` 会被再处理一遍而和 Markdown 引用对不上。
    const safe = basename(name)
    await writeFile(join(imagesDir, safe), buf)
    imageFiles.push(safe)
  }

  const unitFiles = []
  for (let i = 0; i < opts.units.length; i++) {
    const unit = opts.units[i]
    const seq = i + 1
    const name = `${String(seq).padStart(4, '0')}_${slugify(unit.title, 'unit')}.md`
    // Markdown 里的图片引用是相对**资源根**写的（`images/x.jpg`），因为
    // `index.md` 就落在资源根。单元文件在 `chapters/` 下一层，必须回退一级，
    // 否则浏览器会去请求 `chapters/images/x.jpg` —— 那是 404。
    const body = unit.markdown.replace(/\]\(images\//g, '](../images/')
    await writeFile(join(chaptersDir, name), body, 'utf8')
    unitFiles.push({
      seq,
      relPath: posix.join(opts.relDir.split(sep).join('/'), 'chapters', name),
      sha256: sha256(Buffer.from(body, 'utf8')),
    })
  }

  await writeFile(join(absDir, 'index.md'), opts.indexMarkdown, 'utf8')
  return { unitFiles, imageFiles }
}

/* ─────────────────────────── 版本治理与幂等 ─────────────────────────── */

/**
 * 干跑：算哈希、查重、找出同章重名的旧版本，把决策留给用户。
 *
 * 这一步**不写任何东西**，连临时目录都不建 —— 前端要能在用户点「导入」之前
 * 反复调用它。
 *
 * @param {any} db
 * @param {object} req
 * @param {string} req.subjectId
 * @param {string} req.docRole
 * @param {string} req.sourcePath
 * @param {string} [req.title]
 * @returns {Promise<object>}
 */
export async function planImport(db, req) {
  const check = validateImportRequest(db, req, req.mineruPath)
  if (check.error) return { ok: false, error: check.error }

  const st = await stat(req.sourcePath).catch(() => null)
  if (!st || !st.isFile()) return { ok: false, error: `源文件不存在：${req.sourcePath}` }

  const bytes = readFileSync(req.sourcePath)
  const fileHash = sha256(bytes)
  const title = (req.title ?? '').trim() || basename(req.sourcePath, extname(req.sourcePath))
  const ext = extname(req.sourcePath).toLowerCase()

  const duplicate = db.prepare(`
    SELECT id, title, doc_role, status, version, vault_rel_dir
      FROM resources
     WHERE subject_id = ? AND doc_role = ? AND file_hash = ? AND status <> 'archived'
     LIMIT 1
  `).get(req.subjectId, req.docRole, fileHash)

  const sameTitle = db.prepare(`
    SELECT id, title, status, version, vault_rel_dir
      FROM resources
     WHERE subject_id = ? AND doc_role = ? AND title = ? AND status <> 'archived'
     ORDER BY version DESC
  `).all(req.subjectId, req.docRole, title)

  const probe = ext === '.pdf'
    ? await probePdf(req.sourcePath).catch((error) => ({ error: String(error?.message ?? error) }))
    : null

  return {
    ok: true,
    plan: {
      subjectId: req.subjectId,
      docRole: req.docRole,
      title,
      ext,
      bytes: st.size,
      fileHash,
      pageOffset: Number(req.pageOffset ?? 0) || 0,
      sourceFormat: guessSourceFormat(ext, probe),
      duplicate: duplicate ?? null,
      sameTitle,
      conflict: Boolean(duplicate) || sameTitle.length > 0,
      probe,
      mineru: { available: Boolean(check.mineruPath), path: check.mineruPath },
      actions: CONFLICT_ACTIONS,
    },
  }
}

/**
 * 校验 `subject_id` 与 `doc_role`。
 *
 * 这两个字段是金库的骨架，错了会让资料散进不存在的学科目录，事后很难收拢，
 * 所以在最外层就挡掉，而不是等写盘时让外键报错。
 *
 * @param {any} db
 * @param {{subjectId?:string, docRole?:string}} req
 * @param {string} [mineruPath]
 */
export function validateImportRequest(db, req, mineruPath) {
  const subjectId = String(req.subjectId ?? '').trim()
  const docRole = String(req.docRole ?? '').trim()
  if (!subjectId) return { error: '缺少 subject_id' }
  if (!docRole) return { error: '缺少 doc_role' }
  if (!DOC_ROLES.includes(docRole)) {
    return { error: `doc_role 必须是 ${DOC_ROLES.join(' / ')} 之一，收到「${docRole}」` }
  }
  const subject = db.prepare('SELECT id, name, status FROM subjects WHERE id = ?').get(subjectId)
  if (!subject) return { error: `学科不存在：${subjectId}` }
  if (subject.status === 'archived') return { error: `学科已归档，拒绝导入：${subjectId}` }
  return { subjectId, docRole, mineruPath: mineruPath ?? '' }
}

/** 由扩展名 + 探测结果推出 `resources.source_format`。 */
function guessSourceFormat(ext, probe) {
  if (ext === '.pdf') {
    if (probe && !probe.error && probe.scanned) return 'pdf_mineru'
    return probe && !probe.error ? 'pdf_mineru' : 'pdf_text'
  }
  if (ext === '.html' || ext === '.htm') return 'html'
  if (ext === '.md' || ext === '.markdown') return 'md'
  if (ext === '.docx') return 'docx'
  return 'md'
}

/**
 * 提交导入：解析 → 胶水 → 落盘 → 登记。
 *
 * @param {any} db
 * @param {object} opts
 * @param {string} opts.subjectId
 * @param {string} opts.docRole
 * @param {string} opts.sourcePath
 * @param {string} [opts.title]
 * @param {number} [opts.pageOffset]
 * @param {'canonical'|'supplement'|'skip'} [opts.onConflict]
 * @param {string} opts.vaultRoot - `<dataDir>/vault`
 * @param {string} [opts.mineruPath]
 * @param {string} [opts.mineruHome]
 * @param {(msg:string)=>void} [opts.onProgress]
 */
export async function commitImport(db, opts) {
  const mineruPath = String(opts.mineruPath ?? '')
  const check = validateImportRequest(db, opts, mineruPath)
  if (check.error) throw new Error(check.error)

  const onConflict = String(opts.onConflict ?? 'canonical')
  if (!CONFLICT_ACTIONS.includes(onConflict)) {
    throw new Error(`onConflict 必须是 ${CONFLICT_ACTIONS.join(' / ')} 之一`)
  }

  const bytes = readFileSync(opts.sourcePath)
  const fileHash = sha256(bytes)
  const title = (opts.title ?? '').trim() || basename(opts.sourcePath, extname(opts.sourcePath))
  const ext = extname(opts.sourcePath).toLowerCase()
  const pageOffset = Number(opts.pageOffset ?? 0) || 0

  const dup = db.prepare(`
    SELECT id, title FROM resources
     WHERE subject_id = ? AND doc_role = ? AND file_hash = ? AND status <> 'archived'
     LIMIT 1
  `).get(opts.subjectId, opts.docRole, fileHash)
  if (dup) {
    const error = new Error(`重复导入被拦截：同一文件已作为「${dup.title}」导入（${dup.id}）`)
    error.code = 'DUPLICATE_IMPORT'
    error.resourceId = dup.id
    throw error
  }

  // ── 解析 ────────────────────────────────────────────────────────────────
  let parsed
  let sourceFormat
  if (ext === '.pdf') {
    const probe = await probePdf(opts.sourcePath)
    opts.onProgress?.(`PDF 共 ${probe.pages} 页，首页均 ${Math.round(probe.avgChars)} 字（${probe.scanned ? '扫描版' : '文字层'}）`)

    let usedMineru = false
    if (mineruPath && existsSync(mineruPath)) {
      try {
        const out = await parseWithMineru({
          mineruPath,
          pdfPath: opts.sourcePath,
          pages: probe.pages,
          mineruHome: opts.mineruHome,
          onProgress: opts.onProgress,
        })
        parsed = await middleToParsed(out.middle, pageOffset, out.images)
        sourceFormat = 'pdf_mineru'
        usedMineru = true
        opts.onProgress?.(`MinerU 完成：${out.slices} 片，${parsed.units.length} 个单元，${parsed.imageBuffers.size} 张裁图`)
      } catch (error) {
        opts.onProgress?.(`MinerU 失败，回落 pdf_text：${error?.message ?? error}`)
      }
    } else {
      opts.onProgress?.('未配置本机 MinerU，走 pdf_text 兜底')
    }
    if (!usedMineru) {
      parsed = await extractPdfText(opts.sourcePath)
      sourceFormat = 'pdf_text'
    }
  } else if (ext === '.md' || ext === '.markdown') {
    const text = readFileSync(opts.sourcePath, 'utf8')
    const { text: clean, replaced } = normaliseWedge(text)
    parsed = {
      units: [{ title, level: 1, chapterKey: [1, 0, 0], pageStart: null, pageEnd: null, markdown: clean }],
      pageCount: 0,
      wedgeReplaced: replaced,
      images: [],
      blocks: 1,
      imageBuffers: new Map(),
    }
    sourceFormat = 'md'
  } else if (ext === '.html' || ext === '.htm') {
    const text = readFileSync(opts.sourcePath, 'utf8')
    const { text: clean, replaced } = normaliseWedge(text)
    parsed = {
      units: [{ title, level: 1, chapterKey: [1, 0, 0], pageStart: null, pageEnd: null, markdown: clean }],
      pageCount: 0,
      wedgeReplaced: replaced,
      images: [],
      blocks: 1,
      imageBuffers: new Map(),
    }
    sourceFormat = 'html'
  } else if (ext === '.docx') {
    // M3.4：Word 直接解 ZIP + XML，不依赖 python-docx / mammoth。
    // 校验放在解析里而不是只看扩展名——改名的 pptx 也必须被挡下来。
    if (!looksLikeDocx(bytes)) {
      throw new Error('docx 校验失败：这不是一个含 word/document.xml 的 Word 文档')
    }
    parsed = await parseDocx(bytes, { title })
    sourceFormat = 'docx'
    opts.onProgress?.(`DOCX 解析完成：${parsed.units.length} 个单元，${parsed.blocks} 个块，${parsed.imageBuffers.size} 张图`)
  } else {
    throw new Error(`暂不支持的格式：${ext || '(无扩展名)'}`)
  }

  // ── 版本治理 ────────────────────────────────────────────────────────────
  const sameTitle = db.prepare(`
    SELECT id, status, version FROM resources
     WHERE subject_id = ? AND doc_role = ? AND title = ? AND status <> 'archived'
     ORDER BY version DESC
  `).all(opts.subjectId, opts.docRole, title)

  if (sameTitle.length > 0 && onConflict === 'skip') {
    const error = new Error(`同名资料已存在，按 skip 处置放弃导入：「${title}」`)
    error.code = 'CONFLICT_SKIPPED'
    throw error
  }

  const prevVersion = sameTitle.length > 0 ? Number(sameTitle[0].version ?? 1) : 0
  const version = prevVersion + 1
  const status = sameTitle.length > 0 && onConflict === 'supplement' ? 'supplement' : 'canonical'
  const supersedes = sameTitle.length > 0 ? sameTitle[0].id : null

  // ── 落盘 ────────────────────────────────────────────────────────────────
  const vaultSubjectDir = join(opts.vaultRoot, opts.subjectId)
  const dirName = resourceDirName(opts.docRole, title, version)
  const relDir = posix.join(opts.docRole, dirName)

  const imageBuffers = parsed.imageBuffers ?? new Map()
  const units = parsed.units
  const indexMarkdown = units
    .map((u) => `<!-- unit:${slugify(u.title, 'unit')} -->\n\n${u.markdown}`)
    .join('\n\n---\n\n')

  const written = await writeResourceToVault({
    vaultSubjectDir,
    relDir,
    units,
    imageBuffers,
    indexMarkdown,
  })

  // ── 登记 ────────────────────────────────────────────────────────────────
  const resourceId = shortId('res', `${opts.subjectId}|${opts.docRole}|${title}|${fileHash}|${version}`)
  const ts = nowSec()

  const result = transact(db, () => {
    // 设为 canonical 时把同名的旧版降为 archived（计划 §2.1 的「旧版降级」）。
    if (status === 'canonical' && sameTitle.length > 0) {
      const stmt = db.prepare(`UPDATE resources SET status='archived', updated=? WHERE id=?`)
      for (const row of sameTitle) stmt.run(ts, row.id)
    }

    db.prepare(`
      INSERT INTO resources
        (id, subject_id, doc_role, title, source_format, source_path, file_hash, file_size,
         page_offset, vault_rel_dir, status, version, supersedes_id, created, updated)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    `).run(
      resourceId, opts.subjectId, opts.docRole, title, sourceFormat, opts.sourcePath,
      fileHash, bytes.length, pageOffset, relDir, status, version, supersedes, ts, ts,
    )

    const unitStmt = db.prepare(`
      INSERT INTO resource_units
        (id, resource_id, seq, unit_type, title, file_rel_path, page_start, page_end, content_sha256, updated)
      VALUES (?,?,?,?,?,?,?,?,?,?)
    `)
    units.forEach((u, i) => {
      const file = written.unitFiles[i]
      unitStmt.run(
        shortId('unit', `${resourceId}|${file.seq}`),
        resourceId,
        file.seq,
        unitTypeFor(opts.docRole),
        u.title,
        file.relPath,
        u.pageStart ?? null,
        u.pageEnd ?? null,
        file.sha256,
        ts,
      )
    })

    return { resourceId, unitCount: units.length }
  })

  return {
    ok: true,
    resourceId: result.resourceId,
    subjectId: opts.subjectId,
    docRole: opts.docRole,
    title,
    version,
    status,
    sourceFormat,
    vaultRelDir: relDir,
    units: result.unitCount,
    images: written.imageFiles.length,
    wedgeReplaced: parsed.wedgeReplaced,
    pages: parsed.pageCount,
    blocks: parsed.blocks,
    archivedPrevious: status === 'canonical' ? sameTitle.map((r) => r.id) : [],
  }
}

/** `doc_role` → `resource_units.unit_type`。 */
function unitTypeFor(docRole) {
  if (docRole === 'slides') return 'slide_deck'
  if (docRole === 'exam_sample') return 'exam_paper'
  if (docRole === 'textbook') return 'chapter'
  return 'section'
}

/**
 * `middle_json` → 统一的 `parsed` 形态，并把 ZIP 里的图片按 `image_path` 对上键。
 *
 * `rewriteImage` 在这里同时干两件事：把 Markdown 里的引用改成落盘文件名，
 * 并记下「哪些原图要写」。图片本体由 `parseWithMineru` 从 ZIP 取，键就是
 * 原始 `image_path`（切片时已加过 `p<base>_` 前缀）。
 *
 * @param {any} middle
 * @param {number} pageOffset
 * @param {Map<string, Buffer>} [zipImages]
 */
async function middleToParsed(middle, pageOffset, zipImages = new Map()) {
  const wanted = new Set()
  const built = buildUnits(middle, {
    pageOffset,
    rewriteImage: (src) => {
      wanted.add(src)
      // 引用一律相对**资源根目录**（`<role>/<title>/`），这是 `index.md` 的位置。
      // 单元 md 落在 `chapters/` 下一层，由 `writeResourceToVault` 统一补 `../`，
      // 否则两处引用会各写一套、必有一处 404。
      return posix.join('images', imageSlug(src, 0))
    },
  })

  /** @type {Map<string, Buffer>} */
  const imageBuffers = new Map()
  let missingImages = 0
  for (const src of wanted) {
    const buf = zipImages.get(src) ?? zipImages.get(basename(src))
    if (!buf) { missingImages += 1; continue }
    // `writeResourceToVault` 按 Map 的键命名落盘，所以键必须是最终文件名。
    imageBuffers.set(imageSlug(src, 0), buf)
  }

  return {
    ...built,
    imageBuffers,
    missingImages,
    pendingImages: [...wanted],
  }
}

/* ───────────────────────── 断链指针的哈希自愈 ───────────────────────── */

/**
 * 扫一遍金库，找出 `resource_units.file_rel_path` 指向不存在文件的记录，
 * 按 `content_sha256` 在同资源目录里找回落点。
 *
 * 三种修复路径，按可信度从高到低：
 *   1. 记录里的 `content_sha256` 能在同资源目录下找到内容一致的文件 → 改指针；
 *   2. 文件名（去掉序号前缀）能在同资源目录下唯一匹配 → 改指针；
 *   3. 都找不到 → 报告为不可修，**不删除记录**（数据比整洁重要）。
 *
 * @param {any} db
 * @param {object} opts
 * @param {string} opts.vaultRoot - `<dataDir>/vault`
 * @param {boolean} [opts.dryRun]
 * @returns {Promise<{ scanned:number, broken:any[], repaired:any[], unfixable:any[] }>}
 */
export async function repairVaultPointers(db, opts) {
  const dryRun = opts.dryRun !== false
  const rows = db.prepare(`
    SELECT u.id, u.resource_id, u.title, u.file_rel_path, u.content_sha256,
           r.subject_id, r.vault_rel_dir
      FROM resource_units u
      JOIN resources r ON r.id = u.resource_id
     ORDER BY r.subject_id, r.vault_rel_dir, u.seq
  `).all()

  const broken = []
  const repaired = []
  const unfixable = []

  for (const row of rows) {
    const abs = join(opts.vaultRoot, row.subject_id, row.file_rel_path.split('/').join(sep))
    if (existsSync(abs)) continue
    broken.push({
      unitId: row.id,
      resourceId: row.resource_id,
      title: row.title,
      missing: row.file_rel_path,
    })

    const resDir = join(opts.vaultRoot, row.subject_id, String(row.vault_rel_dir).split('/').join(sep))
    const candidates = await listFilesDeep(resDir).catch(() => [])

    let hit = null
    if (row.content_sha256) {
      for (const file of candidates) {
        const buf = await readFile(file).catch(() => null)
        if (buf && sha256(buf) === row.content_sha256) { hit = file; break }
      }
    }
    if (!hit) {
      const wanted = slugify(String(row.title ?? ''), '')
      const byName = candidates.filter((f) => {
        const stem = basename(f, extname(f)).replace(/^\d+_/, '')
        return wanted !== '' && slugify(stem) === wanted
      })
      if (byName.length === 1) hit = byName[0]
    }

    if (!hit) {
      unfixable.push({ unitId: row.id, missing: row.file_rel_path, reason: '同资源目录下无内容或文件名匹配' })
      continue
    }

    const newRel = posix.join(
      String(row.vault_rel_dir),
      relative(resDir, hit).split(sep).join('/'),
    )
    if (!dryRun) {
      db.prepare('UPDATE resource_units SET file_rel_path=?, updated=? WHERE id=?')
        .run(newRel, nowSec(), row.id)
    }
    repaired.push({ unitId: row.id, from: row.file_rel_path, to: newRel, dryRun })
  }

  return { scanned: rows.length, broken, repaired, unfixable }
}

/** 递归列出目录下所有文件（绝对路径）。 */
async function listFilesDeep(dir) {
  const out = []
  const entries = await readdir(dir, { withFileTypes: true })
  for (const entry of entries) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) out.push(...(await listFilesDeep(full)))
    else if (entry.isFile()) out.push(full)
  }
  return out
}

/* ───────────────────────────── 查询辅助 ───────────────────────────── */

/**
 * 列出某学科的资料（默认隐藏 archived）。
 *
 * @param {any} db
 * @param {{subjectId:string, includeArchived?:boolean}} opts
 */
export function listResources(db, opts) {
  const includeArchived = opts.includeArchived === true
  const rows = db.prepare(`
    SELECT r.id, r.subject_id, r.doc_role, r.title, r.source_format, r.status, r.version,
           r.vault_rel_dir, r.page_offset, r.file_size, r.created, r.updated,
           (SELECT COUNT(*) FROM resource_units u WHERE u.resource_id = r.id) AS units
      FROM resources r
     WHERE r.subject_id = ? ${includeArchived ? '' : "AND r.status <> 'archived'"}
     ORDER BY r.doc_role, r.title, r.version DESC
  `).all(opts.subjectId)
  return rows.map((r) => ({
    id: r.id,
    subjectId: r.subject_id,
    docRole: r.doc_role,
    title: r.title,
    sourceFormat: r.source_format,
    status: r.status,
    version: Number(r.version ?? 1),
    vaultRelDir: r.vault_rel_dir,
    pageOffset: Number(r.page_offset ?? 0),
    bytes: Number(r.file_size ?? 0),
    units: Number(r.units ?? 0),
    created: Number(r.created ?? 0),
    updated: Number(r.updated ?? 0),
  }))
}

/**
 * 取一个资源的单元清单。
 *
 * @param {any} db
 * @param {string} resourceId
 */
export function listResourceUnits(db, resourceId) {
  const rows = db.prepare(`
    SELECT u.id, u.seq, u.unit_type, u.title, u.file_rel_path, u.page_start, u.page_end,
           r.subject_id
      FROM resource_units u
      JOIN resources r ON r.id = u.resource_id
     WHERE u.resource_id = ?
     ORDER BY u.seq
  `).all(resourceId)
  return rows.map((r) => ({
    id: r.id,
    seq: Number(r.seq),
    unitType: r.unit_type,
    title: r.title,
    fileRelPath: r.file_rel_path,
    pageStart: r.page_start === null ? null : Number(r.page_start),
    pageEnd: r.page_end === null ? null : Number(r.page_end),
    subjectId: r.subject_id,
  }))
}

/** 建学科（已存在则原样返回）。 */
export function ensureSubject(db, id, name, term = '') {
  const existing = db.prepare('SELECT id, name FROM subjects WHERE id = ?').get(id)
  if (existing) return { id: existing.id, name: existing.name, created: false }
  db.prepare(`
    INSERT INTO subjects (id, name, term, study_phase, status, created)
    VALUES (?,?,?,'normal','active',?)
  `).run(id, name, term, nowSec())
  return { id, name, created: true }
}
