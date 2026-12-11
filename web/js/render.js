/* ── rich rendering: ```smiles → SVG, \ce{} → KaTeX, $..$ → KaTeX ── */
import { imageUrl } from './urls.js'

export const prefersDark = () => window.matchMedia?.('(prefers-color-scheme: dark)').matches ?? false

export function drawSmiles(smiles, host) {
  // `SmilesDrawer.SvgDrawer.draw(data, target, theme, weights, infoOnly, …)`
  // — the 4th argument is *weights*, not `infoOnly`. Passing a boolean
  // there throws `weights.every is not a function`, so the call has to
  // name the null explicitly. The target must be a real <svg> element:
  // handed a <div> the wrapper silently draws into a detached node.
  const drawer = new window.SmilesDrawer.SvgDrawer({
    width: 320, height: 220, bondThickness: 1.1, padding: 10,
    atomVisualization: 'default', terminalCarbons: false, explicitHydrogens: true,
  })
  const theme = prefersDark() ? 'dark' : 'light'
  window.SmilesDrawer.parse(
    smiles,
    (tree) => {
      try {
        const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
        svg.setAttribute('xmlns', 'http://www.w3.org/2000/svg')
        svg.setAttribute('width', '320')
        svg.setAttribute('height', '220')
        svg.setAttribute('viewBox', '0 0 320 220')
        drawer.draw(tree, svg, theme, null, false, [])
        host.replaceChildren(svg)
      } catch (error) {
        host.textContent = `SMILES 渲染失败：${error?.message ?? error}`
      }
    },
    (error) => { host.textContent = `SMILES 解析失败：${error?.message ?? error}` },
  )
}

/** Split a card body into text runs and ```smiles fenced blocks. */
/**
 * Split a lesson/card body into text / SMILES / image segments.
 *
 * 贴图走 Markdown 图片语法（`![](user_images/<subject>/<file>.png)`），
 * 与 `renderMarkdown` 保持同一套约定，这样同一段正文在讲义页和阅读页里
 * 显示一致。SMILES 代码块优先匹配，避免把围栏里的 `![]()` 当图片。
 */
export function splitSmiles(text) {
  const source = String(text ?? '')
  const parts = []
  const fence = /```smiles\s*\n([\s\S]*?)```/gi
  let last = 0
  const pushText = (chunk, base) => {
    const img = /!\[([^\]]*)\]\(([^)\s]+)\)/g
    let tail = 0
    for (const m of chunk.matchAll(img)) {
      if (m.index > tail) parts.push({ type: 'text', value: chunk.slice(tail, m.index) })
      parts.push({ type: 'image', alt: m[1], src: m[2], at: base + m.index })
      tail = m.index + m[0].length
    }
    if (tail < chunk.length) parts.push({ type: 'text', value: chunk.slice(tail) })
  }
  for (const m of source.matchAll(fence)) {
    if (m.index > last) pushText(source.slice(last, m.index), last)
    parts.push({ type: 'smiles', value: m[1].trim() })
    last = m.index + m[0].length
  }
  if (last < source.length) pushText(source.slice(last), last)
  return parts.length ? parts : [{ type: 'text', value: source }]
}

/**
 * Wrap bare `\ce{...}` in `$...$` so mhchem sees it as math.
 * Cards written before the AI convention existed carry it un-delimited.
 */
export function wrapCe(text) {
  return String(text ?? '').replace(/\\ce\{([^{}]*)\}/g, (_, body) => `$\\ce{${body}}$`)
}

export function renderRich(host, text, options = {}) {
  host.textContent = ''
  for (const part of splitSmiles(text)) {
    if (part.type === 'smiles') {
      const box = document.createElement('div')
      box.className = 'smiles'
      host.appendChild(box)
      drawSmiles(part.value, box)
      continue
    }
    if (part.type === 'image') {
      const fig = document.createElement('figure')
      fig.className = 'shot'
      const img = document.createElement('img')
      img.src = imageUrl(part.src, options)
      img.alt = part.alt || '贴图'
      img.loading = 'lazy'
      fig.appendChild(img)
      host.appendChild(fig)
      continue
    }
    const block = document.createElement('div')
    block.textContent = wrapCe(part.value)
    host.appendChild(block)
    if (window.renderMathInElement) {
      try {
        window.renderMathInElement(block, {
          delimiters: [
            { left: '$$', right: '$$', display: true },
            { left: '$', right: '$', display: false },
            { left: '\\(', right: '\\)', display: false },
          ],
          throwOnError: false,
          ignoredTags: ['script', 'noscript', 'style', 'textarea', 'pre', 'code'],
        })
      } catch (error) {
        console.warn('[selfstudy] katex render failed', error)
      }
    }
  }
}

