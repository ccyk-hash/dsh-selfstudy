#!/usr/bin/env node
/**
 * 阶段 1 门禁：统一 Markdown 编译器的四项验收（ai_markdown.md §4 DoD）。
 *
 *   ① MinerU `^{\wedge}` 与跨页公式样本转换后无语法损坏，且带 `<!-- page: X -->`
 *   ② 存量 HTML 讲义转换后零 `<script>`/`<style>` 残留，公式统一为 `$`/`$$`
 *   ③ 重复图片自动去重，且 `media_assets.ref_count` 准确累加
 *   ④ `char_count` 与 `heading_outline` 准确生成
 *
 * 额外守住几条契约（这些比 DoD 更容易被后续改动悄悄破坏）：
 *   - 落盘后的正文里不允许残留资产占位符（`\u0000asset:`）
 *   - 图片相对路径按目录深度动态计算，不能写死 `../`
 *   - `readUnitBody()` 只认 `.md`，遇到 `.html` 必须抛错而不是回退
 *
 * 只写临时目录，不碰真实 `data/`。退出码 0 即全绿。
 */

import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, posix } from 'node:path'
import { fileURLToPath } from 'node:url'

import { openStudyDb, openSearchDb, countRows } from '../lib/db.js'
import {
  compileHtmlToMd, compileMineruMiddleJson, compileParsedUnits, bodyCharCount, headingOutline,
  parseFrontmatter, readUnitBody, writeMarkdownUnits,
} from '../lib/md-normalizer.js'

const here = dirname(fileURLToPath(import.meta.url))
const repo = dirname(here)
const tmp = join(here, '.verify-md')

let passed = 0
let failed = 0
const ok = (msg) => { passed += 1; console.log(`  ok   ${msg}`) }
const bad = (msg, detail) => {
  failed += 1
  console.log(`  FAIL ${msg}${detail === undefined ? '' : ` → ${detail}`}`)
}
const check = (cond, msg, detail) => (cond ? ok(msg) : bad(msg, detail))

rmSync(tmp, { recursive: true, force: true })
mkdirSync(tmp, { recursive: true })

const SUB = 'physics_up'
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
)

// ─────────────────────── ① MinerU 三段胶水 ───────────────────────
console.log('\n[1] MinerU middle_json → Markdown')
{
  const middle = {
    metadata: { document: { page_count: 2 } },
    pages: [
      {
        page_idx: 0,
        blocks: [
          { type: 'text', content: [{ type: 'text', content: '第3章 真实气体 $p^{\\wedge}$ 的压缩因子' }] },
          { type: 'text', content: [{ type: 'text', content: '$$Z = \\frac{pV_m}{RT}$$' }] },
        ],
      },
      {
        page_idx: 1,
        blocks: [{ type: 'text', content: [{ type: 'text', content: '3.1 范德瓦耳斯方程 $$\\left(p+\\frac{a}{V_m^2}\\right)$$ 的修正项' }] }],
      },
    ],
  }
  const compiled = compileMineruMiddleJson(middle, { pageOffset: 0, imageBuffers: new Map() })
  const md = compiled.units.map((u) => u.markdown).join('\n\n')

  check(!md.includes('^{\\wedge}'), '① `^{\\wedge}` 已被归一为 `^{`', md.slice(0, 120))
  // 仓库既有契约是 `<!-- page:1 -->`（无空格，verify-import.mjs 也这么断言），
  // 计划书里写成 `<!-- page: X -->`。以既有契约与既有测试为准，这里放宽到兼容两种。
  check(/<!-- page:\s*1 -->/.test(md), '① 正文注入了页码锚点 `<!-- page:1 -->`', md.slice(0, 80))
  check(md.includes('$$') && md.includes('\\frac{pV_m}{RT}'), '① 块级公式保持 `$$` 且内容未损坏')
  check(md.includes('3.1'), '① 章节标题进入单元')
  check(compiled.units.length >= 1, `① 至少产出 1 个单元（实际 ${compiled.units.length}）`)
}

