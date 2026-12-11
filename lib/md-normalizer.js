/**
 * 教材正文的「归一化 + Markdown 编译」中间层。
 *
 * 职责边界（v17 归一化架构）：
 *   1. `compileHtmlToMd(html)` —— 把旧教学 HTML 无损映射成标准 GFM（纯函数，不碰磁盘）。
 *   2. `writeMarkdownUnits(...)` —— 把切片写进 vault，顺带维护 `assets/` 资产池。
 *   3. `readUnitBody(dataDir, unit)` —— 全仓库唯一的「读切片正文」入口。
 *   4. Frontmatter / 目录 / 字数等派生信息的计算。
 *
 * 三条硬约束：
 *   - **零构建器**：输出是纯文本 `.md`，浏览器/离线编辑器都能直接读。
 *   - **零外网**：图片一律内容寻址落在 `vault/<subject>/assets/<sha256>.<ext>`，
 *     正文写相对路径，`<script>`/`<style>`/CDN `<link>` 全部剥掉。
 *   - **单向数据流**：原始原料（PDF/HTML）→ 中间模型（IntermediateDoc）→ Markdown → 渲染。
 *     本文件只做「中间模型 → Markdown」这一段，不反过来解析 Markdown 当数据源。
 */

import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, posix } from 'node:path'

import { decrementMediaAsset, upsertMediaAsset } from './db.js'

/** 归一化后切片的扩展名。全仓库只认这一个。 */
export const MD_EXT = '.md'

/** 学科级资产目录名（相对 `vault/<subjectId>/`）。 */
export const ASSETS_DIR = 'assets'

/** 允许进资产池的图片扩展名（与 `lib/images.js` 的 IMAGE_TYPES 保持同集合）。 */
export const ASSET_EXT_MIME = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  svg: 'image/svg+xml',
}

/**
 * 编译期的图片占位符。
 *
 * 切片的**最终落盘路径**决定了图片该写几级 `../`，而路径要等 `writeMarkdownUnits`
 * 选好 `seq_title.md` 才确定，所以编译器先留占位符，落盘时统一替换。
 * 用 `\u0000` 包起来，任何漏替换都会在写盘前的断言里被抓住。
 */
const ASSET_TOKEN_PREFIX = '\u0000asset:'

/**
 * 文件名清洗：保留中文，只把路径非法字符和空白换掉。
 * @param {unknown} input
 * @param {string} fallback
 * @returns {string}
 */
