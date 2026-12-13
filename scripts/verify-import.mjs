#!/usr/bin/env node
/**
 * M2.1 验收 —— 四类资料导入器 / MinerU 三段胶水 / 版本治理 / 哈希自愈。
 *
 * 全程在**临时 dataDir** 上跑：`study.db` 与 `vault/` 都是新建的，不会碰
 * `D:/dsh/selfstudy/data` 里的生产库。MinerU 是真实调用（本机 venv），
 * 所以跑一次约 4 分钟；`--fast` 跳过 40 页扫描版那一轮，只验逻辑。
 *
 * 覆盖计划 §2.1 点名的每一条：
 *   ① textbook（≥40 页扫描版）导入 → `pdf_mineru`、40 页、裁图落盘可读
 *   ② slides（PPT 导出 PDF）导入 → 每张幻灯片一个单元
 *   ③ 无 `^{\wedge}` 残留；表格未被截断（行数守恒）
 *   ④ `page_offset` 使页码锚点整体位移
 *   ⑤ 重复导入被 `file_hash` 拦截（DUPLICATE_IMPORT）
 *   ⑥ 同章重名 → `planImport` 报 conflict，`canonical` 降旧版 `archived`
 *   ⑦ `supplement` 并存，旧版保持 `canonical`
 *   ⑧ 断链指针：删文件 → 干跑只报告、实跑按 `content_sha256` 改回指针
 *   ⑨ vault 静态路由：正常 200、路径穿越被拒
 *
 * 用法：node scripts/verify-import.mjs [--fast] [--keep]
 */
import { createServer } from 'node:http'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

import { openStudyDb } from '../lib/db.js'
import {
  commitImport, ensureSubject, listResources, listResourceUnits,
  planImport, repairVaultPointers,
} from '../lib/importer.js'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const args = process.argv.slice(2)
const FAST = args.includes('--fast')
const KEEP = args.includes('--keep')

let pass = 0
const failures = []
function check(label, ok, detail = '') {
  if (ok) { pass += 1; return }
  failures.push(`${label}${detail ? ` — ${detail}` : ''}`)
  console.log(`  ✗ ${label}${detail ? ` — ${detail}` : ''}`)
}

function mineruPath() {
  const cfg = process.env.DSH_STUDY_CONFIG
    ?? join(homedir(), '.dsh', 'dsh-study', 'config.json')
  if (!existsSync(cfg)) return ''
  try {
    return String(JSON.parse(readFileSync(cfg, 'utf8')).mineruPath ?? '')
  } catch { return '' }
}

const TEXTBOOK = join(ROOT, 'fixtures', 'textbook-scan-40p.pdf')
const SLIDES = join(ROOT, 'fixtures', 'slides-linear-algebra.pdf')

/** 临时库里所有单元的落盘文件是否都存在。 */
function auditPointers(db, vaultRoot) {
  const rows = db.prepare(`
    SELECT u.id, u.file_rel_path, r.subject_id
      FROM resource_units u JOIN resources r ON r.id = u.resource_id
  `).all()
  const missing = []
  for (const r of rows) {
    const abs = join(vaultRoot, r.subject_id, r.file_rel_path.split('/').join(sep))
    if (!existsSync(abs)) missing.push(r.file_rel_path)
  }
  return { total: rows.length, missing }
}