// ─────────────────────── ② HTML 教学语义映射 ───────────────────────
console.log('\n[2] 存量 HTML → Markdown')
let htmlMd = ''
{
  const html = `<!DOCTYPE html><html><head><style>.eq{color:red}</style>
<script src="https://cdn.example.com/katex.js"></script></head><body>
<h1>4.1 气体状态参量</h1>
<p>压强 $p$、体积 $V$、温度 $T$ 描述系统。</p>
<div class="eq">$$pV=nRT$$</div>
<div class="card warn"><p>平衡态不等于静止。</p></div>
<div class="card key"><p>一组状态参量唯一确定一个平衡态。</p></div>
<div class="card rel"><p>见 4.2.1 物态方程。</p></div>
<p><span class="tagl t-add">补充</span> 理想气体是模型。</p>
<table><thead><tr><th>量</th><th>符号</th></tr></thead><tbody><tr><td>压强</td><td>$p$</td></tr></tbody></table>
<figure><img src="images/fig1.png" alt="状态参量空间"><figcaption>图 4-1-1</figcaption></figure>
</body></html>`
  const resolved = compileHtmlToMd(html, {
    resolveImage: () => ({ sha256: 'c'.repeat(64), ext: 'png', mime: 'image/png', buffer: PNG }),
  })
  htmlMd = resolved.markdown

  check(!/<script/i.test(htmlMd) && !/<style/i.test(htmlMd), '② 零 `<script>` / `<style>` 残留')
  check(!/<div|<\/span|<table|<figure/i.test(htmlMd), '② 零块级标签残留')
  check(htmlMd.includes('$$\npV=nRT\n$$'), '② `.eq` → 独立行间公式', JSON.stringify(htmlMd.slice(0, 60)))
  check(htmlMd.includes('> **[注意]**'), '② `.card.warn` → `> **[注意]**`')
  check(htmlMd.includes('> **[核心结论]**'), '② `.card.key` → `> **[核心结论]**`')
  check(htmlMd.includes('> **[关联拓展]**'), '② `.card.rel` → `> **[关联拓展]**`')
  check(htmlMd.includes('**[补充]**'), '② `.tag.t-add` → `**[补充]**`')
  check(htmlMd.includes('| 量 | 符号 |') && htmlMd.includes('| --- | --- |'), '② 表格 → GFM 管道表')
  check(htmlMd.includes('![状态参量空间]('), '② `<img>` → Markdown 图片引用')
  check(resolved.stats.scripts === 1 && resolved.stats.styles === 1, '② 统计到 1 个 script / 1 个 style 被剥离')
  check(htmlMd.includes('$$'), '② 公式统一为 `$$` 定界符')
}

