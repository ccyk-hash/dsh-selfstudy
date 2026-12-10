/**
 * 纯文本工具（M4.2 抽出）。
 *
 * 这两个函数原本是 `course.js` 的私有函数。M4.2 建索引要**逐字复用**同一套
 * HTML→纯文本规则：索引里存的正文与讲义里读到的正文必须是同一份，否则
 * 「搜到的片段」与「点进去看到的原文」对不上，学生第一眼就会怀疑检索坏了。
 *
 * 所以抽到这里，`course.js` 与 `search.js` 都从这一处 import，改规则只改一次。
 */

/**
 * HTML → 纯文本。
 *
 * 顺序有意义：先删注释与 `<script>/<style>/<head>` 整块，再把块级闭合标签换成
 * 换行（否则整页会挤成一行），最后才剥剩余标签并解码实体。
 *
 * @param {string} html
 * @returns {string}
 */
export function toPlainText(html) {
  const source = String(html ?? '')
  const stripped = source
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(script|style|head|noscript)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|tr|h[1-6]|section|article|table|blockquote|pre)>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
  return stripped
    .replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&')
    .replace(/[ \t\u00a0]+/g, ' ')
    .split('\n')
    .map((line) => line.trim())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

/** 把原文压到预算内：保留开头与结尾，中间用省略号，避免只喂目录。 */
export function clip(text, budget) {
  const source = String(text ?? '').trim()
  if (source.length <= budget) return source
  const head = Math.floor(budget * 0.7)
  const tail = budget - head
  return `${source.slice(0, head)}\n\n……（中间省略 ${source.length - head - tail} 字）……\n\n${source.slice(-tail)}`
}
