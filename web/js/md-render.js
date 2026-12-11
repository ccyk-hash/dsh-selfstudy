/**
 * web/js/md-render.js — 原文/讲义的四步安全渲染管线。
 *
 * 目的：`.md` 切片里的 `$V_m$`、`\ce{...}`、```smiles 围栏和下划线不能在
 * Markdown 解析时被吃掉，也不能让讲义里的 HTML 直接进 DOM。
 *
 *   1. `protectTokens()` —— 正则抽取并替换成 `%%MDT<序号>%%` 占位符：
 *      围栏代码 → 行内代码 → `$$…$$` → `\ce{…}` → `$…$` → `<!-- page:N -->`。
 *      顺序有意义：代码块先吃掉内部所有 `$`，`$$` 先于 `$`，`\ce` 先于行内数学。
 *   2. `marked.parse()` + `DOMPurify.sanitize()` —— 本地静态库，断网可用。
 *   3. `rewriteAssets()` —— `../assets/<sha>.<ext>` 改写成金库资产地址。
 *   4. `restoreTokens()` —— 把占位符换回真元素：KaTeX（已挂 mhchem）渲染公式、
 *      SmilesDrawer 画结构式、`<pre><code>` 还原代码。
 *
 * 降级：`window.marked` / `window.DOMPurify` 缺失（老页面、脚本被拦）时退回
 * 纯文本 + KaTeX 自动渲染，绝不把未净化的 HTML 塞进 DOM。
 */

import { drawSmiles } from './render.js'
import { imageUrl } from './urls.js'

const PLACEHOLDER = /%%MDT(\d+)%%/g

/** 一次扫描按优先级切分。代码围栏必须排最前，否则块内 `$`/`\ce` 会被当公式。 */
const TOKEN_RE = /```[\s\S]*?```|`[^`\n]*`|\$\$[\s\S]*?\$\$|\\ce\{[^{}]*\}|\$[^$\n]+\$|<!--\s*page:\s*\d+\s*-->/g

/** 第 1 步：抽取受保护片段。 */
export function protectTokens(text) {
  const tokens = []
  const guarded = String(text ?? '').replace(TOKEN_RE, (match) => {
    tokens.push(match)
    return `%%MDT${tokens.length - 1}%%`
  })
  return { guarded, tokens }
}

/** 单块数学/化学 → KaTeX 元素；KaTeX 不可用时保留原文纯文本。 */
function mathNode(tex, displayMode) {
  const host = document.createElement(displayMode ? 'div' : 'span')
  host.className = displayMode ? 'math math-display' : 'math math-inline'
  if (window.katex?.render) {
    try {
      window.katex.render(tex, host, {
        displayMode,
        throwOnError: false,
        strict: 'ignore',
        trust: true,
        output: 'html',
      })
      return host
    } catch (error) {
      console.warn('[selfstudy] katex render failed', error)
    }
  }
  host.textContent = displayMode ? `$$${tex}$$` : `$${tex}$`
  return host
}

/** 第 4 步：占位符 → 真元素。 */
function tokenNode(token, options) {
  if (token.startsWith('```')) {
    const fence = /^```([^\n]*)\n?([\s\S]*?)```$/.exec(token)
    const lang = (fence?.[1] ?? '').trim().toLowerCase()
    const body = fence?.[2] ?? ''
    if (lang === 'smiles') {
      const box = document.createElement('div')
      box.className = 'smiles'
      if (window.SmilesDrawer) drawSmiles(body.trim(), box, options)
      else box.textContent = body.trim()
      return box
    }
    const pre = document.createElement('pre')
    const code = document.createElement('code')
    if (lang) code.className = `language-${lang}`
    code.textContent = body.replace(/\n$/, '')
    pre.appendChild(code)
    return pre
  }

  if (token.startsWith('`')) {
    const code = document.createElement('code')
    code.textContent = token.slice(1, -1)
    return code
  }

  if (token.startsWith('$$')) return mathNode(token.slice(2, -2).trim(), true)
  if (token.startsWith('\\ce{')) return mathNode(token, false)
  if (token.startsWith('$')) return mathNode(token.slice(1, -1), false)

  const page = /^<!--\s*page:\s*(\d+)\s*-->$/.exec(token)
  if (page) {
    const tag = document.createElement('span')
    tag.className = 'anchor'
    tag.textContent = `第 ${page[1]} 页`
    return tag
  }

  const span = document.createElement('span')
  span.textContent = token
  return span
}

