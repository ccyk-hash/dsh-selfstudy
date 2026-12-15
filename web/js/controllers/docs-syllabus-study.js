/**
 * 控制器：docs-syllabus-study（U4.1 自 app.js 拆出）。
 * 所有函数按域命名导出；顶层的 DOM 监听收进 `wire()`，由 app.js 在面板挂载后调用。
 */
import { api } from '../api.js'
import { $, esc, state, toast, pct, humanBytes, dueText } from '../state.js'
import { drawSmiles, renderRich } from '../render.js'
import { renderMarkdown } from '../md-render.js'
import { vaultUrl } from '../urls.js'
import { uiConfirm, debounce } from '../ui.js'
import { startFlow } from '../overlay.js'
import { switchTab } from '../app.js'
import { loadDashboard, loadBackups } from './today.js'

export const CHAPTER_OPTIONS = [
  { value: '', label: '未指定' },
  { value: 'ch00', label: '绪论' },
  ...Array.from({ length: 30 }, (_, i) => ({ value: `ch${String(i + 1).padStart(2, '0')}`, label: `第 ${i + 1} 章` })),
  { value: 'appendix', label: '附录' },
  { value: 'multi', label: '跨章综合（不归单章）' },
]
export function mountChapterHint() {
  const sel = $('resChapterHint')
  if (!sel || sel.dataset.mounted === '1') return
  sel.dataset.mounted = '1'
  for (const opt of CHAPTER_OPTIONS) {
    const el = document.createElement('option')
    el.value = opt.value
    el.textContent = opt.label
    sel.appendChild(el)
  }
  sel.addEventListener('change', async () => {
    const res = state_docs.current
    if (!res) return
    try {
      const saved = await api('resources/chapter-hint', {
        method: 'POST',
        body: { resourceId: res.id, chapterHint: sel.value },
      })
      res.chapterHint = saved.chapterHint
      res.chapterHintSource = saved.chapterHintSource
      $('impLog').textContent = saved.chapterHint
        ? `「${res.title}」→ ${saved.chapterHint}（人工）`
        : `「${res.title}」章归属已清空`
      await loadResources()
    } catch (err) {
      $('impLog').textContent = `章归属保存失败：${err.message}`
    }
  })

  const btn = $('resAutoChapter')
  if (btn) {
    btn.addEventListener('click', async () => {
      if (!state.subjectId) return
      btn.disabled = true
      try {
        const preview = await api('syllabus/suggest-chapters', {
          method: 'POST',
          body: { subjectId: state.subjectId, dryRun: true },
        })
        const hits = preview.updated ?? []
        if (hits.length === 0) {
          $('impLog').textContent = `本地匹配未命中（扫描 ${preview.scanned} 份；多义/无匹配已跳过）`
          return
        }
        const lines = hits.map((h) => `· ${h.title} → ${h.chapterHint}（对齐「${h.matched}」）`).join('\n')
        const confirmed = await uiConfirm({
          title: `批量归章 ${hits.length} 份`,
          message: `${lines}\n\n写入为「自动」，人工指定永不被覆盖。`,
          confirmText: '写入',
        })
        if (!confirmed) return
        const applied = await api('syllabus/suggest-chapters', {
          method: 'POST',
          body: { subjectId: state.subjectId },
        })
        $('impLog').textContent = `已写入 ${applied.updated?.length ?? 0} 份章归属（自动）`
        await loadResources()
      } catch (err) {
        $('impLog').textContent = `自动匹配失败：${err.message}`
      } finally {
        btn.disabled = false
      }
    })
  }
}
export const state_docs = { resources: [], current: null, units: [] }
export const ROLE_LABEL = { textbook: '教材', slides: '课件', notes: '笔记', exam_sample: '样卷' }
export async function loadResources() {
  if (!state.subjectId) return
  mountChapterHint()
  const archived = $('resArchived').checked ? '&archived=1' : ''
  const data = await api(`resources?subject=${encodeURIComponent(state.subjectId)}${archived}`)
  state_docs.resources = data.resources
  const list = $('resList')
  list.textContent = ''
  if (data.resources.length === 0) {
    const li = document.createElement('li')
    li.className = 'note'
    li.textContent = '本科还没有资料'
    list.appendChild(li)
    return
  }
  for (const r of data.resources) {
    const li = document.createElement('li')
    li.dataset.id = r.id
    li.setAttribute('aria-selected', String(state_docs.current?.id === r.id))
    li.innerHTML = `
      <span class="t">${esc(r.title)}</span>
      <span class="st ${esc(r.status)}">v${esc(r.version)}</span>
      <span class="m">${esc(ROLE_LABEL[r.docRole] ?? r.docRole)} · ${esc(r.units)} 单元 · ${esc(r.sourceFormat)}</span>`
    li.addEventListener('click', () => selectResource(r))
    list.appendChild(li)
  }
  if (!state_docs.current || !data.resources.some((r) => r.id === state_docs.current.id)) {
    await selectResource(data.resources[0])
  }
}
export async function selectResource(resource) {
  state_docs.current = resource
  for (const li of document.querySelectorAll('#resList li')) {
    li.setAttribute('aria-selected', String(li.dataset.id === resource.id))
  }
  $('unitHead').textContent = `${resource.title} · v${resource.version} · ${resource.units} 单元`
  const hintSel = $('resChapterHint')
  if (hintSel) hintSel.value = resource.chapterHint ?? ''
  const data = await api(`resource-units?resource=${encodeURIComponent(resource.id)}`)
  state_docs.units = data.units
  const list = $('unitList')
  list.textContent = ''
  $('unitReader').hidden = true
  $('unitEmpty').hidden = data.units.length > 0
  $('unitEmpty').textContent = data.units.length ? '' : '这份资料没有单元'
  for (const u of data.units) {
    const li = document.createElement('li')
    const pages = u.pageStart === u.pageEnd ? `p${u.pageStart}` : `p${u.pageStart}–${u.pageEnd}`
    li.innerHTML = `
      <span class="pg">${esc(pages)}</span>
      <span>${esc(u.title || `第 ${u.seq} 单元`)}</span>
      <span class="ut">${esc(u.unitType)}</span>`
    li.style.cursor = 'pointer'
    // 考纲工作台要能「从权重跳到原文」，所以单元行必须带 id 锚点。
    li.dataset.unit = u.id
    li.addEventListener('click', () => openUnit(resource, u))
    list.appendChild(li)
  }
}
export let unitView = null
export async function openUnit(resource, unit) {
  const url = vaultUrl(resource.subjectId, unit.fileRelPath)
  const res = await fetch(url)
  if (!res.ok) { toast(`单元读取失败 HTTP ${res.status}`, true); return }
  const text = await res.text()
  const base = vaultUrl(resource.subjectId, unit.fileRelPath.replace(/[^/]+$/, ''))
  const reader = $('unitReader')
  const units = Array.isArray(resource.units) ? resource.units : []
  const index = units.findIndex((u) => String(u.id) === String(unit.id)) + 1
  unitView = { id: unit.id, title: unit.title, resourceId: resource.id }
  reader.hidden = false
  reader.innerHTML = `<div class="reader-bar">
      <span class="rtitle">${esc(unit.title)}</span>
      <span class="spacer" style="flex: 1"></span>
      <span class="rmeta" id="unitProgress">${index || 1} / ${units.length || 1} · 0%</span>
      <button class="mini" id="unitToStudy">跳至自学</button>
    </div>`
  const body = document.createElement('div')
  body.className = 'rbody'
  reader.appendChild(body)
  renderMarkdown(body, text, { baseUrl: base, subjectId: resource.subjectId })
  reader.scrollTop = 0
  const meta = reader.querySelector('#unitProgress')
  reader.querySelector('#unitToStudy').addEventListener('click', () => {
    jumpToStudy().catch((e) => toast(e.message, true))
  })
  reader.onscroll = () => {
    if (!meta) return
    const max = Math.max(1, reader.scrollHeight - reader.clientHeight)
    const pct = Math.round((reader.scrollTop / max) * 100)
    meta.textContent = `${index || 1} / ${units.length || 1} · ${pct}%`
  }
}
export async function jumpToStudy() {
  if (!unitView) return
  switchTab('study')
  if (!studyState.tree) await loadTree().catch(() => {})
  if (findUnit(unitView.id)) {
    selectUnit(unitView.id)
    toast('已在自学面板打开该单元', 'ok')
    return
  }
  const guide = $('treeEnsure')
  if (guide) {
    guide.classList.add('pulse')
    guide.focus()
    setTimeout(() => guide.classList.remove('pulse'), 2400)
  }
  toast('这个学科还没生成课程：先点「生成课程」', 'warn')
}
export let conflictResolve = null
export const CONFLICT_TEXT = {
  canonical: { t: '设为当前版本', d: '旧版本转为 archived，金库只以新版为准。' },
  supplement: { t: '作为补充并存', d: '保留当前版本，新文件登记为 supplement。' },
  skip: { t: '跳过', d: '不导入，磁盘与数据库都不动。' },
}
export function askConflict(plan) {
  return new Promise((resolve) => {
    conflictResolve = resolve
    const dup = plan.duplicate
    const same = plan.sameTitle ?? []
    $('cmSub').textContent = dup
      ? '同一份文件（哈希相同）已经导入过。'
      : `同名资料已有 ${same.length} 个版本：${same.map((s) => `v${s.version}(${s.status})`).join('、')}`
    $('cmKv').innerHTML = `
      <span class="k">标题</span><span class="v">${esc(plan.title)}</span>
      <span class="k">类型</span><span class="v">${esc(ROLE_LABEL[plan.docRole] ?? plan.docRole)}</span>
      <span class="k">大小</span><span class="v">${esc((plan.bytes / 1024 / 1024).toFixed(2))} MB</span>
      <span class="k">哈希</span><span class="v">${esc(String(plan.fileHash).slice(0, 24))}…</span>
      <span class="k">解析</span><span class="v">${esc(plan.sourceFormat)}${plan.probe?.pages ? ` · ${plan.probe.pages} 页` : ''}</span>`
    $('cmChoices').innerHTML = (plan.actions ?? ['canonical', 'supplement', 'skip']).map((a, idx) => `
      <label class="choice">
        <input type="radio" name="cmAction" value="${esc(a)}" ${idx === 0 ? 'checked' : ''}>
        <span><strong>${esc(CONFLICT_TEXT[a]?.t ?? a)}</strong><br><span class="d">${esc(CONFLICT_TEXT[a]?.d ?? '')}</span></span>
      </label>`).join('')
    $('conflictModal').hidden = false
    $('cmOk').focus()
  })
}

