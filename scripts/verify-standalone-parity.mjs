#!/usr/bin/env node
/**
 * 静态核对独立服务是否保留了原插件 serveApi 的全部路由。
 *
 * 先按 JavaScript 词法去除注释，再提取 route === '...' / "..." 的字面量。
 * 两侧都非空且集合完全一致时退出 0；空集合或任一方向有差异时退出 1。
 */
import { readFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const REGEX_PREFIX_KEYWORDS = new Set([
  'return', 'throw', 'case', 'delete', 'void', 'typeof', 'instanceof',
  'new', 'in', 'of', 'yield', 'await', 'else', 'do',
])

function canStartRegex(previous) {
  if (previous === '') return true
  if (/^[A-Za-z_$]/.test(previous)) return REGEX_PREFIX_KEYWORDS.has(previous)
  if (/^[0-9]/.test(previous) || previous === 'value') return false
  return ![')', ']', '}'].includes(previous)
}

/**
 * 返回与源码等长的去注释文本（保留字符串、模板、正则字面量与换行）。
 * 注释内容替换成空格，避免把注释中的示例 route 当成真实分支。
 */
export function stripJsComments(source) {
  let output = ''
  let i = 0
  let previous = ''
  const length = source.length
  const blank = (char) => (char === '\n' || char === '\r' ? char : ' ')

  while (i < length) {
    const char = source[i]
    const next = source[i + 1]

    if (char === '/' && next === '/') {
      output += '  '
      i += 2
      while (i < length && source[i] !== '\n' && source[i] !== '\r') {
        output += ' '
        i += 1
      }
      continue
    }

    if (char === '/' && next === '*') {
      output += '  '
      i += 2
      while (i < length) {
        if (source[i] === '*' && source[i + 1] === '/') {
          output += '  '
          i += 2
          break
        }
        output += blank(source[i])
        i += 1
      }
      continue
    }

    if (char === '/' && canStartRegex(previous)) {
      let inClass = false
      output += char
      i += 1
      while (i < length) {
        const current = source[i]
        output += current
        i += 1
        if (current === '\\') {
          if (i < length) {
            output += source[i]
            i += 1
          }
          continue
        }
        if (current === '[') inClass = true
        else if (current === ']') inClass = false
        else if (current === '/' && !inClass) {
          while (i < length && /[A-Za-z]/.test(source[i])) {
            output += source[i]
            i += 1
          }
          break
        } else if (current === '\n' || current === '\r') {
          break
        }
      }
      previous = 'value'
      continue
    }

    if (char === "'" || char === '"' || char === '`') {
      const quote = char
      output += char
      i += 1
      while (i < length) {
        const current = source[i]
        output += current
        i += 1
        if (current === '\\') {
          if (i < length) {
            output += source[i]
            i += 1
          }
          continue
        }
        if (current === quote) break
      }
      previous = 'value'
      continue
    }

    if (/[A-Za-z_$]/.test(char)) {
      let end = i + 1
      while (end < length && /[A-Za-z0-9_$]/.test(source[end])) end += 1
      const word = source.slice(i, end)
      output += word
      previous = word
      i = end
      continue
    }

    if (/[0-9]/.test(char)) {
      let end = i + 1
      while (end < length && /[A-Za-z0-9_.]/.test(source[end])) end += 1
      output += source.slice(i, end)
      previous = 'value'
      i = end
      continue
    }

    if (/\s/.test(char)) {
      output += char
      i += 1
      continue
    }

    if ((char === '+' && next === '+') || (char === '-' && next === '-')) {
      output += char + next
      previous = 'value'
      i += 2
      continue
    }

    output += char
    previous = char
    i += 1
  }

  return output
}

function skipQuoted(code, start) {
  const quote = code[start]
  let i = start + 1
  while (i < code.length) {
    if (code[i] === '\\') {
      i += 2
      continue
    }
    if (code[i] === quote) return i + 1
    i += 1
  }
  return i
}

function skipRegex(code, start) {
  let i = start + 1
  let inClass = false
  while (i < code.length) {
    const char = code[i]
    if (char === '\\') {
      i += 2
      continue
    }
    if (char === '[') inClass = true
    else if (char === ']') inClass = false
    else if (char === '/' && !inClass) {
      i += 1
      while (i < code.length && /[A-Za-z]/.test(code[i])) i += 1
      return i
    }
    i += 1
  }
  return i
}

/**
 * 在去注释代码的“代码上下文”提取 route === '...' / "..."。
 * 字符串、模板和正则字面量内部不作为条件匹配，避免文本内容造成假阳性。
 */
export function extractRoutes(source) {
  const code = stripJsComments(source)
  const routes = new Set()
  let previous = ''
  let i = 0

  while (i < code.length) {
    const char = code[i]
    if (/\s/.test(char)) {
      i += 1
      continue
    }
    if (char === "'" || char === '"' || char === '`') {
      i = skipQuoted(code, i)
      previous = 'value'
      continue
    }
    if (char === '/' && canStartRegex(previous)) {
      i = skipRegex(code, i)
      previous = 'value'
      continue
    }
    if (/[A-Za-z_$]/.test(char)) {
      let end = i + 1
      while (end < code.length && /[A-Za-z0-9_$]/.test(code[end])) end += 1
      const word = code.slice(i, end)
      if (word === 'route') {
        let operand = end
        while (operand < code.length && /\s/.test(code[operand])) operand += 1
        if (code.startsWith('===', operand) && code[operand + 3] !== '=') {
          let literalStart = operand + 3
          while (literalStart < code.length && /\s/.test(code[literalStart])) literalStart += 1
          const quote = code[literalStart]
          if (quote === "'" || quote === '"') {
            let literalEnd = literalStart + 1
            let value = ''
            let terminated = false
            while (literalEnd < code.length && code[literalEnd] !== '\n' && code[literalEnd] !== '\r') {
              if (code[literalEnd] === '\\') {
                value += code.slice(literalEnd, literalEnd + 2)
                literalEnd += 2
                continue
              }
              if (code[literalEnd] === quote) {
                terminated = true
                break
              }
              value += code[literalEnd]
              literalEnd += 1
            }
            if (terminated) {
              routes.add(value)
              i = literalEnd + 1
              previous = 'value'
              continue
            }
          }
        }
      }
      previous = word
      i = end
      continue
    }
    if (/[0-9]/.test(char)) {
      let end = i + 1
      while (end < code.length && /[A-Za-z0-9_.]/.test(code[end])) end += 1
      previous = 'value'
      i = end
      continue
    }
    if ((char === '+' && code[i + 1] === '+') || (char === '-' && code[i + 1] === '-')) {
      previous = 'value'
      i += 2
      continue
    }
    previous = char
    i += 1
  }

  return [...routes]
}

function reportList(label, routes) {
  console.log(`${label}（${routes.length}）：`)
  if (routes.length === 0) {
    console.log('  （无）')
    return
  }
  for (const route of routes) console.log(`  - ${route}`)
}

export function compareRouteSets(originalRoutes, standaloneRoutes) {
  const original = new Set(originalRoutes)
  const standalone = new Set(standaloneRoutes)
  const missingInStandalone = [...original].filter((route) => !standalone.has(route)).sort()
  const extraInStandalone = [...standalone].filter((route) => !original.has(route)).sort()
  const empty = original.size === 0 || standalone.size === 0
  const ok = !empty && missingInStandalone.length === 0 && extraInStandalone.length === 0
  return { ok, empty, originalSize: original.size, standaloneSize: standalone.size, missingInStandalone, extraInStandalone }
}

async function main() {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
  const originalPath = join(root, 'lib', 'index.js')
  const standalonePath = join(root, 'lib', 'standalone-handler.js')
  const [originalSource, standaloneSource] = await Promise.all([
    readFile(originalPath, 'utf8'),
    readFile(standalonePath, 'utf8'),
  ])
  const result = compareRouteSets(extractRoutes(originalSource), extractRoutes(standaloneSource))

  if (result.empty) {
    console.error(`[parity] FAIL: 路由集合为空，拒绝假通过（index=${result.originalSize}, standalone=${result.standaloneSize}）`)
    process.exitCode = 1
    return
  }

  if (!result.ok) {
    console.error(`[parity] FAIL: 路由集合不一致（index=${result.originalSize}, standalone=${result.standaloneSize}）`)
    if (result.missingInStandalone.length > 0) reportList('standalone 缺少（missingInStandalone）', result.missingInStandalone)
    if (result.extraInStandalone.length > 0) reportList('standalone 多出（extraInStandalone）', result.extraInStandalone)
    process.exitCode = 1
    return
  }

  console.log(`[parity] OK: ${result.originalSize} routes matched (index=${result.originalSize}, standalone=${result.standaloneSize})`)
}

if (resolve(process.argv[1] ?? '') === fileURLToPath(import.meta.url)) {
  await main()
}