/** 第 3 步：图片/链接地址改写（在插入 DOM 之前对模板片段操作）。 */
function rewriteAssets(root, options) {
  for (const img of root.querySelectorAll('img[src]')) {
    img.setAttribute('src', imageUrl(img.getAttribute('src'), options))
    img.setAttribute('loading', 'lazy')
  }
  for (const a of root.querySelectorAll('a[href]')) {
    const href = a.getAttribute('href') ?? ''
    if (/^(?:\.\.\/)+assets\//.test(href)) {
      a.setAttribute('href', imageUrl(href, options))
    }
    if (/^https?:/i.test(href)) {
      a.setAttribute('target', '_blank')
      a.setAttribute('rel', 'noreferrer')
    }
  }
}

/**
 * 把 Markdown 渲染进 `host`。
 *
 * @param {HTMLElement} host
 * @param {string} text
 * @param {{ baseUrl?: string, subjectId?: string }} [options]
 */
export function renderMarkdown(host, text, options = {}) {
  const opts = {
    baseUrl: options.baseUrl ?? (typeof location !== 'undefined' ? location.pathname : ''),
    subjectId: options.subjectId ?? '',
  }
  host.replaceChildren()

  // 切片头部带 YAML Frontmatter（title/subject/unit/…），直接喂给 marked 会被
  // `---` 当成 setext 标题，讲义第一屏就变成一行元数据。先剥掉再解析。
  const source = String(text ?? '')
    .replace(/\r\n?/g, '\n')
    .replace(/^\ufeff?---\n[\s\S]*?\n---\n?/, '')
  if (source.trim() === '') return

  if (!window.marked?.parse || !window.DOMPurify?.sanitize) {
    // 降级：老环境没有本地库时，至少把公式和结构式渲染出来，源码不外泄。
    const parts = protectTokens(source)
    host.textContent = parts.guarded
    restoreInto(host, parts.tokens, opts)
    return
  }

  const { guarded, tokens } = protectTokens(source)
  const html = window.marked.parse(guarded, { gfm: true, breaks: true, mangle: false, headerIds: false })
  const clean = window.DOMPurify.sanitize(html, {
    ADD_ATTR: ['target', 'rel'],
    FORBID_TAGS: ['style', 'script', 'iframe', 'object', 'embed'],
    FORBID_ATTR: ['onerror', 'onload', 'onclick', 'style'],
  })

  const template = document.createElement('template')
  template.innerHTML = clean
  rewriteAssets(template.content, opts)
  host.appendChild(template.content)
  restoreInto(host, tokens, opts)
}

/** 扫描 `root` 下的文本节点，把 `%%MDTn%%` 换成真元素。 */
function restoreInto(root, tokens, options) {
  if (!tokens.length) return
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
  const targets = []
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (node.nodeValue && node.nodeValue.includes('%%MDT')) targets.push(node)
  }

  for (const node of targets) {
    const value = node.nodeValue
    const frag = document.createDocumentFragment()
    let last = 0
    for (const match of value.matchAll(PLACEHOLDER)) {
      const index = Number(match[1])
      const token = tokens[index]
      if (token === undefined) continue
      if (match.index > last) frag.appendChild(document.createTextNode(value.slice(last, match.index)))
      const el = tokenNode(token, options)
      // 独立成段的 `$$…$$`：连同外层 <p> 一起替换，避免 <div> 嵌在 <p> 里
      const parent = node.parentElement
      if (el.tagName === 'DIV' && parent && parent.tagName === 'P' && parent.textContent.trim() === match[0]) {
        parent.replaceWith(el)
        last = -1
        break
      }
      frag.appendChild(el)
      last = match.index + match[0].length
    }
    if (last === -1) continue
    if (last < value.length) frag.appendChild(document.createTextNode(value.slice(last)))
    node.replaceWith(frag)
  }
}
