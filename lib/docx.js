/**
 * M3.4 DOCX 导入器。
 *
 * `.docx` 就是一个 ZIP：正文在 `word/document.xml`，图片在 `word/media/*`，
 * 图片的引用名在 `word/_rels/document.xml.rels` 里从 `rId` 映射到目标路径。
 * 运行时不保证有 `python-docx` 或 `mammoth`，而 `importer.js` 里已经有一个
 * 够用的 ZIP 读取器（store/deflate 两种压缩法），所以这里直接解 XML，不引依赖。
 *
 * 五条实现口径，改动前先读：
 *
 * 1. **只认 `w:p` 与 `w:tbl` 两种块。** Word 的排版单元就这两类；`w:sdt`、
 *    `w:bookmarkStart` 之类是容器或标记，递归取里面的 `w:p` 即可，不能当成正文。
 * 2. **标题靠 `w:pStyle` + `w:outlineLvl` 双判。** 中文模板里 `Heading 1` 常被
 *    本地化成 `1`/`标题 1`，而 `w:outlineLvl` 是数字、不受语言影响；两者取先命中的。
 * 3. **表格转 GFM。** 合并单元格（`w:gridSpan`/`w:vMerge`）在 Markdown 里没有
 *    对应写法，按「左上角保留内容、其余留空」降级 —— 强行补空格会造出假的空列。
 * 4. **公式与图片都要留。** `m:oMath` 是 OMML，这里只取它的纯文本并包成
 *    `$$…$$`（MinerU 那条路也是这么处理的）；图片走 `imageBuffers`，
 *    键是落盘文件名，与 `writeResourceToVault` 的约定一致。
 * 5. **分章在块边界上切。** 与 `buildUnits` 同一条纪律：一个表格绝不会被切成
 *    两半，标题永远属于它自己开启的那个单元。
 */

import { inflateRawSync } from 'node:zlib'
import { posix } from 'node:path'

import { readZip } from './importer.js'
// 归一化助手统一住在 `md-normalizer.js`：docx 与 MinerU 必须走同一套章节键与
// `^{\wedge}` 归一规则，否则同名的章节在两条管线上会排出不同的序。
import { chapterKeyOf, normaliseWedge, slugify } from './md-normalizer.js'

/* ───────────────────────────── 极简 XML ───────────────────────────── */

/**
 * 把一段 XML 拆成「元素树」。
 *
 * 不引 XML 库：docx 的正文是良构的、没有 DTD、没有自闭合歧义（`<w:br/>` 这种
 * 自闭合标签这里照样处理），一个 60 行的递归下降足够，而且不会因为命名空间
 * 前缀（`w:`、`m:`、`a:`）被通用解析器改写。
 *
 * @param {string} xml
 * @returns {{ tag: string, attrs: Record<string,string>, children: any[] }}
 */
export function parseXml(xml) {
  const root = { tag: '#root', attrs: {}, children: [] }
  const stack = [root]
  let i = 0
  const text = String(xml)

  while (i < text.length) {
    const lt = text.indexOf('<', i)
    if (lt < 0) {
      const tail = text.slice(i)
      if (tail.trim() !== '') stack[stack.length - 1].children.push({ tag: '#text', attrs: {}, children: [], value: tail })
      break
    }
    if (lt > i) {
      const chunk = text.slice(i, lt)
      stack[stack.length - 1].children.push({ tag: '#text', attrs: {}, children: [], value: chunk })
    }

    // 注释、处理指令、DOCTYPE 一律跳过。
    if (text.startsWith('<!--', lt)) {
      const end = text.indexOf('-->', lt + 4)
      i = end < 0 ? text.length : end + 3
      continue
    }
    if (text.startsWith('<?', lt) || text.startsWith('<!', lt)) {
      const end = text.indexOf('>', lt)
      i = end < 0 ? text.length : end + 1
      continue
    }

    const gt = text.indexOf('>', lt)
    if (gt < 0) break
    const inner = text.slice(lt + 1, gt)

    if (inner.startsWith('/')) {
      const name = inner.slice(1).trim()
      // 容错：闭合标签对不上时向上找同名节点，找到就把它及更深的一起弹出。
      for (let d = stack.length - 1; d > 0; d--) {
        if (stack[d].tag === name) { stack.length = d; break }
      }
      i = gt + 1
      continue
    }

    const selfClosing = inner.endsWith('/')
    const body = selfClosing ? inner.slice(0, -1) : inner
    const space = body.search(/[\s]/)
    const tag = space < 0 ? body : body.slice(0, space)
    const attrs = space < 0 ? {} : parseAttrs(body.slice(space))
    const node = { tag, attrs, children: [] }
    stack[stack.length - 1].children.push(node)
    if (!selfClosing) stack.push(node)
    i = gt + 1
  }
  return root
}

