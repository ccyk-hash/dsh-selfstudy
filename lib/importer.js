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
import { basename, dirname, extname, join, posix, relative, sep } from 'node:path'
import { tmpdir } from 'node:os'

import { transact } from './db.js'
// 循环引用是有意的：`docx.js` 复用本文件的 `readZip`/`slugify`/`chapterKeyOf`/
// `normaliseWedge`，那些都是**函数声明**（提升），而这里的 `parseDocx` 只在
// `commitImport` 运行时才被调用，所以两个模块的求值顺序不影响任何东西。
import { looksLikeDocx, parseDocx } from './docx.js'
// MinerU 三段胶水与章节键统一住在 `md-normalizer.js`（中间模型 → Markdown 的唯一
// 出口）。这里只做转出，既有调用方与 `verify-import.mjs` 的导入路径保持不变。
import {
  buildUnits, chapterKeyOf, compileHtmlToMd, compileParsedUnits, fillAssetRefs,
  htmlTableToMarkdown, loadImageFile, normaliseWedge, stripFrontmatter, writeMarkdownUnits,
} from './md-normalizer.js'

export { buildUnits, chapterKeyOf, htmlTableToMarkdown, normaliseWedge }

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
 * @param {object} [opts]
 * @param {number} [opts.pageOffset] - 资料在书里的起始偏移，决定 `<!-- page:N -->` 锚点
 * @returns {Promise<{ units: any[], pageCount:number, wedgeReplaced:number, images:string[], blocks:number }>}
 */