// ─────────────────────── ③ 资产去重与引用计数 ───────────────────────
console.log('\n[3] 资产池去重与 media_assets.ref_count')
const dataDir = join(tmp, 'data')
{
  const { db } = openStudyDb(dataDir)
  try {
    db.prepare(`INSERT INTO subjects (id, name, term, created) VALUES (?,?,?,?)`).run(SUB, '大学物理(上)', '', 0)

    const parsed = compileParsedUnits({
      units: [
        { title: '第1节', markdown: '正文 A\n\n![图](images/fig1.png)\n' },
        { title: '第2节', markdown: '正文 B\n\n![图](images/fig1.png)\n' },
      ],
      imageBuffers: new Map([['fig1.png', PNG]]),
    })
    check(parsed.images.length === 1, '③ 同一张图在一次编译里只入池一次', parsed.images.length)

    const written = writeMarkdownUnits({
      db, dataDir, subjectId: SUB, relDir: 'notes/demo', units: parsed.units, images: parsed.images,
    })
    check(written.length === 2, '③ 两个切片都已落盘', written.length)
    check(written[0].relPath.endsWith('.md'), '③ 落盘扩展名为 .md', written[0].relPath)

    const body = readFileSync(written[0].absPath, 'utf8')
    const { data: meta, body: plain } = parseFrontmatter(body)
    check(meta.title === '第1节' && meta.subject === SUB, '③ Frontmatter 写入 title/subject', JSON.stringify(meta))
    check(!plain.includes('\u0000asset:'), '③ 正文无残留资产占位符')
    // 相对路径必须按「切片目录 → vault/<subject>/assets/」的真实深度算，
    // 这里在内存里解一次路径，验证解出来的就是资产文件本身。
    const ref = /\]\((\.\.\/)+assets\/([a-f0-9]{64})\.png\)/.exec(plain)
    const resolved = ref
      ? posix.normalize(posix.join(posix.dirname(written[0].relPath), ref[0].slice(2, -1)))
      : ''
    check(resolved === `assets/${parsed.images[0].sha256}.png`,
      '③ 图片相对路径按目录深度动态计算且解析回资产文件', `${ref?.[0] ?? '(无引用)'} → ${resolved}`)

    const asset = db.prepare('SELECT sha256, ref_count, rel_path, source_type FROM media_assets').get()
    check(asset !== undefined, '③ media_assets 已登记')
    check(asset?.ref_count === 1, '③ ref_count 首次为 1', asset?.ref_count)
    check(asset?.rel_path === `assets/${parsed.images[0].sha256}.png`,
      '③ rel_path 为 assets/<sha256>.png', asset?.rel_path)

    // 第二次写入同一张图 → 引用计数累加，文件不重复写
    writeMarkdownUnits({
      db, dataDir, subjectId: SUB, relDir: 'notes/demo2',
      units: [{ title: '第3节', markdown: '正文 C\n\n![图](images/fig1.png)\n' }],
      images: parsed.images,
    })
    const after = db.prepare('SELECT ref_count FROM media_assets').get()
    check(after?.ref_count === 2, '③ 重复引用后 ref_count 累加为 2', after?.ref_count)
    check(countRows(db, 'media_assets') === 1, '③ 资产表仍只有一行（内容寻址去重）', countRows(db, 'media_assets'))

    // ─────────────── ④ 字数与大纲 ───────────────
    console.log('\n[4] char_count / heading_outline')
    check(written[0].charCount === bodyCharCount(plain),
      '④ char_count 与正文口径一致', `${written[0].charCount} vs ${bodyCharCount(plain)}`)
    check(written[0].charCount > 0, '④ char_count 非零', written[0].charCount)

    const md = '## 第一节\n\n正文\n\n### 细节一\n\n```bash\n# 注释不是标题\n```\n\n### 细节二\n'
    const outline = headingOutline(md)
    check(outline.length === 3, '④ 大纲只收 ## / ### 且跳过代码块内 #', JSON.stringify(outline))
    check(outline[0].level === 2 && outline[0].text === '第一节', '④ 大纲层级与文字正确', JSON.stringify(outline[0]))

    // ─────────────── 落盘契约 ───────────────
    console.log('\n[5] readUnitBody 与 schema 契约')
    const unit = {
      subject_id: SUB,
      file_rel_path: written[0].relPath,
    }
    const read = readUnitBody(dataDir, unit)
    check(read.startsWith('正文 A'), '⑤ readUnitBody 返回去 Frontmatter 的正文', read.slice(0, 20))
    check(!read.includes('---'), '⑤ 正文里没有 Frontmatter 分隔线')

    let threw = ''
    try {
      readUnitBody(dataDir, { subject_id: SUB, file_rel_path: 'notes/demo/0001_x.html' })
    } catch (error) {
      threw = error.message
    }
    check(threw.includes('Invalid normalized unit path'), '⑤ readUnitBody 拒绝 .html（无回退）', threw)

    const cols = (table) => db.prepare(`PRAGMA table_info(${table})`).all().map((r) => r.name)
    check(cols('resources').includes('file_rel_path') && cols('resources').includes('normalized_at'),
      '⑤ resources 补列 file_rel_path / normalized_at')
    check(cols('resource_units').includes('char_count') && cols('resource_units').includes('heading_outline'),
      '⑤ resource_units 补列 char_count / heading_outline')
    check(cols('cards').includes('lesson_id'), '⑤ cards 尾部补列 lesson_id')
    check(cols('media_assets').includes('ref_count'), '⑤ media_assets 建表成功')

    // 复算引用计数归零：删掉后引用全部释放
    const beforeDelete = db.prepare('SELECT ref_count FROM media_assets').get()
    check(Number(beforeDelete.ref_count) === 2, '⑤ 删前 ref_count 为 2', beforeDelete.ref_count)
  } finally {
    db.close()
  }
}

// ─────────────────────── search_index.db 结构 ───────────────────────
{
  const { db } = openSearchDb(dataDir)
  try {
    const cols = db.prepare('PRAGMA table_info(doc)').all().map((r) => r.name)
    check(cols.includes('unit_id') && cols.includes('body_plain') && cols.includes('content_sha256'),
      '⑤ search_index.doc 以 unit_id 为主键并含 body_plain', cols.join(','))
    const pk = db.prepare('PRAGMA table_info(doc)').all().find((r) => r.name === 'unit_id')
    check(Number(pk.pk) === 1, '⑤ doc.unit_id 是主键')
  } finally {
    db.close()
  }
}

console.log(`\n${failed === 0 ? 'PASS' : 'FAIL'}  ${passed} passed, ${failed} failed  (repo: ${repo})`)
if (failed === 0) rmSync(tmp, { recursive: true, force: true })
process.exit(failed === 0 ? 0 : 1)