/** `w:val="x" a:embed='y'` → `{ 'w:val': 'x', 'a:embed': 'y' }`。 */
function parseAttrs(source) {
  const attrs = {}
  const re = /([\w:.-]+)\s*=\s*("([^"]*)"|'([^']*)')/g
  let m
  while ((m = re.exec(source)) !== null) {
    attrs[m[1]] = decodeEntities(m[3] ?? m[4] ?? '')
  }
  return attrs
}

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: '\u00a0' }

/** 只解 Word 会写出来的那几个实体与数字实体。 */
export function decodeEntities(s) {
  return String(s).replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z]+);/g, (all, body) => {
    if (body.startsWith('#x') || body.startsWith('#X')) {
      const code = Number.parseInt(body.slice(2), 16)
      return Number.isFinite(code) ? String.fromCodePoint(code) : all
    }
    if (body.startsWith('#')) {
      const code = Number.parseInt(body.slice(1), 10)
      return Number.isFinite(code) ? String.fromCodePoint(code) : all
    }
    return ENTITIES[body] ?? all
  })
}

/** 深度优先收集所有指定标签名（含自身）。 */
function findAll(node, tag, out = []) {
  if (node.tag === tag) out.push(node)
  for (const child of node.children ?? []) findAll(child, tag, out)
  return out
}

/** 取第一个直接子节点。 */
function child(node, tag) {
  return (node.children ?? []).find((c) => c.tag === tag)
}

/** 沿路径取第一个后代（每层只认直接子节点的 tag）。 */
function path(node, tags) {
  let cur = node
  for (const tag of tags) {
    if (!cur) return undefined
    cur = child(cur, tag)
  }
  return cur
}

/** 节点的纯文本（含嵌套）。 */
function textOf(node) {
  if (!node) return ''
  if (node.tag === '#text') return node.value ?? ''
  if (node.tag === 'w:tab') return '\t'
  if (node.tag === 'w:br' || node.tag === 'w:cr') return '\n'
  return (node.children ?? []).map(textOf).join('')
}

/* ───────────────────────────── 段落与表格 ───────────────────────────── */

/** `Heading 1` / `标题 1` / `1` 都要认出来；返回 0 表示不是标题。 */
export function headingLevel(styleId) {
  const s = String(styleId ?? '').trim()
  if (s === '') return 0
  const m = s.match(/^(?:heading|标题)\s*([1-9])$/i) || s.match(/^([1-9])$/)
  return m ? Number(m[1]) : 0
}

/**
 * 一个 `w:p` 的语义：标题级别、正文 Markdown。
 *
 * @param {any} para
 * @param {{ images: Map<string, Buffer>, rewriteImage: (src:string)=>string, mediaOf: (rId:string)=>string|null }} ctx
 * @returns {{ level: number, markdown: string }}
 */