export async function extractPdfText(pdfPath, opts = {}) {
  const pageOffset = Number(opts.pageOffset ?? 0) || 0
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
      const label = i + pageOffset
      units.push({
        title,
        level: 2,
        chapterKey: chapterKeyOf(title).key,
        pageStart: label,
        pageEnd: label,
        markdown: `<!-- page:${label} -->\n\n${text}`,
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
  // Windows 下 Python CLI 默认用 GBK 打开 stdout/stderr，中文路径会直接抛
  // UnicodeEncodeError 退出码 1。强制 UTF-8 是唯一在子进程侧生效的修法。
  const env = { ...process.env, PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' }
  if (opts.mineruHome) env.MINERU_HOME = opts.mineruHome

  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(opts.mineruPath, args, {
      env,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    // 两个缓冲都留尾部定长窗口：MinerU 一个切片能吐几 MB 进度条，
    // 无上界拼接会把进程内存拖死，而报错只需要最后几百字节。
    let stderr = ''
    let stdoutTail = ''
    const timer = setTimeout(() => {
      child.kill()
      rejectPromise(new Error(`MinerU 解析超时（${Math.round((opts.timeoutMs ?? 1_800_000) / 1000)}s）`))
    }, opts.timeoutMs ?? 1_800_000)

    child.stdout?.on('data', (b) => {
      stdoutTail = (stdoutTail + b.toString('utf8')).slice(-4096)
    })
    child.stderr?.on('data', (b) => {
      stderr = (stderr + b.toString('utf8')).slice(-8192)
    })
    child.on('error', (error) => {
      clearTimeout(timer)
      rejectPromise(new Error(`MinerU 启动失败：${error.message}`))
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      if (code !== 0) {
        // 有些崩溃只往 stdout 打 traceback，stderr 全空；两边都要看。
        const tail = (stderr.trim() || stdoutTail.trim()).slice(-600)
        rejectPromise(new Error(`MinerU 退出码 ${code}${tail ? `：${tail}` : ''}`))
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
      // 不同 mineru-kit 版本会把产物放在 ZIP 根或 `<name>/` 子目录下，
      // 只认根路径会在升级后整条管线报「没有 middle_json.json」。
      const middleEntry = zip.has('middle_json.json')
        ? 'middle_json.json'
        : zip.names().find((n) => n.endsWith('/middle_json.json'))
      const middleText = middleEntry ? zip.text(middleEntry) : null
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
 * 落盘本身已经全部搬到 `md-normalizer.js`（那里同时维护 `assets/` 资产池与
 * `media_assets` 登记），这里只保留两件导入器特有的事：
 *   1. 把 `dataDir`/`subjectId`/`relDir` 翻译成归一化写入的入参；
 *   2. 额外写一份资源根的 `index.md`（目录页，图片引用全部降级成替代文字，
 *      避免目录页再承担一份图片路径的维护）。
 *
 * @param {object} opts
 * @param {any} opts.db - study.db 句柄（登记 `media_assets` 用）
 * @param {string} opts.dataDir - `<dataDir>`（不含 `vault`）
 * @param {string} opts.subjectId
 * @param {string} opts.relDir - 相对 `<vault>/<subject_id>/` 的目录
 * @param {any[]} opts.units - 已带资产占位符的单元
 * @param {{sha256:string, ext:string, mime?:string, buffer:Buffer}[]} [opts.images]
 * @param {'mineru_crop'|'html_img'|'user_paste'} [opts.assetSourceType]
 * @param {string} opts.indexMarkdown
 * @returns {Promise<{ units: any[], imageFiles: string[] }>}
 */
export async function writeResourceToVault(opts) {
  const images = opts.images ?? []
  const units = writeMarkdownUnits({
    db: opts.db,
    dataDir: opts.dataDir,
    subjectId: opts.subjectId,
    relDir: opts.relDir,
    units: opts.units,
    images,
    assetSourceType: opts.assetSourceType ?? 'mineru_crop',
  })
  const absDir = join(opts.dataDir, 'vault', opts.subjectId, ...String(opts.relDir).split('/').filter(Boolean))
  await mkdir(absDir, { recursive: true })
  await writeFile(join(absDir, 'index.md'), opts.indexMarkdown, 'utf8')
  return { units, imageFiles: images.map((i) => `${i.sha256}.${i.ext}`) }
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
 * 导入三段式第一段：纯校验与查重，只在入队时跑一小会儿。
 *
 * 之所以单独拆出来，是因为 `commitImport` 的后半段要跑几分钟 MinerU：
 * 调用方（`lib/import-jobs.js`）必须能「开短连接做校验 → 关连接 → 解析 →
 * 再开短连接落盘」，否则解析期间会一直占着 `study.db` 句柄。
 *
 * @param {any} db
 * @param {object} opts - 与 `commitImport` 同形
 * @returns {object} 解析阶段所需的全部上下文（不含 `db`）
 */
export function prepareImport(db, opts) {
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

  return { opts, mineruPath, onConflict, bytes, fileHash, title, ext, pageOffset }
}

/**
 * 导入三段式第二段：解析（PDF/MinerU/md/html/docx），**不碰数据库**。
 *
 * @param {ReturnType<typeof prepareImport>} prep
 * @returns {Promise<{ parsed:any, sourceFormat:string, warnings:string[] }>}
 */
export async function parseImportSource(prep) {
  const { opts, mineruPath, bytes, title, ext, pageOffset } = prep
  // ── 解析 ────────────────────────────────────────────────────────────────
  let parsed
  let sourceFormat
  // 降级不是失败，但用户必须知道资料是「凑合读」的，所以逐条记下来回给前端。
  const warnings = []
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
        // 扫描版没有文字层，回落等于写入 0 单元空记录：这时必须硬失败，
        // 否则用户看到一条「导入成功但打不开」的资料，比报错更糟。
        if (probe.scanned === true) {
          const err = new Error(`MinerU 解析失败（扫描版 PDF 无法回落纯文本提取）：${error?.message ?? error}`)
          err.code = 'MINERU_FAILED'
          throw err
        }
        const msg = `MinerU 失败，已回落 pdf_text：${error?.message ?? error}`
        opts.onProgress?.(msg)
        warnings.push(msg)
      }
    } else {
      opts.onProgress?.('未配置本机 MinerU，走 pdf_text 兜底')
    }
    if (!usedMineru) {
      parsed = await extractPdfText(opts.sourcePath, { pageOffset })
      sourceFormat = 'pdf_text'
      if (parsed.units.length === 0) {
        throw new Error('未提取到有效文本单元（若为扫描版 PDF，请检查 config.json 中的 mineruPath 配置）')
      }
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
    // HTML 讲义不再原样搬进 .md：`.eq`/`.card.warn`/`.tag.t-add` 这些教学语义、
    // 外网 `<script>`、CDN `<link>` 都必须在这一步被消化掉，图片进资产池。
    const dir = dirname(opts.sourcePath)
    const compiled = compileHtmlToMd(readFileSync(opts.sourcePath, 'utf8'), {
      resolveImage: (src) => {
        const clean = String(src).split(/[?#]/)[0]
        if (/^(https?:)?\/\//i.test(clean) || clean.startsWith('data:')) return null
        return loadImageFile(join(dir, decodeURIComponent(clean).replace(/^[./]+/, '')))
      },
    })
    sourceFormat = 'html'
    parsed = {
      units: [{ title, level: 1, chapterKey: [1, 0, 0], pageStart: null, pageEnd: null, markdown: compiled.markdown }],
      pageCount: 0,
      wedgeReplaced: 0,
      blocks: 1,
      imageBuffers: new Map(),
      compiled: { units: [], images: compiled.images, missing: [] },
      htmlStats: compiled.stats,
    }
    parsed.compiled.units = parsed.units
    opts.onProgress?.(`HTML 编译完成：剥离 ${compiled.stats.scripts} 个 script、${compiled.stats.styles} 个 style，${compiled.images.length} 张图入池`)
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

  return { parsed, sourceFormat, warnings }
}

/**
 * 导入三段式第三段：版本治理 → 落盘 → 登记（一个短事务）。
 *
 * @param {any} db
 * @param {ReturnType<typeof prepareImport>} prep
 * @param {Awaited<ReturnType<typeof parseImportSource>>} source
 */
export async function finalizeImport(db, prep, source) {
  const { opts, onConflict, title, fileHash, bytes, pageOffset } = prep
  const { parsed, sourceFormat, warnings } = source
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

  // 所有来源在这里汇流：图片算哈希入池、引用变占位符，之后只认 `.md`。
  const compiled = parsed.compiled ?? compileParsedUnits(parsed)
  const units = compiled.units
  const missingImages = compiled.missing ?? []
  // 目录页落在资源根，切片落在 `chapters/`，同一张图对两者的相对路径不同：
  // 因此目录页用「占位符 + 目录页自己的位置」重新解析一次，绝不复制切片的路径。
  const indexMarkdown = units
    .map((u) => `<!-- unit:${slugify(u.title, 'unit')} -->\n\n${fillAssetRefs(u.markdown ?? '', posix.join(relDir, 'index.md')).trim()}`)
    .join('\n\n---\n\n')

  const written = await writeResourceToVault({
    db,
    dataDir: dirname(opts.vaultRoot),
    subjectId: opts.subjectId,
    relDir,
    units,
    images: compiled.images ?? [],
    assetSourceType: sourceFormat === 'html' ? 'html_img' : 'mineru_crop',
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
         page_offset, vault_rel_dir, status, version, supersedes_id, created, updated,
         file_rel_path, normalized_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    `).run(
      resourceId, opts.subjectId, opts.docRole, title, sourceFormat, opts.sourcePath,
      fileHash, bytes.length, pageOffset, relDir, status, version, supersedes, ts, ts,
      // 单切片资源直接指向那一片；多切片指向资源目录（KI-3 的收口语义）。
      written.units.length === 1 ? written.units[0].relPath : relDir, ts,
    )

    const unitStmt = db.prepare(`
      INSERT INTO resource_units
        (id, resource_id, seq, unit_type, title, file_rel_path, page_start, page_end,
         content_sha256, updated, char_count, heading_outline)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?)
    `)
    units.forEach((u, i) => {
      const file = written.units[i]
      unitStmt.run(
        shortId('unit', `${resourceId}|${i + 1}`),
        resourceId,
        i + 1,
        unitTypeFor(opts.docRole),
        u.title,
        file.relPath,
        u.pageStart ?? null,
        u.pageEnd ?? null,
        file.sha256,
        ts,
        file.charCount,
        JSON.stringify(file.headingOutline),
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
    missingImages: missingImages.length,
    wedgeReplaced: parsed.wedgeReplaced,
    pages: parsed.pageCount,
    blocks: parsed.blocks,
    archivedPrevious: status === 'canonical' ? sameTitle.map((r) => r.id) : [],
    warnings,
  }
}

/**
 * 提交导入：解析 → 胶水 → 落盘 → 登记。
 *
 * 单连接的一次性版本，签名与行为对 `scripts/verify-import.mjs` 保持不变。
 * 长耗时场景请走 `lib/import-jobs.js`，它用三段式把连接拆开。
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
  const prep = prepareImport(db, opts)
  const source = await parseImportSource(prep)
  return finalizeImport(db, prep, source)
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
        if (!buf) continue
        // 与 `writeMarkdownUnits` 同一口径：只哈希正文，Frontmatter 不参与，
        // 否则「同样的内容换个文件名」会因为 YAML 里的时间戳而认不出来。
        const body = file.endsWith('.md') ? stripFrontmatter(buf.toString('utf8')).trim() : null
        const digest = body === null ? sha256(buf) : sha256(Buffer.from(body, 'utf8'))
        if (digest === row.content_sha256) { hit = file; break }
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
           r.chapter_hint, r.chapter_hint_source,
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
    chapterHint: String(r.chapter_hint ?? ''),
    chapterHintSource: String(r.chapter_hint_source ?? ''),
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
           u.char_count, u.heading_outline, u.content_sha256, r.subject_id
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
    charCount: Number(r.char_count ?? 0),
    // 大纲在库里是 JSON 文本；解析失败时给空数组而不是让上层崩在渲染里。
    headingOutline: (() => {
      try {
        const parsed = JSON.parse(r.heading_outline ?? '[]')
        return Array.isArray(parsed) ? parsed : []
      } catch {
        return []
      }
    })(),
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