export function closeConflict(action) {
  $('conflictModal').hidden = true
  const resolve = conflictResolve
  conflictResolve = null
  resolve?.(action)
}


export function impLog(message) {
  $('impLog').textContent = message
}

/** 轮询节拍与容错预算：单次网络抖动不该让一次已经跑了几分钟的解析白费。 */
const IMPORT_POLL_MS = 1500
const IMPORT_RETRY_MS = 2000
const IMPORT_RETRY_MAX = 3

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/**
 * 清洗用户粘进输入框的路径。
 *
 * 从资源管理器「复制为路径」粘出来的是带引号的 `"D:\...\book.pdf"`，而从
 * Word/网页抄出来常常带前导空格和不可见字符。这些字符会让后端 `existsSync`
 * 直接判死，报「源文件不存在」——而用户看到的路径明明是对的。
 *
 * 顺序有讲究：**先 trim 再去引号**。反过来的话 `  "D:\a.pdf"` 打头的空格
 * 会让 `^"` 锚不上，引号原样留在路径里。全角引号是同一个坑的另一种长相
 * （中文输入法给的），一并收掉。
 *
 * @param {string} raw
 * @returns {string}
 */
export function cleanSourcePath(raw) {
  return String(raw ?? '')
    .trim()
    .replace(/^["'“”‘’]+|["'“”‘’]+$/g, '')
    // BOM、零宽空格、不换行空格：肉眼不可见，但会让路径匹配失败。
    .replace(/[\uFEFF\u200B-\u200D\u00A0]/g, '')
    .trim()
}

/**
 * 轮询一个导入任务直到终态。
 *
 * 网络层的单次失败不算失败：宿主可能因为一次 GC 或长解析把连接晾过超时，
 * 而任务本身还在跑。所以这里对**轮询请求**做有上限的重试，只有连续
 * {@link IMPORT_RETRY_MAX} 次都拿不到响应才向上抛。任务自己报 `error` 时立刻
 * 抛，不重试——那是确定性失败，重试只会让用户多等 6 秒。
 *
 * @param {string} jobId
 * @param {(text: string) => void} onTick - 每次状态更新时的回调（写日志行）
 * @returns {Promise<any>} 终态任务的 `result`（不是整份 job——调用方要的是
 *   摘要，`version`/`units`/`warnings` 都在 `result` 里）
 */
async function waitImportJob(jobId, onTick) {
  const t0 = Date.now()
  let failures = 0
  for (;;) {
    let job = null
    try {
      const res = await api(`import/status?id=${encodeURIComponent(jobId)}`)
      job = res.job
      failures = 0
    } catch (error) {
      failures += 1
      if (failures >= IMPORT_RETRY_MAX) throw error
      // 这里刻意不贴 `error.message` 全文：`api()` 已经把它扩写成一整句可操作
      // 提示，塞进这一行会挤成三行，而重试提示的价值只在「还在试、第几次」。
      onTick(`轮询中断（${failures}/${IMPORT_RETRY_MAX}），${IMPORT_RETRY_MS / 1000}s 后重试…`)
      await sleep(IMPORT_RETRY_MS)
      continue
    }

    const secs = Math.round((Date.now() - t0) / 1000)
    if (job.status === 'done') {
      // `result` 缺失说明任务结束得不正常（服务端被掐、快照被回收）。这时候
      // 返回 job 本体，让调用方读到 undefined 而不是静默当作成功。
      return job.result ?? job
    }
    if (job.status === 'error') throw new Error(job.error || '导入失败')
    onTick(`导入中（${secs}s）：${job.progress || '排队中…'}`)
    await sleep(IMPORT_POLL_MS)
  }
}

export async function runImport() {
  const sourcePath = cleanSourcePath($('impPath').value)
  const docRole = $('impRole').value
  const title = $('impTitle').value.trim()
  const pageOffset = Number($('impOffset').value) || 0
  if (!sourcePath) { toast('先填源文件路径', true); return }
  if (!state.subjectId) { toast('先选学科', true); return }

  $('impGo').disabled = true
  try {
    impLog('预检中…（PDF 会先探测页数与文字层）')
    const plan = await api('import/plan', {
      method: 'POST',
      body: { subjectId: state.subjectId, docRole, sourcePath, title, pageOffset },
    })
    const p = plan.plan
    impLog(`预检完成：${p.ext} · ${(p.bytes / 1024 / 1024).toFixed(2)} MB · ${p.sourceFormat}` +
      `${p.probe?.pages ? ` · ${p.probe.pages} 页` : ''}${p.probe?.scanned ? ' · 扫描版' : ''}`)

    let onConflict = 'canonical'
    if (p.conflict) {
      impLog('检测到冲突，等待选择处理方式…')
      const picked = await askConflict(p)
      if (!picked) { impLog('已取消导入'); return }
      onConflict = picked
      if (picked === 'skip') { impLog('按选择跳过，未写入任何内容'); return }
    }

    impLog('提交导入任务…')
    const t0 = Date.now()
    const started = await api('import/commit', {
      method: 'POST',
      body: { subjectId: state.subjectId, docRole, sourcePath, title, pageOffset, onConflict },
    })

    // 两条路都认：新契约回 jobId（异步），老契约直接回 units（同步）。
    // 判断依据是「有没有 jobId」而不是「有没有 units」——异步任务完成时
    // 也会带 units，反过来认会让轮询分支永远走不到。
    let sum
    if (started.jobId) {
      sum = await waitImportJob(started.jobId, impLog)
    } else {
      sum = started.summary ?? started
    }
    // 任务快照里的 elapsedMs 是服务端的真实耗时；本地 t0 会把排队与网络往返
    // 算进去，只在前者缺失时兜底。
    sum = { ...sum, elapsedMs: sum.elapsedMs ?? Date.now() - t0 }

    impLog(`✔ 完成：v${sum.version} · ${sum.units} 单元 · ${sum.images} 裁图 · ${(sum.elapsedMs / 1000).toFixed(1)}s`)
    // 警告不是错误：内容已经落盘，但用户需要知道「哪几张裁图没取到」这类事，
    // 否则他会以为资料是干净的，回头读到断图才来查。
    if (Array.isArray(sum.warnings) && sum.warnings.length > 0) {
      impLog($('impLog').textContent +
        `\n⚠ ${sum.warnings.length} 条警告：${sum.warnings.slice(0, 3).join('；')}` +
        `${sum.warnings.length > 3 ? ` …等 ${sum.warnings.length} 条` : ''}`)
      toast(`导入完成，但有 ${sum.warnings.length} 条警告`, 'warn')
    } else {
      toast('导入完成')
    }
    state_docs.current = null
    await loadResources()
  } catch (error) {
    impLog(`✘ ${error.message}`)
    toast(error.message, true)
  } finally {
    $('impGo').disabled = false
  }
}

export const WEIGHT_TEXT = { 0: '跳过', 1: '速览', 2: '常规', 3: '深挖' }
export const DIFF_TEXT = {
  added: '新增', upgraded: '升档', downgraded: '降档',
  keptManual: '锁定·保持', unchanged: '不变', suggestSkip: '建议跳过',
}
export const SOURCE_TEXT = {
  ppt_extracted: '课件提取', manual: '手动',
  exam_mapped: '真题映射', multi_extracted: '多源提取',
}
export const syState = {
  phase: 'midterm',
  weights: [],
  ai: null,
  busy: false,
  sources: [],
  selected: new Set(),   // 参与提取的资料 id
  coverage: null,
  unitIndex: null,       // Map<unitId, resourceId>，第一次点「原文」时才建
  pending: null,         // { mode, source, rows }
  chosen: new Set(),     // diff 里被勾选的下标
  filter: '',
  limit: 200,            // 一次最多画 200 行：一堂课 600+ 条时全渲染会卡死页面
}
export function syLog(message) {
  $('syLog').textContent = message
}
export async function loadAiStatus() {
  try {
    const res = await api('ai/status')
    syState.ai = res
    const pill = $('aiPill')
    if (res.available) {
      pill.className = 'pill ai-ok'
      pill.textContent = `AI 可用 · ${res.model}`
      $('aiHint').textContent = `模型路由 ${res.provider}/${res.model}。提取出的权重会带上证据（真题/课件/题型）。`
    } else {
      pill.className = 'pill ai-off'
      pill.textContent = 'AI 不可用'
      $('aiHint').textContent = `AI 不可用：${res.reason}。仍可用「按证据起草」（离线规则）生成待打星的知识点，或手动添加。`
    }
  } catch (error) {
    syState.ai = { available: false, reason: error.message }
    $('aiPill').className = 'pill ai-off'
    $('aiPill').textContent = 'AI 不可用'
    $('aiHint').textContent = `AI 不可用：${error.message}。仍可用「按证据起草」或手动添加。`
  }
}
export function syBadges(row) {
  const ev = row?.evidence ?? null
  const hits = Number(ev?.examHits ?? 0) || 0
  const out = []
  if (hits > 0) out.push(`<span class="badge exam">真题×${hits}</span>`)
  else if (Number(row?.examScore ?? 0) > 0) out.push(`<span class="badge exam">真题分 ${row.examScore}</span>`)
  const role = String(ev?.docRole ?? '')
  if (role !== '' && ROLE_LABEL[role]) out.push(`<span class="badge">${ROLE_LABEL[role]}</span>`)
  for (const type of Array.isArray(ev?.questionTypes) ? ev.questionTypes.slice(0, 4) : []) {
    out.push(`<span class="tpill">${esc(type)}</span>`)
  }
  return out.join('')
}
export function syMatches(row) {
  const tokens = syState.filter.toLowerCase().split(/\s+/).filter((t) => t !== '')
  if (tokens.length === 0) return true
  const hay = `${row.topic ?? ''} ${row?.evidence?.reason ?? ''}`.toLowerCase()
  return tokens.every((t) => hay.includes(t))
}
export function renderWeights() {
  const host = $('syList')
  const all = syState.weights
  const rows = all.filter(syMatches)
  const shown = rows.slice(0, syState.limit)
  $('syEmpty').hidden = all.length > 0
  $('syCount').textContent = all.length
    ? `${all.length} 条 · 3 档 ${all.filter((r) => r.weight === 3).length} · 0 档 ${all.filter((r) => r.weight === 0).length}`
    : ''
  const more = $('syMore')
  more.hidden = rows.length <= shown.length
  if (!more.hidden) {
    more.querySelector('button').textContent = `显示更多（还有 ${rows.length - shown.length} 条）`
  }
  host.innerHTML = shown.map((row) => {
    const locked = Number(row.locked ?? 0) === 1
    const stars = [0, 1, 2, 3].map((w) => `
      <button data-id="${esc(row.id)}" data-w="${w}" data-topic="${esc(row.topic)}"
              aria-pressed="${row.weight === w}" title="${WEIGHT_TEXT[w]}">${w}</button>`).join('')
    const reason = String(row?.evidence?.reason ?? '')
    return `
      <div class="wrow" data-id="${esc(row.id)}">
        <div class="wmain">
          <div class="topic">${esc(row.topic)}${locked ? '<span class="badge lock">锁定</span>' : ''}</div>
          <div class="src">
            <span class="badge">${esc(SOURCE_TEXT[row.sourceType] ?? row.sourceType ?? '')}</span>
            ${syBadges(row)}
          </div>
          ${reason === '' ? '' : `<div class="why" hidden>${esc(reason)}</div>`}
        </div>
        <div class="stars" role="group" aria-label="${esc(row.topic)} 权重">${stars}</div>
        <div class="wact">
          ${reason === '' ? '' : '<button class="mini" data-why>理由</button>'}
          ${row.unitId ? `<button class="mini" data-open data-unit="${esc(row.unitId)}">原文</button>` : ''}
          <button class="mini" data-lock aria-pressed="${locked}"
                  title="${locked ? '已锁定：AI 提取不会覆盖' : '锁定：挡住 AI 覆盖'}">${locked ? '🔒' : '🔓'}</button>
          <button class="del" data-del="${esc(row.id)}" title="删除这条">×</button>
        </div>
      </div>`
  }).join('')
}

export function renderSources() {
  const host = $('sySources')
  const list = syState.sources
  if (list.length === 0) {
    host.innerHTML = '<p class="note" style="margin: 0">本科还没有可提取的资料，先去「资料」页导入。</p>'
    return
  }
  host.innerHTML = list.map((s) => {
    const role = ROLE_LABEL[s.docRole] ?? s.docRole ?? ''
    const badges = [
      s.isExplicitOutline ? '<span class="badge exam">显式考纲</span>' : '',
      s.docRole === 'exam_sample' ? '<span class="badge exam">真题</span>' : '',
    ].join('')
    return `
      <label class="srcrow">
        <input type="checkbox" data-src="${esc(s.id)}" ${syState.selected.has(s.id) ? 'checked' : ''} />
        <span class="t">${esc(s.title)}</span>
        <span class="m">${esc(role)} · ${Number(s.unitCount ?? 0)} 单元 · ${Number(s.charCount ?? 0)} 字</span>
        ${badges}
      </label>`
  }).join('')
}

export function renderCoverage() {
  const c = syState.coverage
  const box = $('syCover')
  if (!c || !(Number(c.unitTotal) > 0)) { box.hidden = true; return }
  box.hidden = false
  const pct = Math.round(Number(c.ratio ?? 0) * 100)
  $('syCoverText').textContent = `已锚定 ${c.covered}/${c.unitTotal} 个单元（${pct}%）`
  $('syCoverFill').style.width = `${Math.min(100, Math.max(0, pct))}%`
  const miss = Array.isArray(c.missing) ? c.missing : []
  const total = Number(c.missingTotal ?? miss.length)
  $('syMissToggle').hidden = miss.length === 0
  $('syMissToggle').textContent = `未覆盖 ${total} 个 ▾`
  $('syMissFill').hidden = miss.length === 0
  $('syMissFill').textContent = `全部补 2 档（${miss.length}）`
  $('syMissList').innerHTML = miss
    .map((u) => `<li data-unit="${esc(u.unitId)}">
      <span class="mt" title="点标题查看资料原文">${esc(u.title ?? u.unitId)}</span>
      <button class="mini" data-fill="${esc(u.unitId)}" data-name="${esc(u.title ?? u.unitId)}">补 2 档</button>
    </li>`)
    .join('')
}

export async function loadSources() {
  if (!state.subjectId) { syState.sources = []; syState.coverage = null; renderSources(); renderCoverage(); return }
  try {
    const res = await api(`syllabus/sources?subject=${encodeURIComponent(state.subjectId)}&phase=${encodeURIComponent(syState.phase)}`)
    syState.sources = res.sources ?? []
    syState.coverage = res.coverage ?? null
    // 默认勾选：样卷 / 课件 / 显式考纲笔记。教材整本太长，留给导师分批读。
    const keep = new Set([...syState.selected].filter((id) => syState.sources.some((s) => s.id === id)))
    if (keep.size === 0) {
      for (const s of syState.sources) {
        const picked = s.docRole === 'exam_sample' || s.docRole === 'slides' ||
          (s.docRole === 'notes' && s.isExplicitOutline)
        if (picked) keep.add(s.id)
      }
    }
    syState.selected = keep
    renderSources()
    renderCoverage()
  } catch (error) {
    $('sySources').innerHTML = `<p class="note" style="margin: 0">资料清单读取失败：${esc(error.message)}</p>`
  }
}

export async function loadSyllabus() {
  if (!state.subjectId) {
    syState.weights = []
    syState.sources = []
    syState.coverage = null
    renderWeights()
    renderSources()
    renderCoverage()
    return
  }
  await loadAiStatus()
  const res = await api(`ai/weights?subject=${encodeURIComponent(state.subjectId)}&phase=${syState.phase}`)
  syState.weights = res.weights ?? []
  renderWeights()
  await loadSources()
}

/** 打星：同一知识点换档用 upsert，天然幂等。 */
export async function setWeight(topic, weight, id) {
  if (syState.busy) return
  syState.busy = true
  try {
    await api('ai/weights', {
      method: 'POST',
      body: { subjectId: state.subjectId, phase: syState.phase, items: [{ topic, weight }] },
    })
    const row = syState.weights.find((r) => r.id === id)
    if (row) row.weight = weight
    renderWeights()
  } catch (error) {
    toast(error.message, true)
  } finally {
    syState.busy = false
  }
}

// 未覆盖单元「一键补录为 2 档」：走既有的手动打分接口，落库即 `manual` + `locked = 1`。
export async function fillMissing(items) {
  const list = items.filter((it) => String(it?.name ?? '').trim() !== '')
  if (syState.busy || list.length === 0) return
  syState.busy = true
  $('syMissFill').disabled = true
  try {
    await api('ai/weights', {
      method: 'POST',
      body: {
        subjectId: state.subjectId,
        phase: syState.phase,
        items: list.map((it) => ({ topic: String(it.name).trim(), weight: 2, unitId: String(it.unitId ?? '') })),
      },
    })
    toast(`已补录 ${list.length} 条为 2 档`)
    await loadSyllabus()
  } catch (error) {
    toast(error.message, true)
  } finally {
    syState.busy = false
    $('syMissFill').disabled = false
  }
}

export async function toggleLock(id) {
  if (syState.busy) return
  const row = syState.weights.find((r) => r.id === id)
  if (!row) return
  const locked = !(Number(row.locked ?? 0) === 1)
  syState.busy = true
  try {
    await api('ai/weights/lock', {
      method: 'POST',
      body: { subjectId: state.subjectId, phase: syState.phase, id, locked },
    })
    row.locked = locked ? 1 : 0
    renderWeights()
  } catch (error) {
    toast(error.message, true)
  } finally {
    syState.busy = false
  }
}

/** 提取：先要 Diff（dryRun），人点「确认应用」才落库。 */
export async function runExtract() {
  if (!state.subjectId) { toast('先选学科', true); return }
  if (syState.selected.size === 0) { toast('至少勾一份资料（提取设置里）', true); return }
  $('syExtract').disabled = true
  syLog('正在读资料并请求模型…（大资料可能要 1–3 分钟）')
  try {
    const res = await api('ai/weights/extract', {
      method: 'POST',
      body: {
        subjectId: state.subjectId,
        phase: syState.phase,
        resourceIds: [...syState.selected],
        userHint: $('syHint').value.trim(),
        dryRun: true,
      },
    })
    openDiff('extract', res)
    const sum = res.summary ?? {}
    syLog(`预览：新增 ${sum.added ?? 0} · 升档 ${sum.upgraded ?? 0} · 降档 ${sum.downgraded ?? 0} · 不变 ${sum.unchanged ?? 0} · 锁定保持 ${sum.keptManual ?? 0}`)
  } catch (error) {
    syLog(`✘ ${error.message}`)
    toast(error.message, true)
  } finally {
    $('syExtract').disabled = false
  }
}

/** 起草：离线规则给建议权重，同样先预览。 */
export async function runDraft() {
  if (!state.subjectId) { toast('先选学科', true); return }
  $('syDraft').disabled = true
  syLog('正在按单元证据起草（离线规则）…')
  try {
    const res = await api('ai/weights/draft', {
      method: 'POST',
      body: { subjectId: state.subjectId, phase: syState.phase, dryRun: true },
    })
    openDiff('draft', res)
    syLog(`预览：起草 ${(res.items ?? []).length} 条建议权重，确认后写入并标为「手动」`)
  } catch (error) {
    syLog(`✘ ${error.message}`)
    toast(error.message, true)
  } finally {
    $('syDraft').disabled = false
  }
}

export function openDiff(mode, res) {
  const rows = mode === 'extract'
    ? (res.diff ?? []).map((r) => ({
        unitId: String(r.unitId ?? ''),
        topic: String(r.topic ?? ''),
        before: r.before === null || r.before === undefined ? null : Number(r.before),
        after: Number(r.after ?? 2),
        status: String(r.status ?? 'added'),
        locked: Boolean(r.locked),
        reason: String(r.reason ?? r?.evidence?.reason ?? ''),
        evidence: r.evidence ?? null,
      }))
    : (res.items ?? []).map((it) => ({
        unitId: String(it.unitId ?? ''),
        topic: String(it.topicName ?? it.topic ?? ''),
        before: null,
        after: Number(it.weight ?? 2),
        status: it.preserved ? 'keptManual' : 'added',
        locked: Boolean(it.preserved),
        reason: String(it.reason ?? ''),
        evidence: it.evidence ?? {
          reason: it.reason ?? '',
          questionTypes: it.questionTypes ?? [],
          examHits: it.examHits ?? 0,
          confidence: it.confidence ?? null,
        },
      }))
  syState.pending = { mode, source: String(res.source ?? ''), rows }
  // 默认勾掉「锁定保持」与「建议跳过」：它们勾上也没有意义。
  syState.chosen = new Set(rows
    .map((r, i) => (r.status === 'keptManual' || r.status === 'suggestSkip' ? -1 : i))
    .filter((i) => i >= 0))
  $('syDiffTitle').textContent = mode === 'extract' ? '新权重比对' : '起草建议'
  const sum = res.summary ?? {}
  $('syDiffSum').textContent = mode === 'extract'
    ? `新增 ${sum.added ?? 0} · 升档 ${sum.upgraded ?? 0} · 降档 ${sum.downgraded ?? 0} · 不变 ${sum.unchanged ?? 0} · 锁定保持 ${sum.keptManual ?? 0}${res.truncated ? ' · 大纲超长已截断' : ''}`
    : `离线规则起草 ${rows.length} 条，确认后写入「手动」层`
  $('syDiffAllow').checked = false
  $('syDiffModal').hidden = false
  renderDiff()
}

export function renderDiff() {
  const host = $('syDiffList')
  const rows = syState.pending?.rows ?? []
  if (rows.length === 0) {
    host.innerHTML = '<p class="note" style="margin: 0">没有比对结果：这份资料可能没读到单元，或模型没给出可用知识点。</p>'
    $('syDiffApply').textContent = '确认应用'
    return
  }
  host.innerHTML = rows.map((r, i) => {
    const move = r.before === null ? `无 → ${r.after}` : `${r.before} → ${r.after}`
    return `
      <label class="drow${r.status === 'keptManual' ? ' dim' : ''}">
        <input type="checkbox" data-i="${i}" ${syState.chosen.has(i) ? 'checked' : ''} />
        <span class="t">${esc(r.topic)}</span>
        <span class="mv">${esc(move)}</span>
        <span class="badge st-${esc(r.status)}">${esc(DIFF_TEXT[r.status] ?? r.status)}</span>
        ${r.reason === '' ? '' : `<span class="why">${esc(r.reason)}</span>`}
      </label>`
  }).join('')
  $('syDiffApply').textContent = `确认应用（${syState.chosen.size} 项）`
}

export function closeDiff() {
  $('syDiffModal').hidden = true
  syState.pending = null
  syState.chosen = new Set()
}

export async function applyDiff() {
  const pending = syState.pending
  if (!pending) return
  const items = pending.rows
    .map((r, i) => ({ ...r, i }))
    .filter((r) => syState.chosen.has(r.i))
    .map((r) => ({
      unitId: r.unitId,
      topic: r.topic,
      weight: r.after,
      evidence: {
        reason: r.reason ? String(r.reason).slice(0, 200) : '',
        questionTypes: Array.isArray(r.evidence?.questionTypes) ? r.evidence.questionTypes.slice(0, 4) : [],
        examHits: Number(r.evidence?.examHits ?? 0) || 0,
        examScore: Number(r.evidence?.examScore ?? r.evidence?.examScoreSum ?? r.evidence?.examHits ?? 0) || 0,
        confidence: r.evidence?.confidence ?? null,
        docRole: r.evidence?.docRole ?? '',
        ...(r.evidence?.chapterSource ? { chapterSource: r.evidence.chapterSource } : {}),
        cues: Array.isArray(r.evidence?.cues)
          ? r.evidence.cues.slice(0, 3).map((c) => String(c).slice(0, 160))
          : [],
      },
    }))
  if (items.length === 0) { toast('一条都没勾', true); return }
  $('syDiffApply').disabled = true
  try {
    const res = await api('ai/weights/apply-diff', {
      method: 'POST',
      body: {
        subjectId: state.subjectId,
        phase: syState.phase,
        items,
        allowOverrideManual: $('syDiffAllow').checked,
        // 大纲模式沿用旧口径（ppt_extracted）；证据模式按行自动分 exam_mapped / multi_extracted。
        sourceType: pending.source === 'outline' ? 'ppt_extracted' : pending.mode === 'draft' ? 'manual' : '',
      },
    })
    closeDiff()
    syLog(`✔ 写入 ${res.written ?? 0} 条，跳过 ${res.skipped ?? 0} 条`)
    toast('权重已更新')
    await loadSyllabus()
  } catch (error) {
    toast(error.message, true)
  } finally {
    $('syDiffApply').disabled = false
  }
}

export async function clearPhase() {
  if (!state.subjectId) return
  const wipePhase = await uiConfirm({
    title: '清空阶段权重',
    message: `将清空「${syState.phase === 'final' ? '期末' : '期中'}」阶段的全部权重，清空后可用「按真题映射」重建。`,
    confirmText: '清空',
    danger: true,
  })
  if (!wipePhase) return
  try {
    const res = await api('ai/weights/delete', {
      method: 'POST',
      body: { subjectId: state.subjectId, phase: syState.phase, all: true },
    })
    syLog(`已清空 ${res.deleted} 条`)
    await loadSyllabus()
  } catch (error) { toast(error.message, true) }
}

export async function addTopic() {
  const topic = $('syNewTopic').value.trim()
  if (topic === '') { toast('先填知识点名称', true); return }
  if (!state.subjectId) { toast('先选学科', true); return }
  try {
    await api('ai/weights', {
      method: 'POST',
      body: { subjectId: state.subjectId, phase: syState.phase, items: [{ topic, weight: 2 }] },
    })
    $('syNewTopic').value = ''
    await loadSyllabus()
  } catch (error) { toast(error.message, true) }
}

/** 「原文」：跳到资料页并定位这条权重锚定的单元。 */
export async function openUnitSource(unitId) {
  try {
    if (!syState.unitIndex) {
      const tree = await api(`study/tree?subject=${encodeURIComponent(state.subjectId)}&phase=${syState.phase}`)
      const index = new Map()
      for (const res of tree.resources ?? []) {
        for (const u of res.units ?? []) index.set(String(u.id), String(res.id))
      }
      syState.unitIndex = index
    }
    const resourceId = syState.unitIndex.get(String(unitId))
    if (!resourceId) { toast('这条权重还没锚定到具体单元', true); return }
    switchTab('docs')
    await loadResources()
    const resource = state_docs.resources.find((r) => r.id === resourceId)
    if (!resource) { toast('找不到所属资料（可能已归档）', true); return }
    await selectResource(resource)
    const li = document.querySelector(`#unitList li[data-unit="${CSS.escape(String(unitId))}"]`)
    if (!li) { toast('单元列表里没找到它（可能已被合并）', true); return }
    li.scrollIntoView({ block: 'center' })
    li.click()
  } catch (error) {
    toast(error.message, true)
  }
}





/* ── 自学（M2.3）：树 → 讲义 → 出卡 → 费曼 ─────────────── */
export const DEPTH_TEXT = { skim: '速览', standard: '常规', deep: '深挖' }
export const FE_TEXT = {
  0: '完全讲不出', 1: '只记得名词', 2: '能复述结论',
  3: '能讲清因果', 4: '能举例与反例', 5: '能教别人并指出边界',
}
export const studyState = {
  phase: 'midterm',
  scopeKey: '',     // `${subjectId}::${phase}`，切换学科/阶段时重置展开态
  tree: null,
  open: new Set(),
  unit: null,       // { id, title, lessonId, weight, fileRelPath, subjectId }
  view: 'lesson',   // 'lesson' | 'origin'
  busy: false,
}

export function stLog(message) { $('treeLog').textContent = message }

export function unitKey(resourceId, unitId) { return `${resourceId}::${unitId}` }

export async function loadTree() {
  if (!state.subjectId) {
    studyState.scopeKey = ''
    studyState.tree = null
    studyState.open.clear()
    renderTree()
    syncNextButton()
    return
  }
  const archived = ''
  const res = await api(`study/tree?subject=${encodeURIComponent(state.subjectId)}&phase=${studyState.phase}${archived}`)
  const nextScope = `${state.subjectId}::${studyState.phase}`
  const validIds = new Set((res.resources ?? []).map((r) => r.id))
  if (studyState.scopeKey !== nextScope) {
    studyState.open.clear()
    studyState.scopeKey = nextScope
  } else {
    for (const id of [...studyState.open]) {
      if (!validIds.has(id)) studyState.open.delete(id)
    }
  }
  if (studyState.unit?.resourceId && validIds.has(studyState.unit.resourceId)) {
    studyState.open.add(studyState.unit.resourceId)
  }
  if ((res.resources?.length ?? 0) === 1) {
    studyState.open.add(res.resources[0].id)
  }
  studyState.tree = res
  renderTree()
  syncNextButton()
}

export function renderTree() {
  const tree = studyState.tree
  const host = $('treeList')
  const tot = $('treeTotals')
  const toggleAllBtn = $('treeToggleAll')
  if (toggleAllBtn) {
    const resList = tree?.resources ?? []
    const allOpen = resList.length > 0 && resList.every((r) => studyState.open.has(r.id))
    toggleAllBtn.disabled = resList.length === 0
    toggleAllBtn.textContent = allOpen ? '全部收起' : '全部展开'
  }
  if (!tree || tree.resources.length === 0) {
    host.innerHTML = ''
    tot.innerHTML = ''
    $('treeEmpty').hidden = false
    return
  }
  $('treeEmpty').hidden = true

  const t = tree.totals
  tot.innerHTML = `
    <span>单元 <b>${t.units}</b></span>
    <span>跳过 <b>${t.skipped}</b></span>
    <span>深挖 <b>${t.deep}</b></span>
    <span>课节 <b>${t.lessons}</b></span>
    <span>待审卡 <b>${t.pendingCards}</b></span>
    ${tree.weighted ? '' : '<span>未标权重，全部按 2 档</span>'}`

  host.innerHTML = tree.resources.map((res) => {
    const open = studyState.open.has(res.id)
    const units = res.units.map((u) => {
      const cur = studyState.unit?.id === u.id ? 'true' : 'false'
      const dot = u.lesson?.status === 'completed' ? 'done' : (u.lesson ? 'pending' : '')
      const flag = u.weight === 0 ? ' skip' : ''
      const badge = u.lesson ? `${u.lesson.mastery}/5` : '未学'
      return `
        <div class="tunit${flag}" role="button" tabindex="0" data-unit="${esc(u.id)}"
             data-res="${esc(res.id)}" aria-current="${cur}"
             title="${esc(u.title)}${u.topics.length ? ` · ${esc(u.topics.join('、'))}` : ''}">
          <span class="dot ${dot}"></span>
          <span class="tname">${esc(u.seq)}. ${esc(u.title)}</span>
          <span class="w">${u.weight}档 · ${esc(DEPTH_TEXT[u.depth] ?? '—')}</span>
          <span class="w">${esc(badge)}</span>
        </div>`
    }).join('')
    const learnable = res.units.filter((u) => u.weight > 0)
    const doneCount = learnable.filter((u) => u.lesson?.status === 'completed').length
    const progressText = learnable.length > 0 ? ` · 已学 ${doneCount}/${learnable.length}` : ''
    return `
      <div class="tnode" data-node="${esc(res.id)}">
        <div class="thead" role="button" tabindex="0" data-toggle="${esc(res.id)}">
          <span class="caret">${open ? '▾' : '▸'}</span>
          <span>${esc(res.title)}</span>
          <span class="role">${esc(ROLE_LABEL[res.docRole] ?? res.docRole)} · v${res.version} · ${res.units.length} 单元${esc(progressText)}</span>
        </div>
        <div class="tbody" ${open ? '' : 'hidden'}>${units || '<div class="note" style="padding:6px">这份资料还没有切出单元</div>'}</div>
      </div>`
  }).join('')
}

export function findUnit(unitId) {
  const tree = studyState.tree
  if (!tree) return null
  for (const res of tree.resources) {
    for (const u of res.units) if (u.id === unitId) return { res, unit: u }
  }
  return null
}

export function findNextUnit(currentUnitId) {
  const tree = studyState.tree
  if (!tree) return null
  const flat = []
  for (const res of tree.resources ?? []) {
    for (const u of res.units ?? []) flat.push({ res, unit: u })
  }
  const idx = flat.findIndex((item) => item.unit.id === currentUnitId)
  if (idx < 0) return null
  for (let i = idx + 1; i < flat.length; i += 1) {
    if (Number(flat[i].unit.weight) > 0) return flat[i]
  }
  return null
}

export function syncNextButton() {
  const btn = $('lesNext')
  if (!btn) return
  const u = studyState.unit
  const next = u ? findNextUnit(u.id) : null
  btn.disabled = !next
  btn.title = next ? `下一节：${next.unit.title}` : '已经是最后一节'
}

export function goNextLesson() {
  const u = studyState.unit
  if (!u) return
  const next = findNextUnit(u.id)
  if (!next) { toast('已经是最后一节'); return }
  selectUnit(next.unit.id)
}

export function selectUnit(unitId) {
  const hit = findUnit(unitId)
  if (!hit) return
  studyState.open.add(hit.res.id)
  studyState.unit = { ...hit.unit, resourceId: hit.res.id }
  studyState.view = 'lesson'
  renderTree()
  document.querySelector(`#treeList .tunit[data-unit="${CSS.escape(String(unitId))}"]`)
    ?.scrollIntoView({ behavior: 'smooth', block: 'nearest' })
  const rightBody = document.querySelector('#panel-study .split > .pane:nth-child(2) > .body')
  if (rightBody) rightBody.scrollTop = 0
  openLesson()
}

export function lessonHost() { return $('lesBody') }

export function renderLesson(lesson) {
  $('lesEmpty').hidden = true
  $('lesWrap').hidden = false
  $('lesHead').textContent = lesson.title
  const pill = $('lesPill')
  pill.hidden = false
  const src = lesson.status === 'completed' ? '已学完' : (lesson.content ? '有讲义' : '未学')
  pill.textContent = `${lesson.weight} 档 · ${DEPTH_TEXT[lesson.depth] ?? '—'} · ${src}`
  pill.className = `pill${lesson.content ? ' ai-ok' : ' ai-off'}`

  const body = lessonHost()
  body.hidden = studyState.view !== 'lesson'
  $('lesOriginBox').hidden = studyState.view !== 'origin'
  if (studyState.view === 'origin') return

  if (!lesson.content) {
    body.innerHTML = '<p class="note" style="margin:0">还没有讲义：点「AI 自学」按权重生成，或点「原文」阅读并直接「出卡」。</p>'
    return
  }
  renderMarkdown(body, lesson.content, { subjectId: state.subjectId })
}

export async function openLesson() {
  const u = studyState.unit
  if (!u) return
  syncNextButton()
  $('lesEmpty').hidden = true
  $('lesWrap').hidden = false
  $('lesHead').textContent = u.title
  $('lesFeynOut').hidden = true
  $('lesQ').value = ''

  // 原文始终可看：直接指向金库里的单元 md
  const base = vaultUrl(state.subjectId, u.fileRelPath ?? '')
  const originBox = $('lesOriginBox')
  originBox.textContent = '读取原文…'
  try {
    const res = await fetch(base, { headers: { accept: 'text/markdown, text/plain' } })
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    const text = await res.text()
    renderMarkdown(originBox, text, { baseUrl: base, subjectId: state.subjectId })
  } catch (error) {
    originBox.textContent = `原文读取失败：${error.message}`
  }

  const lessonId = u.lesson?.id ?? ''
  if (!lessonId) {
    renderLesson({
      id: '', title: u.title, content: '', status: 'new', weight: u.weight,
      depth: u.depth, mastery: 0,
    })
    $('lesPill').textContent = `${u.weight} 档 · ${DEPTH_TEXT[u.depth] ?? '—'} · 尚未建课`
    $('lesPill').className = 'pill ai-off'
    return
  }
  try {
    const got = await api(`study/lesson?id=${encodeURIComponent(lessonId)}`)
    renderLesson(got.lesson)
  } catch (error) {
    toast(error.message, true)
  }
}

/** 建课：把当前阶段的非零权重单元落成 study_lessons。 */
export async function ensureCourse() {
  if (!state.subjectId) { toast('先选学科', true); return }
  $('treeEnsure').disabled = true
  stLog('正在按权重建课…')
  try {
    const res = await api('study/course/ensure', {
      method: 'POST',
      body: { subjectId: state.subjectId, phase: studyState.phase },
    })
    if (!res.ok) { stLog(`✘ ${res.reason}`); toast(res.reason, true); return }
    const skipped = Array.isArray(res.skipped) ? res.skipped.length : 0
    stLog(`✔ 课程 ${res.courseId}：${res.lessons} 节${skipped ? `，跳过 ${skipped} 个 0 档单元` : ''}`)
    await loadTree()
    if (studyState.unit) {
      const hit = findUnit(studyState.unit.id)
      if (hit) { studyState.unit = { ...hit.unit, resourceId: hit.res.id }; await openLesson() }
    }
  } catch (error) {
    stLog(`✘ ${error.message}`)
    toast(error.message, true)
  } finally {
    $('treeEnsure').disabled = false
  }
}

export async function teach(force) {
  const u = studyState.unit
  if (!u?.lesson?.id) { toast('先「生成课程」', true); return }
  if (studyState.busy) return
  studyState.busy = true
  $('lesTeach').disabled = true
  $('lesReTeach').disabled = true
  $('lesPill').textContent = '模型生成中…'
  $('lesPill').className = 'pill ai-off'
  try {
    const res = await api('study/teach', {
      method: 'POST',
      body: { lessonId: u.lesson.id, force: force === true },
    })
    if (!res.ok) { toast(res.reason, true); return }
    if (res.source === 'cache') toast('讲义已存在，用「重讲」可覆盖')
    else if (res.source === 'excerpt') toast('AI 不可用，已写入原文摘录讲义')
    else toast(`讲义已生成（${res.model}）`)
    studyState.view = 'lesson'
    renderLesson(res.lesson)
    await loadTree()
  } catch (error) {
    toast(error.message, true)
  } finally {
    studyState.busy = false
    $('lesTeach').disabled = false
    $('lesReTeach').disabled = false
  }
}

export async function askFurther() {
  const u = studyState.unit
  if (!u?.lesson?.id) { toast('先「生成课程」', true); return }
  const question = $('lesQ').value.trim()
  if (question === '') { toast('写个问题，或输入 ??? 接着讲', true); return }
  $('lesAsk').disabled = true
  $('lesAskHint').textContent = '模型思考中…'
  try {
    const res = await api('study/explain', {
      method: 'POST',
      body: { lessonId: u.lesson.id, question },
    })
    if (!res.ok) { toast(res.reason, true); return }
    $('lesQ').value = ''
    studyState.view = 'lesson'
    renderLesson(res.lesson)
    lessonHost().scrollTop = lessonHost().scrollHeight
  } catch (error) {
    toast(error.message, true)
  } finally {
    $('lesAsk').disabled = false
    $('lesAskHint').textContent = '讲义会追加「追讲」小节'
  }
}

export async function makeCards() {
  const u = studyState.unit
  if (!u?.lesson?.id) { toast('先「生成课程」', true); return }
  const source = studyState.view === 'origin' ? 'origin' : 'auto'
  $('lesCards').disabled = true
  toast(source === 'origin' ? '正在按原文出卡…' : '正在按权重出卡…')
  try {
    const res = await api('study/cards', { method: 'POST', body: { lessonId: u.lesson.id, source } })
    if (!res.ok) { toast(res.reason, true); return }
    const via = res.source === 'origin' ? '（按原文）' : '（按讲义）'
    const extra = res.duplicates ? `，跳过重复 ${res.duplicates}` : ''
    toast(`写入 ${res.written} 张待审卡${via}${extra}${res.inBand ? '' : '（张数超出权重区间）'}`)
    await loadTree()
    await loadDashboard().catch(() => {})
  } catch (error) {
    toast(error.message, true)
  } finally {
    $('lesCards').disabled = false
  }
}

export async function addManual() {
  const u = studyState.unit
  const front = $('manFront').value.trim()
  const back = $('manBack').value.trim()
  if (front === '' || back === '') { toast('正面与背面都要填', true); return }
  try {
    const res = await api('study/card', {
      method: 'POST',
      body: {
        subjectId: state.subjectId,
        unitId: u?.id ?? '',
        lessonId: u?.lesson?.id ?? '',
        front, back,
      },
    })
    if (!res.ok) { toast(res.reason ?? '写入失败', true); return }
    $('manFront').value = ''
    $('manBack').value = ''
    toast('已加入审核队列')
    await loadTree()
    await loadDashboard().catch(() => {})
  } catch (error) { toast(error.message, true) }
}

export async function gradeFeyn() {
  const u = studyState.unit
  if (!u?.lesson?.id) { toast('先「生成课程」', true); return }
  const note = $('lesNote').value.trim()
  if (note.length < 10) { toast('至少写两句，太短评不出漏洞', true); return }
  $('lesFeyn').disabled = true
  try {
    const res = await api('study/feynman', {
      method: 'POST',
      body: { lessonId: u.lesson.id, note, selfLevel: Number($('lesSelf').value) },
    })
    if (!res.ok) { toast(res.reason, true); return }
    const out = $('lesFeynOut')
    out.hidden = false
    const gaps = (res.gaps ?? []).map((g) => `<li>${esc(g)}</li>`).join('')
    out.innerHTML = `
      <div class="lv">${res.mode === 'ai' ? `AI 评分 ${res.level}/5` : `自评 ${res.level}/5`} · ${esc(FE_TEXT[res.level] ?? '')}</div>
      ${res.verdict ? `<p style="margin:6px 0">${esc(res.verdict)}</p>` : ''}
      ${gaps ? `<div class="note">漏洞</div><ul>${gaps}</ul>` : ''}
      ${res.next ? `<div class="note">下一步：${esc(res.next)}</div>` : ''}`
    await loadTree()
  } catch (error) {
    toast(error.message, true)
  } finally {
    $('lesFeyn').disabled = false
  }
}

export async function markDone() {
  const u = studyState.unit
  if (!u?.lesson?.id) { toast('先「生成课程」', true); return }
  try {
    const res = await api('study/lesson/complete', { method: 'POST', body: { lessonId: u.lesson.id } })
    if (!res.ok) { toast(res.reason ?? '标记失败', true); return }
    toast('已标记学完')
    await loadTree()
    const hit = findUnit(u.id)
    if (hit) studyState.unit = { ...hit.unit, resourceId: hit.res.id }
    await openLesson()
    await loadDashboard().catch(() => {})
  } catch (error) { toast(error.message, true) }
}


/* ── 自学分段工具条：默认全收起；点标签展开，再点同一标签或「收起」全隐藏 ── */
export let lesTool = ''
export const LES_TOOLS = [['ask', 'toolAsk'], ['feyn', 'toolFeyn'], ['man', 'toolMan']]

export function setLesTool(name) {
  const want = String(name || '') === 'none' ? '' : String(name || '')
  const next = want === lesTool ? '' : want
  lesTool = next
  const tabs = $('lesToolTabs')
  if (tabs) {
    for (const btn of tabs.querySelectorAll('button[data-tool]')) {
      const on = btn.dataset.tool === 'none' ? next === '' : btn.dataset.tool === next
      btn.setAttribute('aria-pressed', String(on))
      btn.classList.toggle('active', on && btn.dataset.tool !== 'none')
    }
  }
  for (const [key, id] of LES_TOOLS) {
    const box = $(id)
    if (box) box.hidden = next !== key
  }
  const hide = $('lesToolsHide')
  if (hide) hide.hidden = next === ''
  if (next === 'ask') $('lesQ')?.focus()
}



/** 面板挂载后接线。 */
export function wire() {

  $('cmCancel').addEventListener('click', () => closeConflict(null))

  $('cmOk').addEventListener('click', () => {
    const picked = document.querySelector('input[name="cmAction"]:checked')?.value ?? 'canonical'
    closeConflict(picked)
  })

  $('syPhase').addEventListener('change', (event) => {
    syState.phase = event.target.value
    syState.unitIndex = null
    syState.limit = 200
    syLog('')
    loadSyllabus().catch((e) => toast(e.message, true))
  })

  $('syConfigToggle').addEventListener('click', () => {
    const box = $('syConfig')
    const show = box.hidden
    box.hidden = !show
    $('syConfigToggle').setAttribute('aria-expanded', String(show))
    $('syConfigToggle').textContent = show ? '提取设置 ▴' : '提取设置 ▾'
    if (show) loadSources().catch((e) => toast(e.message, true))
  })

  $('sySources').addEventListener('change', (event) => {
    const box = event.target.closest('input[data-src]')
    if (!box) return
    if (box.checked) syState.selected.add(box.dataset.src)
    else syState.selected.delete(box.dataset.src)
  })

  $('syMissToggle').addEventListener('click', () => {
    const list = $('syMissList')
    list.hidden = !list.hidden
    const total = Number(syState.coverage?.missingTotal ?? (syState.coverage?.missing ?? []).length)
    $('syMissToggle').textContent = `${list.hidden ? '未覆盖' : '收起'} ${total} 个 ${list.hidden ? '▾' : '▴'}`
  })

  $('syMissList').addEventListener('click', (event) => {
    const fill = event.target.closest('button[data-fill]')
    if (fill) { fillMissing([{ name: fill.dataset.name, unitId: fill.dataset.fill }]).catch((e) => toast(e.message, true)); return }
    const li = event.target.closest('li[data-unit]')
    if (li) openUnitSource(li.dataset.unit).catch((e) => toast(e.message, true))
  })

  $('syMissFill').addEventListener('click', () => {
    const items = (syState.coverage?.missing ?? []).map((u) => ({ name: u.title ?? u.unitId, unitId: u.unitId }))
    fillMissing(items).catch((e) => toast(e.message, true))
  })

  $('syExtract').addEventListener('click', () => runExtract())

  $('syDraft').addEventListener('click', () => runDraft())

  $('syClear').addEventListener('click', () => clearPhase())

  $('syAdd').addEventListener('click', () => addTopic())

  $('syNewTopic').addEventListener('keydown', (event) => { if (event.key === 'Enter') addTopic() })

  $('syList').addEventListener('click', (event) => {
    const star = event.target.closest('button[data-w]')
    if (star) {
      setWeight(star.dataset.topic, Number(star.dataset.w), star.dataset.id)
      return
    }
    const lock = event.target.closest('button[data-lock]')
    if (lock) { toggleLock(lock.closest('.wrow').dataset.id); return }
    const why = event.target.closest('button[data-why]')
    if (why) {
      const box = why.closest('.wrow').querySelector('.why')
      if (box) box.hidden = !box.hidden
      return
    }
    const open = event.target.closest('button[data-open]')
    if (open) { openUnitSource(open.dataset.unit).catch((e) => toast(e.message, true)); return }
    const del = event.target.closest('button[data-del]')
    if (del) {
      api('ai/weights/delete', { method: 'POST', body: { id: del.dataset.del } })
        .then(() => loadSyllabus())
        .catch((e) => toast(e.message, true))
    }
  })

  $('syFilter').addEventListener('input', (event) => {
    syState.filter = event.target.value
    syState.limit = 200
    renderWeights()
  })

  $('syMore').addEventListener('click', () => {
    syState.limit += 200
    renderWeights()
  })

  $('syDiffList').addEventListener('change', (event) => {
    const box = event.target.closest('input[data-i]')
    if (!box) return
    const i = Number(box.dataset.i)
    if (box.checked) syState.chosen.add(i)
    else syState.chosen.delete(i)
    $('syDiffApply').textContent = `确认应用（${syState.chosen.size} 项）`
  })

  $('syDiffApply').addEventListener('click', () => applyDiff())

  $('syDiffCancel').addEventListener('click', () => closeDiff())

  $('syDiffModal').addEventListener('click', (event) => {
    if (event.target === $('syDiffModal')) closeDiff()
  })

  $('treeReload').addEventListener('click', () => { stLog(''); loadTree().catch((e) => toast(e.message, true)) })

  $('treeToggleAll')?.addEventListener('click', () => {
    const resList = studyState.tree?.resources ?? []
    if (resList.length === 0) return
    const allOpen = resList.every((r) => studyState.open.has(r.id))
    if (allOpen) studyState.open.clear()
    else for (const r of resList) studyState.open.add(r.id)
    renderTree()
  })

  $('treeEnsure').addEventListener('click', () => ensureCourse())

  $('treePhase').addEventListener('change', (event) => {
    studyState.phase = event.target.value
    stLog('')
    loadTree().catch((e) => toast(e.message, true))
  })

  $('treeList').addEventListener('click', (event) => {
    const toggle = event.target.closest('[data-toggle]')
    if (toggle) {
      const id = toggle.dataset.toggle
      if (studyState.open.has(id)) studyState.open.delete(id)
      else studyState.open.add(id)
      renderTree()
      return
    }
    const unit = event.target.closest('[data-unit]')
    if (unit) selectUnit(unit.dataset.unit)
  })

  $('lesOrigin').addEventListener('click', () => {
    studyState.view = studyState.view === 'origin' ? 'lesson' : 'origin'
    if (studyState.unit) openLesson()
  })

  $('lesTeach').addEventListener('click', () => teach(false))

  $('lesReTeach').addEventListener('click', () => teach(true))

  $('lesCards').addEventListener('click', () => makeCards())

  $('lesAsk').addEventListener('click', () => askFurther())

  $('lesDone').addEventListener('click', () => markDone())

  $('lesNext')?.addEventListener('click', () => goNextLesson())

  $('lesFeyn').addEventListener('click', () => gradeFeyn())

  $('manAdd').addEventListener('click', () => addManual())

  document.addEventListener('click', (event) => {
    const btn = event.target.closest?.('#lesToolTabs button[data-tool]')
    if (btn) setLesTool(btn.dataset.tool)
  })

  $('backupNow').addEventListener('click', async () => {
    try {
      const out = await api('backup/now', { method: 'POST', body: {} })
      toast(out.created ? `已备份：${out.file.split(/[\\/]/).pop()}` : '今天已有一份备份，未重复生成')
      await loadBackups()
    } catch (error) {
      toast(String(error.message ?? error), true)
    }
  })

  $('refreshBackups').addEventListener('click', () => {
    loadBackups().catch((error) => toast(String(error.message ?? error), true))
  })

  $('impGo').addEventListener('click', () => runImport())
  $('resArchived').addEventListener('change', () => loadResources().catch((e) => toast(e.message, true)))
  $('unitRepair').addEventListener('click', async () => {
    try {
      const dry = await api('vault/repair', { method: 'POST', body: { dryRun: true } })
      if (dry.broken === 0) { toast('没有断链'); return }
      const ok = await uiConfirm({
        title: '修复断链',
        message: `发现 ${dry.broken} 个断链，其中 ${dry.fixable} 个可按内容哈希修复。`,
        confirmText: '开始修复',
      })
      if (!ok) return
      const real = await api('vault/repair', { method: 'POST', body: { dryRun: false } })
      toast(`已修复 ${real.repaired} 个指针${real.remaining ? `，仍有 ${real.remaining} 个无解` : ''}`)
      if (state_docs.current) await selectResource(state_docs.current)
    } catch (error) { toast(error.message, true) }
  })

  // 拖拽只取路径：浏览器不给绝对路径，所以把文件名填进标题、提示手填目录
  const drop = $('impDrop')
  for (const evt of ['dragenter', 'dragover']) {
    drop.addEventListener(evt, (e) => { e.preventDefault(); drop.classList.add('hot') })
  }
  for (const evt of ['dragleave', 'drop']) {
    drop.addEventListener(evt, () => drop.classList.remove('hot'))
  }
  drop.addEventListener('drop', (event) => {
    event.preventDefault()
    const file = event.dataTransfer?.files?.[0]
    if (!file) return
    if (!$('impTitle').value.trim()) $('impTitle').value = file.name.replace(/\.[^.]+$/, '')
    toast('浏览器只给文件名：请在「源文件路径」填绝对路径后再导入')
  })
}