function paragraphToBlock(para, ctx) {
  const pPr = child(para, 'w:pPr')
  const styleId = pPr ? child(pPr, 'w:pStyle')?.attrs['w:val'] : ''
  const outline = pPr ? child(pPr, 'w:outlineLvl')?.attrs['w:val'] : undefined

  // `w:outlineLvl` 是 0-based：0 → 1 级标题。它比样式名可靠，优先。
  let level = 0
  if (outline !== undefined && /^\d+$/.test(String(outline))) {
    const n = Number(outline)
    if (n >= 0 && n <= 8) level = n + 1
  }
  if (level === 0) level = headingLevel(styleId)

  // 列表判定两条路：`w:numPr` 在段落里（Word 手工编号），或者段落样式是
  // `List Bullet` / `List Number` / `列表段落` 这类（python-docx 与多数模板
  // 把编号写在样式定义里，段落上只有 `w:pStyle`）。只认前者会把整份带项目
  // 符号的讲义解析成一串普通段落。
  const listStyle = /^(?:list|列表)/i.test(String(styleId ?? ''))
  const numbered = Boolean((pPr && child(pPr, 'w:numPr')) || listStyle)
  const parts = []
  for (const node of para.children ?? []) {
    if (node.tag === 'w:r') {
      parts.push(runText(node, ctx))
    } else if (node.tag === 'm:oMath' || node.tag === 'm:oMathPara') {
      const tex = textOf(node).trim()
      if (tex !== '') parts.push(`$${tex}$`)
    } else if (node.tag === 'w:hyperlink') {
      const label = (node.children ?? []).map((c) => (c.tag === 'w:r' ? runText(c, ctx) : '')).join('')
      const rid = child(node, 'w:hyperlink')?.attrs?.['r:id'] ?? node.attrs['r:id'] ?? ''
      const href = ctx.hrefOf?.(rid) ?? ''
      parts.push(href && label ? `[${label}](${href})` : label)
    } else if (node.tag === 'w:ins' || node.tag === 'w:smartTag' || node.tag === 'w:sdt' || node.tag === 'w:sdtContent') {
      parts.push(textOf(node))
    }
  }

  let md = parts.join('').replace(/[ \t]+$/g, '')
  const { text: clean, replaced } = normaliseWedge(md)
  if (replaced > 0) ctx.wedge = (ctx.wedge ?? 0) + replaced
  md = clean

  if (level > 0 && md.trim() !== '') {
    return { level: Math.min(level, 6), markdown: `${'#'.repeat(Math.min(level, 6))} ${md.trim()}` }
  }
  if (md.trim() === '') return { level: 0, markdown: '' }
  if (numbered) return { level: 0, markdown: `- ${md.trim()}` }
  return { level: 0, markdown: md.trim() }
}

/** 一个 `w:r` 的文本，带粗体/斜体/删除线标记与内嵌图片。 */
function runText(run, ctx) {
  const rPr = child(run, 'w:rPr')
  const bold = Boolean(rPr && child(rPr, 'w:b'))
  const italic = Boolean(rPr && child(rPr, 'w:i'))
  const strike = Boolean(rPr && child(rPr, 'w:strike'))

  let out = ''
  for (const node of run.children ?? []) {
    if (node.tag === 'w:t') out += decodeEntities(node.children.map((c) => c.value ?? '').join(''))
    else if (node.tag === 'w:tab') out += ' '
    else if (node.tag === 'w:br' || node.tag === 'w:cr') out += '\n'
    else if (node.tag === 'm:oMath') {
      const tex = textOf(node).trim()
      if (tex !== '') out += `$${tex}$`
    } else if (node.tag === 'w:drawing' || node.tag === 'w:pict' || node.tag === 'w:object') {
      const blip = findAll(node, 'a:blip')[0]
      const rid = blip?.attrs['r:embed'] ?? blip?.attrs['r:link'] ?? ''
      const media = rid ? ctx.mediaOf(rid) : null
      if (media && ctx.images.has(media)) out += `![图片](${ctx.rewriteImage(media)})`
      else if (media) out += `![图片](${ctx.rewriteImage(media)})`
    }
  }
  if (out === '') return ''
  // 首尾空白不参与标记，否则 `** 文字 **` 在 Markdown 里不生效。
  const lead = out.match(/^\s*/)[0]
  const tail = out.match(/\s*$/)[0]
  const core = out.slice(lead.length, out.length - tail.length)
  if (core === '') return out
  let marked = core
  if (bold && italic) marked = `***${core}***`
  else if (bold) marked = `**${core}**`
  else if (italic) marked = `*${core}*`
  if (strike) marked = `~~${marked}~~`
  return `${lead}${marked}${tail}`
}