export function slugify(input, fallback = 'untitled') {
  const s = String(input ?? '')
    .replace(/[\\/:*?"<>|]/g, '_')
    .replace(/[\u0000-\u001f]/g, '')
    .replace(/\s+/g, '_')
    .replace(/^[._]+|[._]+$/g, '')
    .slice(0, 80)
  return s || fallback
}

/**
 * 计算正文引用图片时应写的相对路径。
 *
 * 切片在 `vault/<subject>/<doc_role>/<res>/chapters/0001_x.md`，资产在
 * `vault/<subject>/assets/<sha>.png`，层级会随 `doc_role`/资源目录深度变化，
 * 因此一律动态求相对路径，绝不硬编码 `../` 的个数。
 *
 * @param {string} unitRelPath - 相对 `vault/<subjectId>/` 的切片路径，用 `/` 分隔。
 * @param {string} filename - 形如 `<sha256>.png`。
 * @returns {string} 例如 `../../../assets/ab12….png`
 */
export function assetRef(unitRelPath, filename) {
  const from = posix.dirname('/' + String(unitRelPath).replace(/^\/+/, ''))
  return posix.relative(from, `/${ASSETS_DIR}/${filename}`)
}

/**
 * 从一段 Markdown 里取出所有被引用的资产文件名。
 * @param {string} markdown
 * @returns {string[]} `<sha256>.<ext>` 列表（可能重复）
 */
export function collectAssetRefs(markdown) {
  const out = []
  const re = /(?:\.\.\/)+assets\/([a-f0-9]{64}\.[a-z0-9]+)/gi
  for (const m of String(markdown ?? '').matchAll(re)) out.push(m[1].toLowerCase())
  return out
}

// ───────────────────────────── Frontmatter ─────────────────────────────

/**
 * 生成 YAML Frontmatter。
 *
 * 只写标量，值统一双引号包裹并转义——YAML 的自动类型推断会把 `0001` 当数字、
 * 把 `yes` 当布尔，标题里带冒号更是直接报错，所以宁可变丑也不能靠猜。
 *
 * @param {Record<string, string | number | null | undefined>} meta
 * @returns {string} `---\n...\n---\n`
 */
export function buildFrontmatter(meta) {
  const lines = ['---']
  for (const [key, value] of Object.entries(meta)) {
    if (value === null || value === undefined || value === '') continue
    const text = typeof value === 'number' ? String(value) : String(value)
    lines.push(`${key}: "${text.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\r?\n/g, ' ')}"`)
  }
  lines.push('---', '')
  return lines.join('\n')
}

/**
 * 拆出 Frontmatter 与正文。
 * @param {string} markdown
 * @returns {{ data: Record<string, string>, body: string }}
 */
export function parseFrontmatter(markdown) {
  const text = String(markdown ?? '')
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(text)
  if (!m) return { data: {}, body: text }
  const data = {}
  for (const line of m[1].split(/\r?\n/)) {
    const kv = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(line)
    if (!kv) continue
    let value = kv[2].trim()
    if (value.startsWith('"') && value.endsWith('"')) value = value.slice(1, -1)
      .replace(/\\"/g, '"')
      .replace(/\\\\/g, '\\')
    data[kv[1]] = value
  }
  return { data, body: text.slice(m[0].length) }
}

/**
 * 去掉 Frontmatter，只留正文（读正文的唯一入口都会先过这一层）。
 * @param {string} markdown
 * @returns {string}
 */
export function stripFrontmatter(markdown) {
  return parseFrontmatter(markdown).body
}

// ──────────────────────── 派生信息：标题 / 字数 ────────────────────────

/**
 * 提取二三级标题做目录。
 *
 * 只认 `##` 与 `###`（文档自己的一级标题是 `#`，不重复进目录），并且跳过
 * 代码块内的 `#`——` ```bash\n# comment` 不是标题。
 *
 * @param {string} body - 已去 Frontmatter 的正文
 * @returns {{ level: number, text: string }[]}
 */
export function headingOutline(body) {
  const out = []
  let fenced = false
  for (const raw of String(body ?? '').split(/\r?\n/)) {
    if (/^\s*(```|~~~)/.test(raw)) {
      fenced = !fenced
      continue
    }
    if (fenced) continue
    const m = /^(#{2,3})\s+(.+?)\s*#*\s*$/.exec(raw)
    if (!m) continue
    out.push({ level: m[1].length, text: m[2].trim() })
  }
  return out
}

/**
 * 正文字数：去掉全部空白后的字符数（中英文混排下唯一稳定的口径）。
 * @param {string} body
 * @returns {number}
 */
export function bodyCharCount(body) {
  return String(body ?? '').replace(/\s+/g, '').length
}

// ───────────────────────────── HTML → Markdown ─────────────────────────────

const VOID_TAGS = new Set([
  'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input',
  'link', 'meta', 'param', 'source', 'track', 'wbr',
])

/** 直接丢弃、连文字都不保留的标签。 */
const DROP_TAGS = new Set(['script', 'style', 'noscript', 'template', 'iframe', 'svg', 'head', 'title', 'meta', 'link'])

const BLOCK_TAGS = new Set([
  'address', 'article', 'aside', 'blockquote', 'details', 'div', 'dl', 'dd', 'dt',
  'fieldset', 'figcaption', 'figure', 'footer', 'form', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
  'header', 'hr', 'li', 'main', 'nav', 'ol', 'p', 'pre', 'section', 'table', 'ul',
])

const TAG_RE = /<(\/?)([a-zA-Z][a-zA-Z0-9:-]*)((?:"[^"]*"|'[^']*'|[^>])*)>/g

/**
 * 极简 DOM 解析：只服务 `compileHtmlToMd`。
 *
 * 旧教学 HTML 是自家生成的规整标签，不需要容错到浏览器级别；这里刻意不引
 * 任何依赖（零构建约束），也不处理 `<template>`/影子树这类用不到的东西。
 *
 * @param {string} html
 * @returns {{ tag: string, attrs: Record<string, string>, children: any[] }}
 */
function parseHtml(html) {
  const root = { tag: '#root', attrs: {}, children: [] }
  const stack = [root]
  const push = (node) => stack[stack.length - 1].children.push(node)
  const text = String(html ?? '')
  let cursor = 0

  while (cursor < text.length) {
    const lt = text.indexOf('<', cursor)
    if (lt === -1) {
      if (cursor < text.length) push({ tag: '#text', text: text.slice(cursor) })
      break
    }
    if (lt > cursor) push({ tag: '#text', text: text.slice(cursor, lt) })

    // 注释与 doctype / processing instruction 直接跳过。
    if (text.startsWith('<!--', lt)) {
      const end = text.indexOf('-->', lt + 4)
      cursor = end === -1 ? text.length : end + 3
      continue
    }
    if (text.startsWith('<!', lt) || text.startsWith('<?', lt)) {
      const end = text.indexOf('>', lt)
      cursor = end === -1 ? text.length : end + 1
      continue
    }

    TAG_RE.lastIndex = lt
    const m = TAG_RE.exec(text)
    if (!m) {
      push({ tag: '#text', text: text.slice(lt) })
      break
    }
    cursor = TAG_RE.lastIndex
    const closing = m[1] === '/'
    const tag = m[2].toLowerCase()
    const attrs = parseAttrs(m[3] ?? '')

    if (closing) {
      // 弹到匹配的父节点；标签不配对时静默忽略，别把整篇文档带偏。
      for (let i = stack.length - 1; i > 0; i -= 1) {
        if (stack[i].tag === tag) {
          stack.length = i
          break
        }
      }
      continue
    }
    const node = { tag, attrs, children: [] }
    push(node)
    if (!VOID_TAGS.has(tag) && !/\/\s*$/.test(m[3] ?? '')) stack.push(node)
  }
  return root
}

function parseAttrs(raw) {
  const attrs = {}
  const re = /([a-zA-Z_:@][-a-zA-Z0-9_:.]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>`]+))/g
  for (const m of String(raw ?? '').matchAll(re)) {
    attrs[m[1].toLowerCase()] = decodeEntities(m[2] ?? m[3] ?? m[4] ?? '')
  }
  return attrs
}

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', '#39': "'", '#160': ' ' }

function decodeEntities(text) {
  return String(text ?? '').replace(/&(#?[a-zA-Z0-9]+);/g, (whole, name) => {
    if (ENTITIES[name] !== undefined) return ENTITIES[name]
    if (name.startsWith('#x') || name.startsWith('#X')) {
      const code = Number.parseInt(name.slice(2), 16)
      return Number.isFinite(code) ? String.fromCodePoint(code) : whole
    }
    if (name.startsWith('#')) {
      const code = Number.parseInt(name.slice(1), 10)
      return Number.isFinite(code) ? String.fromCodePoint(code) : whole
    }
    return whole
  })
}

/** 行内文本转义：保住 `$...$` 里的数学，只转义会破坏 GFM 的字符。 */
function escapeInline(text) {
  const mathRe = /\$[^$\n]+\$/g
  let out = ''
  let last = 0
  const esc = (s) => s.replace(/[\\`*_]/g, (c) => `\\${c}`)
  for (const m of text.matchAll(mathRe)) {
    out += esc(text.slice(last, m.index))
    out += m[0]
    last = m.index + m[0].length
  }
  out += esc(text.slice(last))
  return out
}

/** 行首转义：`#`、`>`、`-`、`1.` 出现在段首会被当成块语法。 */
function escapeLineStart(text) {
  return text.replace(/^(\s*)([#>+-]|\d+\.)/, (whole, lead, mark) => `${lead}\\${mark}`)
}

function collapse(text) {
  return String(text ?? '').replace(/\s+/g, ' ')
}

function decodeMath(raw) {
  let tex = String(raw ?? '').trim()
  tex = tex.replace(/^\$\$([\s\S]*)\$\$$/, '$1')
  tex = tex.replace(/^\$([\s\S]*)\$$/, '$1')
  tex = tex.replace(/^\\\[([\s\S]*)\\\]$/, '$1')
  tex = tex.replace(/^\\\(([\s\S]*)\\\)$/, '$1')
  return tex.trim()
}

const CARD_LABELS = {
  warn: '注意',
  key: '核心结论',
  rel: '关联拓展',
  quote: '',
}

const TAG_LABELS = {
  't-add': '补充',
  't-imp': '隐含',
  't-cau': '易错',
}

function classList(node) {
  return String(node.attrs?.class ?? '').split(/\s+/).filter(Boolean)
}

/**
 * 递归渲染入口。
 * @returns {string} 空串表示该节点没有可输出的内容
 */
function renderNode(node, ctx) {
  if (!node) return ''
  if (node.tag === '#text') {
    const raw = collapse(decodeEntities(node.text))
    if (!raw.trim()) return ctx.inline ? ' ' : ''
    const escaped = escapeInline(raw)
    return ctx.inline ? escaped : escapeLineStart(escaped.trim())
  }
  if (DROP_TAGS.has(node.tag)) return ''

  const kids = () => (ctx.inline ? inlineChildren(node, ctx) : renderBlocks(node.children, ctx))
  const classes = classList(node)

  switch (node.tag) {
    case 'h1': case 'h2': case 'h3': case 'h4': case 'h5': case 'h6': {
      const level = Number(node.tag[1])
      const text = inlineChildren(node, { ...ctx, inline: true }).trim()
      return text ? `${'#'.repeat(level)} ${text}` : ''
    }
    case 'p': {
      const text = inlineChildren(node, { ...ctx, inline: true }).trim()
      return text
    }
    case 'strong': case 'b': {
      const text = inlineChildren(node, { ...ctx, inline: true }).trim()
      return text ? `**${text}**` : ''
    }
    case 'em': case 'i': {
      const text = inlineChildren(node, { ...ctx, inline: true }).trim()
      return text ? `*${text}*` : ''
    }
    case 'del': case 's': {
      const text = inlineChildren(node, { ...ctx, inline: true }).trim()
      return text ? `~~${text}~~` : ''
    }
    case 'code': {
      const text = collapse(rawText(node)).trim()
      return text ? `\`${text.replace(/`/g, "'")}\`` : ''
    }
    case 'br':
      return ctx.inline ? '  \n' : '\n'
    case 'hr':
      return '---'
    case 'a': {
      const text = inlineChildren(node, { ...ctx, inline: true }).trim()
      const href = node.attrs?.href ?? ''
      if (!text) return ''
      if (!href || /^javascript:/i.test(href)) return text
      return `[${text}](${href})`
    }
    case 'img':
      return renderImage(node, ctx)
    case 'ul': case 'ol':
      return renderList(node, ctx)
    case 'li':
      return renderFlow(node, ctx)
    case 'table':
      return renderTable(node, ctx)
    case 'blockquote':
      return prefixQuote(renderBlocks(node.children, ctx))
    case 'pre':
      return renderPre(node)
    case 'figure': {
      const parts = []
      for (const child of node.children) {
        const html = renderNode(child, ctx)
        if (html) parts.push(html)
      }
      return parts.join('\n\n')
    }
    case 'figcaption': {
      const text = inlineChildren(node, { ...ctx, inline: true }).trim()
      return text ? `*${text}*` : ''
    }
    case 'dl': {
      const parts = []
      for (const child of node.children) {
        if (child.tag === 'dt') {
          const text = inlineChildren(child, { ...ctx, inline: true }).trim()
          if (text) parts.push(`**${text}**`)
        } else if (child.tag === 'dd') {
          const text = renderBlocks(child.children, ctx)
          if (text) parts.push(text)
        }
      }
      return parts.join('\n\n')
    }
    case 'span': {
      const tagClass = classes.find((c) => TAG_LABELS[c])
      if (tagClass) {
        const label = TAG_LABELS[tagClass]
        // 徽标后面必须留一个空格：源 HTML 常见 `<span>补充</span><strong>…</strong>`，
        // 直接拼成 `**[补充]****为什么…**` 会把两块粗体粘成一坨。
        return `**[${label}]** `
      }
      return inlineChildren(node, { ...ctx, inline: true })
    }
    case 'div': {
      if (classes.includes('eq')) {
        const tex = decodeMath(rawText(node))
        return tex ? `\n\n$$\n${tex}\n$$\n\n`.trim() : ''
      }
      if (classes.includes('card')) {
        const kind = classes.find((c) => c in CARD_LABELS && c !== 'card') ?? ''
        const label = CARD_LABELS[kind] ?? ''
        const inner = renderBlocks(node.children, ctx)
        if (!inner) return ''
        return prefixQuote(label ? `**[${label}]**\n\n${inner}` : inner)
      }
      return kids()
    }
    default:
      if (BLOCK_TAGS.has(node.tag)) return kids()
      return inlineChildren(node, { ...ctx, inline: true })
  }
}

function rawText(node) {
  if (!node) return ''
  if (node.tag === '#text') return decodeEntities(node.text)
  if (DROP_TAGS.has(node.tag)) return ''
  return (node.children ?? []).map(rawText).join('')
}

function inlineChildren(node, ctx) {
  const out = []
  for (const child of node.children ?? []) {
    const html = renderNode(child, { ...ctx, inline: true })
    if (html === '' && child.tag === '#text') continue
    out.push(html)
  }
  return tidySpaces(out.join(''))
}

/**
 * 「流式」渲染：容器里有块级子节点就走块渲染，否则按行内拼。
 *
 * `<li>` 必须走这里——`<li><strong>标题</strong>：正文</li>` 若是按块渲染，粗体
 * 和后面的文本会被拆成两段，列表项内容直接就散了。
 */
function renderFlow(node, ctx) {
  const children = (node.children ?? []).filter((c) => !(c.tag === '#text' && !collapse(c.text).trim()))
  const hasBlock = children.some((c) => BLOCK_TAGS.has(c.tag) || (c.tag === 'div' && !classList(c).includes('eq')))
  return hasBlock ? renderBlocks(node.children, ctx) : inlineChildren(node, ctx).trim()
}

/** 折叠行内多余空格，但不碰行尾两个空格的硬换行。 */
function tidySpaces(text) {
  return String(text ?? '').replace(/([^\n ]) {2,}(?=[^\n])/g, '$1 ')
}

function renderBlocks(nodes, ctx) {
  const parts = []
  for (const node of nodes ?? []) {
    const html = renderNode(node, { ...ctx, inline: false })
    const trimmed = String(html ?? '').replace(/\n{3,}/g, '\n\n').trim()
    if (trimmed) parts.push(trimmed)
  }
  return parts.join('\n\n')
}

function renderImage(node, ctx) {
  const src = node.attrs?.src ?? ''
  const alt = collapse(node.attrs?.alt ?? '').trim()
  if (!src) return ''
  const resolved = ctx.resolveImage?.(src, alt)
  if (!resolved) {
    // 解析不到就退回原始引用，迁移报告会把它列进 missing，绝不静默吞掉。
    return alt ? `![${alt}](${src})` : `![](${src})`
  }
  const token = `${ASSET_TOKEN_PREFIX}${resolved.sha256}.${resolved.ext}\u0000`
  return `![${alt}](${token})`
}

function renderList(node, ctx) {
  const ordered = node.tag === 'ol'
  const start = Number(node.attrs?.start ?? 1) || 1
  const items = []
  let index = 0
  for (const child of node.children ?? []) {
    if (child.tag !== 'li') {
      // 列表里偶尔直接塞 `<p>`，按无标号内容处理。
      const html = renderNode(child, { ...ctx, inline: false }).trim()
      if (html) items.push(indentBlock(html, '  '))
      continue
    }
    const marker = ordered ? `${start + index}.` : '-'
    index += 1
    const body = renderFlow(child, ctx)
    const lines = body.split('\n')
    const indented = lines.map((line, i) => (i === 0 ? line : line ? `  ${line}` : line)).join('\n')
    items.push(`${marker} ${indented}`.trimEnd())
  }
  return items.join('\n')
}

function renderTable(node, ctx) {
  const rows = []
  const walk = (n) => {
    for (const child of n.children ?? []) {
      if (child.tag === 'tr') rows.push(child)
      else if (child.tag !== '#text') walk(child)
    }
  }
  walk(node)
  if (rows.length === 0) return ''

  const grid = rows.map((tr) => {
    const cells = []
    for (const cell of tr.children ?? []) {
      if (cell.tag !== 'th' && cell.tag !== 'td') continue
      const text = inlineChildren(cell, { ...ctx, inline: true })
        .replace(/\|/g, '\\|')
        .replace(/\n+/g, '<br>')
        .trim()
      cells.push(text || ' ')
    }
    return cells
  })
  const width = Math.max(...grid.map((r) => r.length))
  const pad = (r) => [...r, ...Array(Math.max(0, width - r.length)).fill(' ')]
  const header = pad(grid[0])
  const body = grid.slice(1).map(pad)
  const lines = [
    `| ${header.join(' | ')} |`,
    `| ${Array(width).fill('---').join(' | ')} |`,
    ...body.map((r) => `| ${r.join(' | ')} |`),
  ]
  return lines.join('\n')
}

function renderPre(node) {
  const codeNode = (node.children ?? []).find((c) => c.tag === 'code')
  const text = (codeNode ? rawText(codeNode) : rawText(node)).replace(/\n+$/, '')
  const lang = /language-([a-z0-9+#-]+)/i.exec(codeNode?.attrs?.class ?? '')?.[1] ?? ''
  return `\`\`\`${lang}\n${text}\n\`\`\``
}

function prefixQuote(markdown) {
  const text = String(markdown ?? '').trim()
  if (!text) return ''
  return text
    .split('\n')
    .map((line) => (line ? `> ${line}` : '>'))
    .join('\n')
}

function indentBlock(text, prefix) {
  return String(text)
    .split('\n')
    .map((line) => (line ? `${prefix}${line}` : line))
    .join('\n')
}

/**
 * 把旧教学 HTML 编译成标准 GFM。
 *
 * 语义映射（与 `scripts/verify-md-normalizer.mjs` 的断言一一对应）：
 *   - `<div class="eq">` → 独立行间公式 `$$ … $$`
 *   - `<div class="card warn|key|rel">` → 引用块 + 首行粗体标签（注意/核心结论/关联拓展）
 *   - `<div class="card quote">` → 纯引用块（原文摘录，不加标签）
 *   - `<span class="tagl t-add|t-imp|t-cau">` → 行内粗体徽标 `**[补充|隐含|易错]**`
 *   - `<table>` → GFM 表格；`<img>` → 资产占位符（落盘时换成相对路径）
 *
 * @param {string} html
 * @param {{ resolveImage?: (src: string, alt: string) => ({sha256: string, ext: string, mime: string,
 *          buffer: Buffer} | null) }} [options]
 * @returns {{ markdown: string, images: {sha256: string, ext: string, mime: string,
 *            buffer: Buffer, src: string, alt: string}[], stats: {scripts: number, styles: number, images: number} }}
 */
export function compileHtmlToMd(html, options = {}) {
  const source = String(html ?? '')
  const images = []
  const seen = new Map()
  const stats = {
    scripts: (source.match(/<script\b/gi) ?? []).length,
    styles: (source.match(/<style\b/gi) ?? []).length,
    images: 0,
  }

  const resolveImage = (src, alt) => {
    stats.images += 1
    const resolved = options.resolveImage?.(src, alt)
    if (!resolved) return null
    if (!seen.has(resolved.sha256)) {
      seen.set(resolved.sha256, true)
      images.push({ ...resolved, src, alt })
    }
    return resolved
  }

  const tree = parseHtml(source)
  const bodyStart = indexOfBody(tree)
  const markdown = renderBlocks(bodyStart.children, { resolveImage, inline: false })
    .replace(/\n{3,}/g, '\n\n')
    .trim()

  return { markdown: markdown ? `${markdown}\n` : '', images, stats }
}

/** `<body>` 存在就只取 body 内部的节点，避免把 `<head>` 的空文本带进来。 */
function indexOfBody(node) {
  if (node.tag === 'body') return node
  for (const child of node.children ?? []) {
    if (child.tag === '#text') continue
    const found = indexOfBody(child)
    if (found) return found
  }
  return node.tag === '#root' ? node : null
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

// ───────────────────────── 落盘：切片 + 资产池 ─────────────────────────

function sha256hex(buffer) {
  return createHash('sha256').update(buffer).digest('hex')
}

/**
 * 把一张图片放进学科资产池（内容寻址，重复即复用）。
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{ dataDir: string, subjectId: string, buffer: Buffer, ext: string,
 *          mime?: string, sourceType: string }} input
 * @returns {{ filename: string, relPath: string, written: boolean }}
 */
export function storeAsset(db, input) {
  const ext = String(input.ext ?? 'png').toLowerCase().replace(/^\./, '')
  const mime = input.mime ?? ASSET_EXT_MIME[ext] ?? 'application/octet-stream'
  const sha256 = sha256hex(input.buffer)
  const filename = `${sha256}.${ext}`
  const relPath = `${ASSETS_DIR}/${filename}`
  const absDir = join(input.dataDir, 'vault', input.subjectId, ASSETS_DIR)
  const abs = join(absDir, filename)
  let written = false
  if (!existsSync(abs) || readFileSync(abs).length !== input.buffer.length) {
    mkdirSync(absDir, { recursive: true })
    writeFileSync(abs, input.buffer)
    written = true
  }
  upsertMediaAsset(db, {
    sha256,
    subjectId: input.subjectId,
    relPath,
    mimeType: mime,
    byteSize: input.buffer.length,
    sourceType: input.sourceType,
  })
  return { filename, relPath, written }
}

/**
 * 把编译期占位符换成真正的相对路径。
 * @param {string} markdown
 * @param {string} unitRelPath - 相对 `vault/<subjectId>/`
 * @returns {string}
 */
export function fillAssetRefs(markdown, unitRelPath) {
  return String(markdown ?? '').replace(
    /\u0000asset:([a-f0-9]{64})\.([a-z0-9]+)\u0000/g,
    (whole, sha, ext) => assetRef(unitRelPath, `${sha}.${ext}`),
  )
}

/**
 * 写一批切片到 vault，并维护资产池引用计数。
 *
 * @param {{
 *   db: import('node:sqlite').DatabaseSync,
 *   dataDir: string,
 *   subjectId: string,
 *   relDir: string,
 *   units: { title: string, markdown: string, pageStart?: number|null, pageEnd?: number|null,
 *            level?: number, frontmatter?: Record<string, string|number> }[],
 *   images?: { sha256: string, ext: string, mime?: string, buffer: Buffer }[],
 *   sourceType?: string,
 *   assetSourceType?: 'mineru_crop'|'html_img'|'user_paste',
 *   now?: number,
 * }} options
 * @returns {{ relPath: string, absPath: string, title: string, sha256: string, charCount: number,
 *            headingOutline: {level: number, text: string}[] }[]}
 */
export function writeMarkdownUnits(options) {
  const {
    db,
    dataDir,
    subjectId,
    relDir,
    units,
    images = [],
    assetSourceType = 'html_img',
  } = options

  // 多切片资源沿用金库既有形状 `…/chapters/0001_x.md`；单切片（例如一份 HTML
  // 讲义换成的 `.md`）直接落在资源根，与它替换掉的 `.html` 位置一致。
  // 迁移脚本要「原地换后缀」，因此必须能显式指定为空。
  const subdir = options.unitsSubdir === undefined
    ? (units.length > 1 ? 'chapters' : '')
    : String(options.unitsSubdir)
  const unitDirRel = subdir ? posix.join(String(relDir), subdir) : String(relDir)
  const absDir = join(dataDir, 'vault', subjectId, ...unitDirRel.split('/').filter(Boolean))
  mkdirSync(absDir, { recursive: true })

  for (const image of images) {
    storeAsset(db, { dataDir, subjectId, buffer: image.buffer, ext: image.ext, mime: image.mime, sourceType: assetSourceType })
  }

  const written = []
  units.forEach((unit, i) => {
    const seq = i + 1
    const filename = `${String(seq).padStart(4, '0')}_${slugify(unit.title, 'unit')}${MD_EXT}`
    const unitRelPath = posix.join(unitDirRel.split('/').filter(Boolean).join('/'), filename)
    const body = fillAssetRefs(unit.markdown ?? '', unitRelPath).trim()
    if (body.includes(ASSET_TOKEN_PREFIX)) {
      throw new Error(`asset placeholder left in ${unitRelPath}: 图片解析器返回了未登记的资产`)
    }
    const meta = {
      title: unit.title,
      subject: subjectId,
      unit: seq,
      ...(unit.pageStart ? { page_start: unit.pageStart } : {}),
      ...(unit.pageEnd ? { page_end: unit.pageEnd } : {}),
      ...unit.frontmatter,
    }
    const text = `${buildFrontmatter(meta)}${body}\n`
    const abs = join(absDir, filename)
    writeFileSync(abs, text, 'utf8')
    // 哈希只覆盖正文（不含 Frontmatter）：Frontmatter 里可能有导入时间这类
    // 每次都变的字段，算进去会让「内容没变」的切片被判成变更、幂等失效。
    const sha = sha256hex(Buffer.from(body, 'utf8'))
    written.push({
      relPath: unitRelPath,
      absPath: abs,
      title: unit.title,
      sha256: sha,
      charCount: bodyCharCount(body),
      headingOutline: headingOutline(body),
    })
  })
  return written
}

/**
 * 重新编译后释放不再被引用的图片。
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{ dataDir: string, subjectId: string, previousMarkdown: string,
 *          keptMarkdown: string }} input
 * @returns {{ released: string[], removed: string[] }}
 */
export function releaseUnitAssets(db, input) {
  const kept = new Set(collectAssetRefs(input.keptMarkdown))
  const released = []
  const removed = []
  for (const filename of new Set(collectAssetRefs(input.previousMarkdown))) {
    if (kept.has(filename)) continue
    const sha = filename.split('.')[0]
    released.push(filename)
    const result = decrementMediaAsset(db, sha)
    if (result.deleted && result.relPath) {
      const abs = join(input.dataDir, 'vault', input.subjectId, ...result.relPath.split('/'))
      try {
        rmSync(abs, { force: true })
        removed.push(result.relPath)
      } catch {
        /* 文件可能已被手工删除，库里那条记录才是准的 */
      }
    }
  }
  return { released, removed }
}

// ───────────────────────── 读：全仓库唯一入口 ─────────────────────────

/**
 * 切片在磁盘上的绝对路径。
 * @param {string} dataDir
 * @param {{ subject_id?: string, file_rel_path?: string }} unit
 * @returns {string}
 */
export function unitAbsPath(dataDir, unit) {
  const rel = String(unit?.file_rel_path ?? '')
  if (!rel) throw new Error('unit.file_rel_path is empty')
  const parts = rel.split('/').filter(Boolean)
  return join(dataDir, 'vault', String(unit.subject_id ?? ''), ...parts)
}

/**
 * 读取一份切片正文（已剥离 Frontmatter）。
 *
 * 迁移完成后仓库里**只有** `.md`，因此这里不再有 `.html` 回退——留着回退等于
 * 给「有的切片还没迁完」留后门，问题会被藏起来。路径不是 `.md` 就直接抛错，
 * 由调用方或迁移报告暴露出来。
 *
 * @param {string} dataDir
 * @param {{ subject_id?: string, file_rel_path?: string, body?: string }} unit
 * @returns {string}
 */
export function readUnitBody(dataDir, unit) {
  return readVaultBody(join(dataDir, 'vault'), unit?.subject_id, unit?.file_rel_path)
}

/**
 * 同一个读法，但入口是**金库根**而不是数据根。
 *
 * `ai.js` / `course.js` 拿到的都是 `<data>/vault`（它们的夹具也按这个约定搭），
 * 而检索那边是数据根；两个入口共用一套剥 Frontmatter + 只收 `.md` 的契约，
 * 免得「有的模块剥了、有的模块没剥」这种只会在讲义里看得见的分叉。
 *
 * @param {string} vaultRoot - `<data>/vault`
 * @param {string} subjectId
 * @param {string} relPath - `<doc_role>/<目录>/<文件>.md`
 * @returns {string}
 */
export function readVaultBody(vaultRoot, subjectId, relPath) {
  const rel = String(relPath ?? '')
  if (!rel.endsWith(MD_EXT)) {
    throw new Error(`Invalid normalized unit path: ${rel || '(empty)'}`)
  }
  const parts = rel.split('/').filter(Boolean)
  return stripFrontmatter(readFileSync(join(String(vaultRoot), String(subjectId ?? ''), ...parts), 'utf8')).trim()
}

// ───────────────────── 统一编译器：三路来源 → 同一形状 ─────────────────────

/**
 * 把 `images/<name>` 形式的图片引用换成资产占位符。
 *
 * MinerU 与 DOCX 两条管线都先在正文里写 `images/<原名>`，真正落到
 * `assets/<sha256>.<ext>` 是这一步的事：算哈希 → 去重 → 留占位符。占位符到
 * 落盘时才变成相对路径，见 `fillAssetRefs`。
 *
 * @param {string} markdown
 * @param {Map<string, Buffer>} buffers - 原名 → 图片字节
 * @param {Map<string, {sha256:string, ext:string, mime:string, buffer:Buffer}>} pool
 * @param {string[]} missing - 找不到字节的引用（写进报告的用）
 * @returns {string}
 */
function materializeImages(markdown, buffers, pool, missing) {
  return String(markdown ?? '').replace(/\]\(images\/([^)\s]+)\)/g, (whole, rawName) => {
    const name = decodeURIComponent(rawName)
    const buffer = buffers?.get(name) ?? buffers?.get(rawName) ?? null
    if (!buffer) {
      missing.push(name)
      return whole
    }
    const ext = (/\.([a-z0-9]+)$/i.exec(name)?.[1] ?? 'png').toLowerCase()
    const sha256 = sha256hex(buffer)
    const mime = ASSET_EXT_MIME[ext] ?? 'application/octet-stream'
    if (!pool.has(sha256)) pool.set(sha256, { sha256, ext, mime, buffer })
    return `](${ASSET_TOKEN_PREFIX}${sha256}.${ext}\u0000)`
  })
}

/**
 * MinerU `middle_json` → 统一单元模型。
 *
 * 顺序不可颠倒：**先**跑三段胶水（`^{\wedge}` 修复、页锚点、块边界切章），
 * **再**把裁图登记进资产池。反过来做的话，`content_sha256` 记下的会是修复前的
 * 内容，增量索引会永远认为切片变了。
 *
 * @param {any} middle
 * @param {{ pageOffset?: number, imageBuffers?: Map<string, Buffer> }} [options]
 * @returns {{ units: any[], images: any[], missing: string[], stats: any }}
 */
export function compileMineruMiddleJson(middle, options = {}) {
  const built = buildUnits(middle, { pageOffset: options.pageOffset ?? 0 })
  const pool = new Map()
  const missing = []
  const units = built.units.map((unit) => ({
    ...unit,
    markdown: materializeImages(unit.markdown, options.imageBuffers ?? new Map(), pool, missing),
  }))
  return {
    units,
    images: [...pool.values()],
    missing,
    stats: {
      pageCount: built.pageCount,
      wedgeReplaced: built.wedgeReplaced,
      blocks: built.blocks,
      images: built.images?.length ?? 0,
    },
  }
}

/**
 * `parseDocx()` 的产物 → 统一单元模型。
 *
 * 只做「图像物化 + 结构平移」，不重新解析 docx：解析器已经把 XML 拆成块了，
 * 再解析一遍只会让两条管线对同一段文字给出两种结果。
 *
 * @param {{ units: any[], imageBuffers?: Map<string, Buffer>, wedgeReplaced?: number,
 *           missingImages?: number }} parsed
 * @param {{ }} [options]
 * @returns {{ units: any[], images: any[], missing: string[], stats: any }}
 */
export function compileDocxToMd(parsed, options = {}) {
  const compiled = compileParsedUnits(parsed)
  return {
    ...compiled,
    stats: {
      wedgeReplaced: parsed?.wedgeReplaced ?? 0,
      images: compiled.images.length,
      missingImages: (parsed?.missingImages ?? 0) + compiled.missing.length,
      ...options,
    },
  }
}

/**
 * 已经是 Markdown 的存量切片：补齐 Frontmatter、把旧图片路径换成资产引用。
 *
 * 迁移脚本对 `.md` 分支走这里——它不重写正文，只校正「路径 + 元数据」这两件
 * 归一化承诺必须成立的事。
 *
 * @param {string} markdown - 磁盘上的原文件内容（可能已带 Frontmatter）
 * @param {{ resolveAsset?: (name: string) => ({sha256: string, ext: string} | null) }} [options]
 * @returns {{ body: string, data: Record<string, string>, missing: string[] }}
 */
export function normalizeExistingMd(markdown, options = {}) {
  const { data, body } = parseFrontmatter(markdown)
  const missing = []
  const next = body.replace(/\]\((?:\.\.\/)*images\/([^)\s]+)\)/g, (whole, rawName) => {
    const name = decodeURIComponent(rawName)
    const asset = options.resolveAsset?.(name) ?? null
    if (!asset) {
      missing.push(name)
      return whole
    }
    return `](${ASSET_TOKEN_PREFIX}${asset.sha256}.${asset.ext}\u0000)`
  })
  return { body: next.trim(), data, missing }
}

/**
 * 通用编译入口：任何「单元数组 + 图片字节表」的来源都走这里。
 *
 * MinerU、DOCX 两种解析器的产物形状本来就一样（`images/<name>` 引用 +
 * `imageBuffers`），没必要各写一份物化逻辑。
 *
 * @param {{ units: any[], imageBuffers?: Map<string, Buffer> }} parsed
 * @returns {{ units: any[], images: {sha256:string, ext:string, mime:string, buffer:Buffer}[],
 *            missing: string[] }}
 */
export function compileParsedUnits(parsed) {
  const pool = new Map()
  const missing = []
  const units = (parsed?.units ?? []).map((unit) => ({
    ...unit,
    markdown: materializeImages(unit.markdown, parsed?.imageBuffers ?? new Map(), pool, missing),
  }))
  return { units, images: [...pool.values()], missing }
}

/**
 * 读一张本地图片并算出内容哈希，供 `compileHtmlToMd` 的 `resolveImage` 使用。
 *
 * 读不到就返回 `null`——调用方会把原始 `src` 留在正文里，并由 `missing` 报告
 * 出来。静默丢图是不可接受的：讲义里的插图往往是公式的一半。
 *
 * @param {string} absPath
 * @returns {{ sha256: string, ext: string, mime: string, buffer: Buffer } | null}
 */
export function loadImageFile(absPath) {
  try {
    const buffer = readFileSync(absPath)
    const ext = (/\.([a-z0-9]+)$/i.exec(String(absPath))?.[1] ?? 'png').toLowerCase()
    return { sha256: sha256hex(buffer), ext, mime: ASSET_EXT_MIME[ext] ?? 'application/octet-stream', buffer }
  } catch {
    return null
  }
}

/** `writeMarkdownUnits` 的语义别名：计划书里把这个动作叫「归一化并落盘」。 */
export const normalizeAndWriteUnits = writeMarkdownUnits