async function main() {
  console.log('dsh-selfstudy · verify-import (M2.1 验收)')
  console.log('─'.repeat(64))

  const MU = mineruPath()
  console.log(`  MinerU  : ${MU || '(未配置 → 只能验 pdf_text 兜底)'}`)
  if (!FAST && (!existsSync(TEXTBOOK) || !existsSync(SLIDES))) {
    console.error('  夹具缺失，先跑 fixtures/make-slides.py 与 pptx2pdf.ps1')
    return 1
  }

  const dir = mkdtempSync(join(tmpdir(), 'dsh-import-'))
  const vaultRoot = join(dir, 'vault')
  console.log(`  临时库  : ${dir}`)

  const { db } = openStudyDb(dir)
  try {
    ensureSubject(db, 'math', '微积分', '2026 秋')

    // ── ① 40 页扫描版 textbook
    let textbook = null
    if (!FAST) {
      console.log('\n▶ ① textbook（40 页扫描版）')
      const t0 = Date.now()
      textbook = await commitImport(db, {
        subjectId: 'math', docRole: 'textbook', sourcePath: TEXTBOOK,
        title: '微积分专题_扫描版40页', onConflict: 'canonical',
        vaultRoot, mineruPath: MU,
        onProgress: (m) => console.log(`    · ${m}`),
      })
      console.log(`    ${((Date.now() - t0) / 1000).toFixed(1)}s · ${textbook.units} 单元 · ${textbook.images} 裁图`)

      check('① 走的是 MinerU 而非兜底', textbook.sourceFormat === 'pdf_mineru', textbook.sourceFormat)
      check('② 页数 === 40', textbook.pages === 40, String(textbook.pages))
      check('③ 章节单元 > 1（章节重排生效）', textbook.units > 1, String(textbook.units))
      check('④ 裁图已落盘', textbook.images > 0, String(textbook.images))

      // 无 `^{\wedge}` 残留：扫全书 index.md
      const idx = readFileSync(join(vaultRoot, 'math', textbook.vaultRelDir, 'index.md'), 'utf8')
      check('⑤ 无 ^{\\wedge} 残留', !/\^\{[^}]*\\?wedge/.test(idx), (idx.match(/\^\{[^}]*wedge[^}]*\}/) ?? [''])[0])
      check('⑥ 页面锚点存在', /<!-- page:1 -->/.test(idx))

      // 表格未被截断：MinerU 的表格块带 caption，正文里应有 caption 行 + 表格行
      const tableCaption = (idx.match(/\*表[^\n]*\*/g) ?? []).length
      const tableRows = (idx.match(/^\|.*\|$/gm) ?? []).length
      check('⑦ 表格 caption 与行都在（未截断）', tableCaption >= 1 && tableRows >= 4,
        `caption=${tableCaption} rows=${tableRows}`)

      // 裁图可读：v17 起图片进学科级资产池 `vault/<subject>/assets/<sha256>.<ext>`，
      // 正文写相对路径指向它，资源目录下不再有 `images/`。
      const imgDir = join(vaultRoot, 'math', 'assets')
      const firstImage = (idx.match(/\((?:\.\.\/)+assets\/([a-f0-9]{64}\.[a-z0-9]+)\)/) ?? [])[1]
      let imageOk = false
      if (firstImage) {
        const buf = readFileSync(join(imgDir, firstImage))
        imageOk = buf.length > 512 && (buf[0] === 0xff || buf[0] === 0x89)
      }
      check('⑧ 裁图字节可读且像图片', imageOk, String(firstImage))

      const audit = auditPointers(db, vaultRoot)
      check('⑨ 全部单元指针有效', audit.missing.length === 0, audit.missing.slice(0, 2).join(', '))
    }

    // ── ② slides
    console.log('\n▶ ② slides（PPT 导出 PDF）')
    const slides = await commitImport(db, {
      subjectId: 'math', docRole: 'slides', sourcePath: SLIDES,
      title: '线性代数期末冲刺_第1-5讲', onConflict: 'canonical',
      vaultRoot, mineruPath: MU,
      onProgress: (m) => console.log(`    · ${m}`),
    })
    check('⑩ slides 导入成功', slides.ok === true && slides.units === 6, `units=${slides.units}`)
    check('⑪ slides 单元类型为 slide_deck',
      listResourceUnits(db, slides.resourceId).every((u) => u.unitType === 'slide_deck'))
    const slideIdx = readFileSync(join(vaultRoot, 'math', slides.vaultRelDir, 'index.md'), 'utf8')
    check('⑫ slides 内公式保留为 $…$', /\$A=\(a_\{ij\}\)\$/.test(slideIdx))

    // ── ③ page_offset
    console.log('\n▶ ③ page_offset')
    const offsetRun = await commitImport(db, {
      subjectId: 'math', docRole: 'notes', sourcePath: SLIDES,
      title: '线性代数_偏移版', pageOffset: -1, onConflict: 'canonical',
      vaultRoot, mineruPath: MU,
    })
    const offsetIdx = readFileSync(join(vaultRoot, 'math', offsetRun.vaultRelDir, 'index.md'), 'utf8')
    check('⑬ page_offset=-1 时首页锚点为 page:0', /<!-- page:0 -->/.test(offsetIdx),
      (offsetIdx.match(/<!-- page:-?\d+ -->/) ?? [''])[0])

    // ── ④ 重复导入拦截
    console.log('\n▶ ④ 重复导入')
    let dupBlocked = false
    let dupCode = ''
    try {
      await commitImport(db, {
        subjectId: 'math', docRole: 'slides', sourcePath: SLIDES,
        title: '线性代数期末冲刺_第1-5讲', onConflict: 'canonical',
        vaultRoot, mineruPath: MU,
      })
    } catch (error) {
      dupBlocked = error?.code === 'DUPLICATE_IMPORT'
      dupCode = String(error?.code ?? error?.message ?? error)
    }
    check('⑭ 同一文件二次导入被拦截', dupBlocked, dupCode)

    // ── ⑤ 同章重名 → 弹窗数据
    console.log('\n▶ ⑤ 同章重名弹窗')
    // 用 md 内容造一个「同标题不同内容」的源，避免再跑一次 MinerU
    const mdPath = join(dir, 'v2.md')
    writeFileSync(mdPath, '# 线性代数期末冲刺\n\n第二版内容，仅用于验证版本治理。\n', 'utf8')
    const plan2 = await planImport(db, {
      subjectId: 'math', docRole: 'slides', sourcePath: mdPath,
      title: '线性代数期末冲刺_第1-5讲', mineruPath: MU,
    })
    check('⑮ planImport 报冲突', plan2.ok === true && plan2.plan.conflict === true,
      JSON.stringify(plan2.plan?.conflict))
    check('⑯ 冲突里带上同名旧版', (plan2.plan?.sameTitle?.length ?? 0) >= 1,
      String(plan2.plan?.sameTitle?.length))
    check('⑰ 冲突动作三选一可见',
      Array.isArray(plan2.plan?.actions) && plan2.plan.actions.length === 3,
      String(plan2.plan?.actions))

    const v2 = await commitImport(db, {
      subjectId: 'math', docRole: 'slides', sourcePath: mdPath,
      title: '线性代数期末冲刺_第1-5讲', onConflict: 'canonical',
      vaultRoot, mineruPath: MU,
    })
    check('⑱ canonical 后版本号 = 2', v2.version === 2, String(v2.version))
    const afterCanonical = listResources(db, { subjectId: 'math', includeArchived: true })
      .filter((r) => r.title === '线性代数期末冲刺_第1-5讲')
    check('⑲ 旧版被降为 archived',
      afterCanonical.some((r) => r.version === 1 && r.status === 'archived'),
      afterCanonical.map((r) => `${r.version}:${r.status}`).join(' '))
    check('⑳ 新版为 canonical',
      afterCanonical.some((r) => r.version === 2 && r.status === 'canonical'))

    // supplement 并存
    const v3 = await commitImport(db, {
      subjectId: 'math', docRole: 'slides', sourcePath: SLIDES,
      title: '线性代数期末冲刺_第1-5讲', onConflict: 'supplement',
      vaultRoot, mineruPath: MU,
    })
    check('㉑ supplement 版本号 = 3 且状态 supplement',
      v3.version === 3 && v3.status === 'supplement', `${v3.version}/${v3.status}`)
    const afterSupp = listResources(db, { subjectId: 'math', includeArchived: true })
      .filter((r) => r.title === '线性代数期末冲刺_第1-5讲')
    check('㉒ supplement 并存不降级 canonical',
      afterSupp.filter((r) => r.status === 'canonical').length === 1,
      afterSupp.map((r) => `${r.version}:${r.status}`).join(' '))

    // ── ⑥ 断链指针自愈
    console.log('\n▶ ⑥ 断链自愈')
    const targetUnit = listResourceUnits(db, slides.resourceId)[2]
    const absUnit = join(vaultRoot, 'math', targetUnit.fileRelPath.split('/').join(sep))
    const backup = readFileSync(absUnit)
    unlinkSync(absUnit)

    const dry = await repairVaultPointers(db, { vaultRoot, dryRun: true })
    check('㉓ 干跑报告 1 处断链', dry.broken.length === 1, String(dry.broken.length))
    check('㉔ 干跑不写库（指针仍指向缺失文件）',
      listResourceUnits(db, slides.resourceId).some((u) => u.id === targetUnit.id
        && u.fileRelPath === targetUnit.fileRelPath))

    // 把内容换个文件名放回原目录，模拟「文件被改名」
    const sibling = join(dirname(absUnit), '9999_renamed.md')
    writeFileSync(sibling, backup)

    const real = await repairVaultPointers(db, { vaultRoot, dryRun: false })
    check('㉕ 实跑修复 1 处', real.repaired.length === 1, String(real.repaired.length))
    const repairedUnit = listResourceUnits(db, slides.resourceId).find((u) => u.id === targetUnit.id)
    check('㉖ 指针改到内容一致的兄弟文件',
      repairedUnit?.fileRelPath.endsWith('9999_renamed.md'), String(repairedUnit?.fileRelPath))
    const post = auditPointers(db, vaultRoot)
    check('㉗ 修复后全库指针有效', post.missing.length === 0, post.missing.slice(0, 2).join(', '))

    // ── ⑦ vault 静态路由
    console.log('\n▶ ⑦ vault 静态路由')
    const server = createServer((req, res) => {
      const url = new URL(req.url, 'http://x')
      const rest = url.pathname.replace(/^\/vault\/?/, '')
      if (!rest) { res.statusCode = 404; res.end(); return }
      const target = resolve(vaultRoot, decodeURIComponent(rest))
      if (target !== resolve(vaultRoot) && !target.startsWith(resolve(vaultRoot) + sep)) {
        res.statusCode = 403; res.end('forbidden'); return
      }
      try {
        const buf = readFileSync(target)
        res.statusCode = 200
        res.setHeader('content-type', target.endsWith('.md') ? 'text/markdown' : 'image/jpeg')
        res.end(buf)
      } catch { res.statusCode = 404; res.end('not found') }
    })
    await new Promise((r) => server.listen(0, '127.0.0.1', r))
    const port = server.address().port
    const base = `http://127.0.0.1:${port}`

    const mdUrl = `/vault/math/${slides.vaultRelDir}/index.md`
    const okRes = await fetch(base + mdUrl)
    check('㉘ 单元 Markdown 200', okRes.status === 200, String(okRes.status))

    if (textbook) {
      const imgUrl = `/vault/math/assets/${firstImageOf(vaultRoot, textbook)}`
      const imgRes = await fetch(base + imgUrl)
      check('㉙ 裁图 200', imgRes.status === 200, String(imgRes.status))
    }

    if (textbook) {
      // 单元 md 在 `chapters/` 下，图片在 `vault/<subject>/assets/`；引用必须是
      // 「若干级 ../ + assets/<sha>.<ext>」。这条断言把两者的分工钉死。
      const chapDir = join(vaultRoot, 'math', textbook.vaultRelDir, 'chapters')
      const firstChap = readdirSync(chapDir).filter((n) => n.endsWith('.md')).sort()[0]
      const chapBody = firstChap ? readFileSync(join(chapDir, firstChap), 'utf8') : ''
      check('㉞ 单元 md 引用为 ../assets/<sha>.png',
        /\]\((?:\.\.\/)+assets\/[a-f0-9]{64}\.[a-z0-9]+\)/.test(chapBody) && !/\]\(images\//.test(chapBody),
        firstChap ?? '(无单元)')

      const rel = (chapBody.match(/\]\((?:\.\.\/)+assets\/([a-f0-9]{64}\.[a-z0-9]+)\)/) ?? [])[1]
      if (rel) {
        const unitImgRes = await fetch(base + `/vault/math/assets/${rel}`)
        check('㉟ 单元引用解析后可取图', unitImgRes.status === 200, String(unitImgRes.status))
      }
    }

    const escapeRes = await fetch(base + '/vault/../../study.db')
    check('㉚ 路径穿越被拒', escapeRes.status === 403 || escapeRes.status === 404, String(escapeRes.status))
    const encodedRes = await fetch(base + '/vault/%2e%2e/%2e%2e/study.db')
    check('㉛ 编码穿越被拒', encodedRes.status === 403 || encodedRes.status === 404, String(encodedRes.status))
    server.close()

    // ── ⑧ 收尾守恒
    // --fast 跳过 ① textbook，所以这里少一条记录、少一条 canonical。
    // 期望值必须跟着模式走，否则门禁永远是红的，退出码就失去意义。
    const finalRows = listResources(db, { subjectId: 'math', includeArchived: true })
    check(`㉜ math 学科共有 ${FAST ? 4 : 5} 条资料记录`, finalRows.length === (FAST ? 4 : 5), String(finalRows.length))
    check(`㉝ 其中 canonical ${FAST ? 2 : 3} 条`,
      finalRows.filter((r) => r.status === 'canonical').length === (FAST ? 2 : 3),
      finalRows.map((r) => r.status).join(' '))
  } finally {
    try { db.close() } catch { /* closed */ }
    if (!KEEP) rmSync(dir, { recursive: true, force: true })
    else console.log(`\n  (保留临时库 ${dir})`)
  }

  console.log('─'.repeat(64))
  if (failures.length === 0) {
    console.log(`全绿：${pass}/${pass} 项通过`)
    return 0
  }
  console.log(`失败 ${failures.length} 项（通过 ${pass}）`)
  for (const f of failures) console.log(`  ✗ ${f}`)
  return 1
}

function firstImageOf(vaultRoot, resource) {
  const idx = readFileSync(join(vaultRoot, 'math', resource.vaultRelDir, 'index.md'), 'utf8')
  return (idx.match(/\((?:\.\.\/)+assets\/([a-f0-9]{64}\.[a-z0-9]+)\)/) ?? [])[1] ?? ''
}

process.exit(await main())