/** `w:tbl` → GFM 表格；合并单元格按左上角保留降级。 */
function tableToMarkdown(tbl) {
  const rows = findAll(tbl, 'w:tr')
  const matrix = []
  for (const row of rows) {
    const cells = []
    for (const cell of (row.children ?? []).filter((c) => c.tag === 'w:tc')) {
      const tcPr = child(cell, 'w:tcPr')
      const span = Number(tcPr ? child(tcPr, 'w:gridSpan')?.attrs['w:val'] ?? 1 : 1) || 1
      const vMerge = tcPr ? child(tcPr, 'w:vMerge') : undefined
      const continued = vMerge !== undefined && (vMerge.attrs['w:val'] ?? 'continue') === 'continue'
      const text = findAll(cell, 'w:p').map((p) => textOf(p).replace(/\s+/g, ' ').trim()).filter(Boolean).join(' ')
      cells.push(continued ? '' : text.replace(/\|/g, '\\|'))
      for (let k = 1; k < span; k++) cells.push('')
    }
    if (cells.length > 0) matrix.push(cells)
  }
  if (matrix.length === 0) return ''
  const width = Math.max(...matrix.map((r) => r.length))
  const norm = matrix.map((r) => [...r, ...Array(Math.max(0, width - r.length)).fill('')])
  const head = norm[0]
  const lines = [`| ${head.join(' | ')} |`, `| ${head.map(() => '---').join(' | ')} |`]
  for (const row of norm.slice(1)) lines.push(`| ${row.join(' | ')} |`)
  return lines.join('\n')
}

/* ───────────────────────────── 主体 ───────────────────────────── */

/**
 * 解析一个 `.docx`，产出与 `middleToParsed` 同形的 `parsed`。
 *
 * @param {Buffer} buf
 * @param {{ title?: string, pageOffset?: number }} [opts]
 * @returns {Promise<{
 *   units: {title:string, level:number, chapterKey:number[], pageStart:number|null,
 *           pageEnd:number|null, markdown:string}[],
 *   pageCount: number, wedgeReplaced: number, images: string[], blocks: number,
 *   imageBuffers: Map<string, Buffer>, missingImages: number,
 * }>}
 */
export async function parseDocx(buf, opts = {}) {
  const zip = readZip(buf)
  const docXml = zip.text('word/document.xml')
  if (docXml === null) throw new Error('docx：缺少 word/document.xml，不是合法的 Word 文档')

  // rId → word/media 下的文件名；缺 rels 时图片只是丢引用，不该整篇失败。
  const mediaOf = new Map()
  const hrefOf = new Map()
  const relsXml = zip.text('word/_rels/document.xml.rels')
  if (relsXml !== null) {
    const rels = parseXml(relsXml)
    for (const rel of findAll(rels, 'Relationship')) {
      const id = rel.attrs['Id'] ?? ''
      const target = rel.attrs['Target'] ?? ''
      const type = rel.attrs['Type'] ?? ''
      if (!id || !target) continue
      if (type.endsWith('/image')) mediaOf.set(id, posix.basename(target.replace(/\\/g, '/')))
      else if (type.endsWith('/hyperlink')) hrefOf.set(id, target)
    }
  }

  const imageBuffers = new Map()
  let missingImages = 0
  const usedNames = new Map()
  /** 原图名 → 落盘名（同名不同内容不会撞车）。 */
  const nameOf = (media) => {
    if (usedNames.has(media)) return usedNames.get(media)
    const ext = (media.match(/\.[a-z0-9]+$/i)?.[0] ?? '.png').toLowerCase()
    const stem = slugify(media.replace(/\.[a-z0-9]+$/i, ''), 'img')
    let name = `docx_${stem}${ext}`
    let n = 2
    while ([...usedNames.values()].includes(name)) { name = `docx_${stem}_${n}${ext}`; n += 1 }
    usedNames.set(media, name)
    return name
  }

  const ctx = {
    images: imageBuffers,
    mediaOf: (rid) => mediaOf.get(rid) ?? null,
    hrefOf: (rid) => hrefOf.get(rid) ?? '',
    rewriteImage: (media) => posix.join('images', nameOf(media)),
    wedge: 0,
  }

  const doc = parseXml(docXml)
  const body = findAll(doc, 'w:body')[0]
  if (!body) throw new Error('docx：word/document.xml 里没有 w:body')

  /** @type {{title:string, level:number, chapterKey:number[], pageStart:number|null, pageEnd:number|null, chunks:string[]}[]} */
  const units = []
  let current = {
    title: '前言', level: 0, chapterKey: [0, 0, 0], pageStart: null, pageEnd: null, chunks: [],
  }
  units.push(current)
  let blocks = 0

  const pushChunk = (md) => {
    if (md === '') return
    current.chunks.push(md)
    blocks += 1
  }

  for (const node of body.children ?? []) {
    if (node.tag === 'w:p') {
      const { level, markdown } = paragraphToBlock(node, ctx)
      if (markdown === '') continue
      if (level > 0) {
        const title = markdown.replace(/^#+\s*/, '').trim() || '未命名章节'
        // 标题永远开启自己的单元：正文已有时才切，否则它只是给前言单元补标题。
        if (current.chunks.length > 0 || current.title !== '前言') {
          current = {
            title, level, chapterKey: chapterKeyOf(title).key, pageStart: null, pageEnd: null, chunks: [],
          }
          units.push(current)
        } else {
          current.title = title
          current.level = level
          current.chapterKey = chapterKeyOf(title).key
        }
        pushChunk(markdown)
        continue
      }
      pushChunk(markdown)
      continue
    }

    if (node.tag === 'w:tbl') {
      const md = tableToMarkdown(node)
      if (md !== '') pushChunk(md)
      continue
    }

    // `w:sdt` 之类的容器：把里面的段落按顺序再走一遍。
    if (node.tag === 'w:sdt' || node.tag === 'w:sdtContent' || node.tag === 'w:customXml') {
      for (const inner of findAll(node, 'w:p')) {
        const { level, markdown } = paragraphToBlock(inner, ctx)
        if (markdown === '') continue
        if (level > 0 && current.chunks.length > 0) {
          const title = markdown.replace(/^#+\s*/, '').trim() || '未命名章节'
          current = { title, level, chapterKey: chapterKeyOf(title).key, pageStart: null, pageEnd: null, chunks: [] }
          units.push(current)
        }
        pushChunk(markdown)
      }
    }
  }

  // 图片本体：只在正文真的引用过时才写盘，避免把模板残留的 logo 拖进金库。
  // 注意收集来源是 `chunks`（拍平前的容器），不是 `markdown`——后者要到函数
  // 末尾才拼出来，早一步读它只会读到 `undefined`，结果是「引用了但一张没写」。
  const referenced = new Set()
  for (const unit of units) {
    for (const chunk of unit.chunks) {
      for (const m of chunk.matchAll(/\]\(images\/([^)]+)\)/g)) referenced.add(m[1])
    }
  }
  for (const [media, name] of usedNames) {
    if (!referenced.has(name)) continue
    const data = zip.read(`word/media/${media}`) ?? zip.read(media)
    if (data === null) { missingImages += 1; continue }
    imageBuffers.set(name, data)
  }
  // `chunks` 只是过渡容器，交出去之前拍平成 `markdown`。
  const flat = units
    .filter((u) => u.chunks.length > 0)
    .map((u) => ({
      title: u.title,
      level: u.level,
      chapterKey: u.chapterKey,
      pageStart: u.pageStart,
      pageEnd: u.pageEnd,
      markdown: u.chunks.join('\n\n'),
    }))

  return {
    units: flat,
    pageCount: 0,
    wedgeReplaced: ctx.wedge ?? 0,
    images: [...usedNames.keys()],
    blocks,
    imageBuffers,
    missingImages,
  }
}

/** 供导入器判断：这个 ZIP 是不是 docx（而不是 pptx/xlsx 或损坏文件）。 */
export function looksLikeDocx(buf) {
  try {
    const zip = readZip(buf)
    return zip.has('word/document.xml')
  } catch {
    return false
  }
}
