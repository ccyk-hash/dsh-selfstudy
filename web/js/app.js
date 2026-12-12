import { api } from './api.js'
import { $, esc, state, toast, pct, humanBytes, dueText } from './state.js'
import { drawSmiles, renderRich } from './render.js'
import { renderMarkdown } from './md-render.js'
import { vaultUrl } from './urls.js'
import { mountPanels } from './panels/index.js'

// 面板模板先注入，后面的 `$('panel-…')` 才有元素可取。
mountPanels(document.getElementById('view'))
/* ── subjects ──────────────────────────────────────────── */
async function loadSubjects() {
  const data = await api('subjects')
  state.subjects = data.subjects
  const sel = $('subjectSel')
  sel.textContent = ''
  for (const s of state.subjects) {
    const opt = document.createElement('option')
    opt.value = s.id
    opt.textContent = `${s.name}（${s.total}）`
    sel.appendChild(opt)
  }
  if (!state.subjects.some((s) => s.id === state.subjectId)) {
    state.subjectId = state.subjects[0]?.id ?? ''
  }
  sel.value = state.subjectId
  const current = state.subjects.find((s) => s.id === state.subjectId)
  state.phase = current?.phase ?? 'normal'
  $('phaseSel').value = state.phase
  $('streakChip').textContent = `连续 ${data.streak} 天`
  $('streakChip').className = `chip${data.streak > 0 ? '' : ' warn'}`
  $('archiveBtn').disabled = !state.subjectId
}

async function loadDashboard() {
  if (!state.subjectId) return
  const dash = await api(`dashboard?subject=${encodeURIComponent(state.subjectId)}`)
  state.dash = dash
  $('tabAuditCount').textContent = String(dash.pending)
  $('tabReviewCount').textContent = String(dash.due)

  const stats = [
    { k: '待复习', v: dash.due, hl: dash.due > 0 },
    { k: '待审核', v: dash.pending, hl: dash.pending > 0 },
    { k: `掌握率 S≥${dash.masteryThresholdDays}d`, v: pct(dash.masteryRate), sub: `${dash.mastered}/${dash.approved}` },
    { k: '自学完成度', v: pct(dash.selfStudyRate), sub: dash.lessonTotal ? `${dash.lessonDone}/${dash.lessonTotal}` : '待 M2' },
    { k: '错题数', v: dash.mistakes },
    { k: '今日已复习', v: dash.reviewedToday },
  ]
  $('statGrid').innerHTML = stats.map((s) => `
    <div class="stat${s.hl ? ' hl' : ''}">
      <div class="k">${esc(s.k)}</div>
      <div class="v">${esc(s.v)}${s.sub ? ` <small>${esc(s.sub)}</small>` : ''}</div>
    </div>`).join('')

  $('todayNote').textContent = dash.lessonTotal === 0
    ? '「自学完成度」依赖 M2 的课程与课时表，当前学科尚无课时，因此显示为 —，不是 0%。'
    : `课时完成 ${dash.lessonDone}/${dash.lessonTotal}。`

  $('auditHint').textContent = dash.pending > 0
    ? `本科还有 ${dash.pending} 张卡待审核；审核通过后才会进入复习队列。`
    : '本科没有待审核的卡片。'
  $('reviewHint').textContent = dash.due > 0
    ? `本科有 ${dash.due} 张卡到期。`
    : '本科当前没有到期的卡片。'
  $('goAudit').disabled = dash.pending === 0
  $('goReview').disabled = dash.due === 0
  $('startAudit').disabled = dash.pending === 0
  $('startReview').disabled = dash.due === 0

  // 阶段策略横幅：冲刺阶段（final）用 0.95 保持率，队列按考纲权重排序/过滤。
  const banner = $('phaseBanner')
  const parts = []
  if (dash.retention != null && dash.phase !== 'normal') {
    parts.push(`阶段 <b>${esc(dash.phase)}</b>：记忆保持率目标 ${pct(dash.retention)}（normal 为 ${pct(0.9)}）`)
  }
  // `phaseNotice` 已经覆盖「没录权重 → 退化全量」这类说明，这里不再重复拼一遍。
  if (dash.weighted) {
    parts.push(`考纲权重已生效（${dash.weightRows} 条），仅复习 weight&gt;0 的单元，权重高的先到期`)
  }
  if (dash.phaseNotice) parts.push(esc(dash.phaseNotice))
  if (dash.weightsEmpty) {
    parts.push('尚未录入考纲权重（默认按权重 2 计） · <a href="#" id="goSyllabusLink">去录考纲</a>')
  }
  banner.hidden = parts.length === 0
  banner.innerHTML = parts.join('　·　')
  const goSyl = $('goSyllabusLink')
  if (goSyl) {
    goSyl.addEventListener('click', (e) => {
      e.preventDefault()
      switchTab('syllabus')
    })
  }
}

async function loadBackups() {
  const data = await api('backups')
  const rows = data.backups ?? []
  $('backupInfo').textContent = rows.length === 0
    ? `备份目录 ${data.dir} 里还没有备份。`
    : `保留最近 ${data.keep} 份，当前 ${rows.length} 份：${data.dir}`
  $('backupWrap').hidden = rows.length === 0
  $('backupRows').innerHTML = rows.map((b) => `
    <tr><td>${esc(b.stamp.slice(0, 4))}-${esc(b.stamp.slice(4, 6))}-${esc(b.stamp.slice(6, 8))}</td>
        <td class="mono">${esc(b.name)}</td>
        <td>${esc(humanBytes(b.bytes))}</td></tr>`).join('')
}

/* ── 数据逃生舱（M4.3）────────────────────────────────── */

/**
 * 导出范围下拉：先「全部学科」，再逐科列出。只在科目变化时重建，
 * 避免每次刷新都把用户刚选的范围打回全部。
 */
function fillExportScope() {
  const sel = $('expScope')
  const keep = sel.value
  sel.textContent = ''
  const all = document.createElement('option')
  all.value = ''
  all.textContent = '全部学科'
  sel.appendChild(all)
  for (const s of state.subjects) {
    const opt = document.createElement('option')
    opt.value = s.id
    opt.textContent = `${s.name}（${s.total}）`
    sel.appendChild(opt)
  }
  sel.value = keep
}

async function loadExportPanel() {
  fillExportScope()
  try {
    const data = await api('export/status')
    const parts = data.bySubject
      .filter((r) => r.n > 0)
      .map((r) => {
        const name = state.subjects.find((s) => s.id === r.id)?.name ?? r.id
        return `${name} ${r.n}`
      })
    $('expInfo').textContent = data.total === 0
      ? '题库为空，导出的文件只有表头。'
      : `共 ${data.total} 张卡可导出：${parts.join(' · ')}`
  } catch (error) {
    $('expInfo').textContent = `读取导出概况失败：${error.message ?? error}`
  }
}

/**
 * 触发一次下载。
 *
 * 用 `<a download>` 而不是 `fetch` + Blob：二进制（APKG）走 Blob 需要
 * 额外一次内存拷贝，而浏览器原生下载会直接落盘，还会把服务端给的
 * `content-disposition` 文件名带过来。
 */
function doExport(format) {
  const base = API.replace(/\/api\/?$/, '')
  const qs = new URLSearchParams({ format })
  const subject = $('expScope').value
  if (subject) qs.set('subject', subject)
  const a = document.createElement('a')
  a.href = `${base}/api/export?${qs.toString()}`
  a.download = ''
  document.body.appendChild(a)
  a.click()
  a.remove()
  toast(`已开始导出 ${format.toUpperCase()}`)
}

let lastAuditGroups = { byChap: [], bySrc: [], pending: 0 }

function renderAuditGroupOptions() {
  const by = $('auditGroupBy').value === 'src' ? 'bySrc' : 'byChap'
  const list = lastAuditGroups[by] ?? []
  $('auditBatchBar').hidden = list.length === 0
  $('auditGroupValue').innerHTML = list.map((g) => {
    const label = g.value === '.' ? '未分章' : (g.value || '（空）')
    return `<option value="${esc(g.value)}">${esc(label)}（${g.count} 张）</option>`
  }).join('')
  $('auditBatchInfo').textContent = list.length
    ? `共 ${lastAuditGroups.pending} 张待审，可按组整批通过（事后可在题库退回待审）`
    : ''
}

async function batchApproveAudit() {
  if (!state.subjectId) return
  const groupBy = $('auditGroupBy').value === 'src' ? 'src' : 'chap'
  const value = $('auditGroupValue').value
  if (value === undefined) return
  const res = await api('audit/by-group', {
    method: 'POST',
    body: { subjectId: state.subjectId, groupBy, value, action: 'approve' },
  })
  toast(`已整批通过 ${res.updated ?? 0} 张`)
  await refreshAll()
}

async function loadPreviews() {
  if (!state.subjectId) return
  const [audit, review, groups] = await Promise.all([
    api(`audit-queue?subject=${encodeURIComponent(state.subjectId)}&limit=8`),
    api(`review-queue?subject=${encodeURIComponent(state.subjectId)}&limit=8`),
    api(`audit-groups?subject=${encodeURIComponent(state.subjectId)}`).catch(() => ({ byChap: [], bySrc: [], pending: 0 })),
  ])
  lastAuditGroups = groups ?? { byChap: [], bySrc: [], pending: 0 }
  renderAuditGroupOptions()
  $('auditPreview').innerHTML = audit.cards.length
    ? audit.cards.map((c) => `
        <tr><td>${esc(c.front)}</td><td>${esc(c.back)}</td><td class="mono">${esc(c.chap)}</td></tr>`).join('')
    : '<tr><td colspan="3" class="note">没有待审核卡片</td></tr>'
  $('reviewPreview').innerHTML = review.cards.length
    ? review.cards.map((c) => `
        <tr><td>${esc(c.front)}</td><td>${esc(c.back)}</td><td class="mono">${esc(dueText(c.due))}</td></tr>`).join('')
    : '<tr><td colspan="3" class="note">没有到期卡片</td></tr>'
}

/* ── 卡片编辑器（题库双向写） ──────────────────────────── */

/**
 * `ce.editing` 为 `''` 时是新建，否则是被编辑卡片的 id。
 * 编辑时正/背面直接覆盖；FSRS 字段（s/d/due…）一律不出现，避免误改记忆状态。
 */
const ce = { editing: '' }

function openCardEditor(card) {
  ce.editing = card?.id ?? ''
  $('ceTitle').textContent = ce.editing ? '编辑卡片' : '新建卡片'
  $('ceSub').textContent = ce.editing
    ? `卡片 ${ce.editing}　·　只改文字内容，复习进度（S/D/到期）不受影响。`
    : '正面写问题，背面写答案。公式用 $…$，结构式用 SMILES 代码块。'
  $('ceFront').value = card?.front ?? ''
  $('ceBack').value = card?.back ?? ''
  $('ceChap').value = card?.chap ?? ''
  $('ceKind').value = card?.kind && ['qa', 'cloze', 'mech', 'struct'].includes(card.kind) ? card.kind : 'qa'
  $('ceDiff').value = ['1', '2', '3'].includes(String(card?.difficulty ?? '')) ? String(card.difficulty) : '2'
  $('ceAuditRow').hidden = !ce.editing
  $('ceResetAudit').checked = true
  $('cardModal').hidden = false
  setTimeout(() => $('ceFront').focus(), 0)
}

function closeCardEditor() {
  $('cardModal').hidden = true
  ce.editing = ''
}

async function saveCardEditor() {
  const front = $('ceFront').value.trim()
  const back = $('ceBack').value.trim()
  if (front === '' || back === '') { toast('正面与背面都要填', true); return }
  const payload = {
    subjectId: state.subjectId,
    front, back,
    chap: $('ceChap').value.trim(),
    kind: $('ceKind').value,
    difficulty: $('ceDiff').value,
  }
  try {
    if (ce.editing) {
      await api('card/update', {
        method: 'POST',
        body: { cardId: ce.editing, ...payload, resetAudit: $('ceResetAudit').checked },
      })
      // 正面可能被改掉；筛选词若还指着旧文字，这张卡会从眼前消失。
      if (state.cards.q !== '' && !front.includes(state.cards.q)) {
        state.cards.q = front
        $('cardSearch').value = front
      }
      toast('已保存修改')
    } else {
      await api('card/new', { method: 'POST', body: payload })
      // 新卡按 id 排在列表末尾，一页 50 张时学生根本看不到自己刚建的那张。
      // 直接把筛选条件换成这张卡，落点是「我建的东西现在在眼前」。
      state.cards.q = front
      state.cards.offset = 0
      $('cardSearch').value = front
      toast('已新建卡片，进入待审核（列表已筛到这张）')
    }
    closeCardEditor()
    await loadCardList()
    await loadDashboard().catch(() => {})
  } catch (error) { toast(String(error.message ?? error), true) }
}

async function deleteCardRow(cardId) {
  const ok = window.confirm(`删除卡片 ${cardId}？\n\n复习日志里指向它的记录会一并删除，且不可恢复。`)
  if (!ok) return
  try {
    await api('card/delete', { method: 'POST', body: { cardId } })
    toast('已删除')
    await loadCardList()
    // 删掉的可能正是筛选命中的唯一一张：列表空着而搜索框还留着词，
    // 会让人以为「整科都没卡了」。空结果时把筛选退回全量。
    if (state.cards.total === 0 && state.cards.q !== '') {
      state.cards.q = ''
      $('cardSearch').value = ''
      await loadCardList()
    }
    await loadDashboard().catch(() => {})
  } catch (error) { toast(String(error.message ?? error), true) }
}

async function loadCardList() {
  if (!state.subjectId) return
  const params = new URLSearchParams({
    subject: state.subjectId,
    limit: String(state.cards.limit),
    offset: String(state.cards.offset),
  })
  if (state.cards.q) params.set('q', state.cards.q)
  if (state.cards.audit) params.set('audit', state.cards.audit)
  const data = await api(`cards?${params}`)
  state.cards.total = data.total
  state.cardList = data.cards
  $('cardRows').innerHTML = data.cards.length
    ? data.cards.map((c) => `
        <tr>
          <td>${esc(c.front)}</td>
          <td>${esc(c.back)}</td>
          <td><span class="pill ${esc(c.audit)}">${esc(c.audit)}</span></td>
          <td class="mono">${Number(c.s).toFixed(1)}</td>
          <td>
            <button class="mini" data-card-edit="${esc(c.id)}">编辑</button>
            <button class="mini danger" data-card-del="${esc(c.id)}">删除</button>
          </td>
        </tr>`).join('')
    : '<tr><td colspan="5" class="note">没有匹配的卡片</td></tr>'
  const from = data.total === 0 ? 0 : state.cards.offset + 1
  const to = Math.min(state.cards.offset + data.cards.length, data.total)
  $('cardCount').textContent = `共 ${data.total} 张`
  $('pageInfo').textContent = `${from}–${to} / ${data.total}`
  $('prevPage').disabled = state.cards.offset === 0
  $('nextPage').disabled = state.cards.offset + state.cards.limit >= data.total
}

/* ── 资料：金库浏览 / 单元阅读 / 导入 ──────────────────── */

/** 章归属下拉：`ch01..ch30` + 绪论/附录/跨章；选完立刻写 `manual` 真源。 */
const CHAPTER_OPTIONS = [
  { value: '', label: '未指定' },
  { value: 'ch00', label: '绪论' },
  ...Array.from({ length: 30 }, (_, i) => ({ value: `ch${String(i + 1).padStart(2, '0')}`, label: `第 ${i + 1} 章` })),
  { value: 'appendix', label: '附录' },
  { value: 'multi', label: '跨章综合（不归单章）' },
]

function mountChapterHint() {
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
        if (!window.confirm(`本地匹配出 ${hits.length} 份可归章：\n${lines}\n\n写入为「自动」，人工指定永不被覆盖。`)) return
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

const state_docs = { resources: [], current: null, units: [] }
const ROLE_LABEL = { textbook: '教材', slides: '课件', notes: '笔记', exam_sample: '样卷' }

async function loadResources() {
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

async function selectResource(resource) {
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

async function openUnit(resource, unit) {
  const url = vaultUrl(resource.subjectId, unit.fileRelPath)
  const res = await fetch(url)
  if (!res.ok) { toast(`单元读取失败 HTTP ${res.status}`, true); return }
  const text = await res.text()
  const base = vaultUrl(resource.subjectId, unit.fileRelPath.replace(/[^/]+$/, ''))
  const reader = $('unitReader')
  reader.hidden = false
  renderMarkdown(reader, text, { baseUrl: base, subjectId: resource.subjectId })
  reader.scrollTop = 0
}

/* 冲突弹窗：planImport 报 conflict 时由用户选 canonical / supplement / skip */
let conflictResolve = null
const CONFLICT_TEXT = {
  canonical: { t: '设为当前版本', d: '旧版本转为 archived，金库只以新版为准。' },
  supplement: { t: '作为补充并存', d: '保留当前版本，新文件登记为 supplement。' },
  skip: { t: '跳过', d: '不导入，磁盘与数据库都不动。' },
}

function askConflict(plan) {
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

function closeConflict(action) {
  $('conflictModal').hidden = true
  const resolve = conflictResolve
  conflictResolve = null
  resolve?.(action)
}

$('cmCancel').addEventListener('click', () => closeConflict(null))
$('cmOk').addEventListener('click', () => {
  const picked = document.querySelector('input[name="cmAction"]:checked')?.value ?? 'canonical'
  closeConflict(picked)
})

function impLog(message) {
  $('impLog').textContent = message
}

async function runImport() {
  const sourcePath = $('impPath').value.trim()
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

    impLog(`导入中…（扫描版 40 页约 3–4 分钟，请勿关闭页面）`)
    const done = await api('import/commit', {
      method: 'POST',
      body: { subjectId: state.subjectId, docRole, sourcePath, title, pageOffset, onConflict },
    })
    const sum = done.summary ?? done
    impLog(`✔ 完成：v${sum.version} · ${sum.units} 单元 · ${sum.images} 裁图 · ${(sum.elapsedMs / 1000).toFixed(1)}s`)
    toast('导入完成')
    state_docs.current = null
    await loadResources()
  } catch (error) {
    impLog(`✘ ${error.message}`)
    toast(error.message, true)
  } finally {
    $('impGo').disabled = false
  }
}

/* ── stats：纯 SVG 图表（M4.1） ────────────────────────── */
// 图表不引第三方库：这个页面要能在离线宿主里跑，多一个 CDN 就多一个
// 断网即白屏的理由。四张图都按 viewBox 缩放，容器换宽度时不用重算。
const SVG_NS = 'http://www.w3.org/2000/svg'
const CHART_W = 320
const CHART_H = 150

function svgEl(name, attrs = {}) {
  const el = document.createElementNS(SVG_NS, name)
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v))
  return el
}

/** 建一张空图：`viewBox` 固定、宽度撑满容器，高度由 CSS 决定。 */
function newChart(host, label) {
  host.textContent = ''
  const svg = svgEl('svg', {
    viewBox: `0 0 ${CHART_W} ${CHART_H}`,
    preserveAspectRatio: 'none',
    role: 'img',
    'aria-label': label,
  })
  host.appendChild(svg)
  return svg
}

function chartEmpty(host, message) {
  host.textContent = ''
  const p = document.createElement('div')
  p.className = 'chartempty'
  p.textContent = message
  host.appendChild(p)
}

/**
 * 折线 + 面积：复习趋势。
 *
 * 横轴按点数均分而不是按日期刻度——14 个点是连续日期，均分即等比，
 * 少一层日期运算就少一处时区错。
 */
function drawTrend(host, trend) {
  const points = trend.points ?? []
  if (points.length === 0) return chartEmpty(host, '还没有复习记录')
  // 全 0 的折线贴在底线上，看着像画坏了；直接说「这 14 天没有复习」更清楚。
  if (!Number(trend.total ?? 0)) return chartEmpty(host, `近 ${trend.days} 天还没有复习记录`)
  const svg = newChart(host, `近 ${trend.days} 天复习趋势`)
  const padL = 6
  const padR = 6
  const padT = 10
  const padB = 16
  const w = CHART_W - padL - padR
  const h = CHART_H - padT - padB
  const max = Math.max(1, Number(trend.max ?? 0))

  // 基线
  svg.appendChild(svgEl('line', {
    x1: padL, y1: padT + h, x2: padL + w, y2: padT + h,
    stroke: 'currentColor', 'stroke-opacity': '0.18', 'stroke-width': '1',
    'vector-effect': 'non-scaling-stroke',
  }))

  const xOf = (i) => (points.length === 1 ? padL + w / 2 : padL + (w * i) / (points.length - 1))
  const yOf = (v) => padT + h - (h * Number(v ?? 0)) / max

  const line = points.map((p, i) => `${i === 0 ? 'M' : 'L'}${xOf(i).toFixed(2)},${yOf(p.count).toFixed(2)}`).join(' ')
  const area = `${line} L${xOf(points.length - 1).toFixed(2)},${padT + h} L${xOf(0).toFixed(2)},${padT + h} Z`
  svg.appendChild(svgEl('path', { d: area, fill: 'var(--accent)', 'fill-opacity': '0.14' }))
  svg.appendChild(svgEl('path', {
    d: line, fill: 'none', stroke: 'var(--accent)', 'stroke-width': '1.6',
    'vector-effect': 'non-scaling-stroke', 'stroke-linejoin': 'round', 'stroke-linecap': 'round',
  }))

  // 失误点（grade=1）用空心圆单独标出来：复习量涨但全在忘是坏信号。
  points.forEach((p, i) => {
    if (!p.lapsed) return
    svg.appendChild(svgEl('circle', {
      cx: xOf(i).toFixed(2), cy: yOf(p.count).toFixed(2), r: '2.6',
      fill: 'var(--bg)', stroke: 'var(--danger)', 'stroke-width': '1.4',
    }))
  })

  // 末点实心，方便一眼看出「今天」
  const last = points[points.length - 1]
  svg.appendChild(svgEl('circle', {
    cx: xOf(points.length - 1).toFixed(2), cy: yOf(last.count).toFixed(2), r: '2.4',
    fill: 'var(--accent)',
  }))
  return svg
}

/** 环形图：审核构成。用 `stroke-dasharray` 画弧，避免手算 path。 */
function drawDonut(host, mix) {
  const slices = (mix.slices ?? []).filter((s) => s.value > 0)
  if (slices.length === 0) return chartEmpty(host, '还没有卡片')
  const svg = newChart(host, '审核构成环形图')
  const cx = CHART_W / 2
  const cy = CHART_H / 2
  const r = Math.min(CHART_W, CHART_H) / 2 - 12
  const circ = 2 * Math.PI * r
  const total = slices.reduce((s, x) => s + x.value, 0)
  const colors = { pending: 'var(--warn)', ok: 'var(--accent)', rejected: 'var(--danger)' }

  // 底环：让「缺口」也有颜色，不然总和大片留白像画错了
  svg.appendChild(svgEl('circle', {
    cx, cy, r, fill: 'none', stroke: 'currentColor', 'stroke-opacity': '0.10', 'stroke-width': '14',
  }))

  let offset = 0
  for (const s of slices) {
    const len = (circ * s.value) / total
    svg.appendChild(svgEl('circle', {
      cx, cy, r, fill: 'none',
      stroke: colors[s.key] ?? 'var(--muted)',
      'stroke-width': '14',
      'stroke-dasharray': `${Math.max(0, len - 0.6).toFixed(2)} ${(circ - Math.max(0, len - 0.6)).toFixed(2)}`,
      'stroke-dashoffset': (-offset).toFixed(2),
      // 12 点方向起画
      transform: `rotate(-90 ${cx} ${cy})`,
    }))
    offset += len
  }
  const t1 = svgEl('text', {
    x: cx, y: cy - 2, 'text-anchor': 'middle', 'font-size': '18', 'font-weight': '650',
    fill: 'currentColor',
  })
  t1.textContent = String(total)
  svg.appendChild(t1)
  const t2 = svgEl('text', {
    x: cx, y: cy + 13, 'text-anchor': 'middle', 'font-size': '9', fill: 'currentColor',
    'fill-opacity': '0.55',
  })
  t2.textContent = '张卡片'
  svg.appendChild(t2)
  return svg
}

/** 纵向柱：掌握度分布。 */
function drawBars(host, buckets, label) {
  const list = buckets ?? []
  const max = Math.max(1, ...list.map((b) => Number(b.value ?? 0)))
  if (list.every((b) => !b.value)) return chartEmpty(host, '还没有已通过审核的卡片')
  const svg = newChart(host, label)
  const padB = 22
  const padT = 8
  const h = CHART_H - padB - padT
  const slot = CHART_W / list.length
  const bw = Math.min(34, slot * 0.56)

  list.forEach((b, i) => {
    const v = Number(b.value ?? 0)
    const bh = (h * v) / max
    const x = slot * i + (slot - bw) / 2
    const y = padT + h - bh
    svg.appendChild(svgEl('rect', {
      x: x.toFixed(2), y: y.toFixed(2), width: bw.toFixed(2), height: Math.max(bh, v > 0 ? 1.5 : 0).toFixed(2),
      rx: '3',
      fill: b.key === 's99' ? 'var(--ok)' : 'var(--accent)',
      'fill-opacity': b.key === 's99' ? '0.85' : '0.55',
    }))
    if (v > 0) {
      const tv = svgEl('text', {
        x: (slot * i + slot / 2).toFixed(2), y: (y - 3).toFixed(2),
        'text-anchor': 'middle', 'font-size': '9', fill: 'currentColor', 'fill-opacity': '0.75',
      })
      tv.textContent = String(v)
      svg.appendChild(tv)
    }
    const tl = svgEl('text', {
      x: (slot * i + slot / 2).toFixed(2), y: CHART_H - 8,
      'text-anchor': 'middle', 'font-size': '8.5', fill: 'currentColor', 'fill-opacity': '0.6',
    })
    tl.textContent = b.label
    svg.appendChild(tl)
  })
  return svg
}

/**
 * 横向分组条：学科对比 / 章节错题 / 错题类型 / 权重分布。
 *
 * 一个函数盖三种图，是因为它们结构相同（标签 + 一到两条数值），
 * 各写一份只会让三处边界条件各自长歪。
 */
function drawHBars(host, rows, opts = {}) {
  const list = rows ?? []
  if (list.length === 0) return chartEmpty(host, opts.empty ?? '暂无数据')
  const max = Math.max(1, Number(opts.max ?? 0) || Math.max(...list.map((r) => Number(r.value ?? r.total ?? 0))))
  const rowH = Math.max(18, Math.min(30, CHART_H / list.length))
  const height = Math.max(CHART_H, list.length * rowH + 8)
  host.textContent = ''
  const svg = svgEl('svg', {
    viewBox: `0 0 ${CHART_W} ${height}`,
    preserveAspectRatio: 'none',
    role: 'img',
    'aria-label': opts.label ?? '条形图',
  })
  host.appendChild(svg)

  // 标签列宽度按字数估算：`viewBox` 是 320 宽、字号 8.5，一个汉字约
  // 占 8.5 单位。学科名动辄十几个字，固定 72 会被条形压住，所以先按
  // 最长标签撑宽，再给条形留至少 90 单位；超长的截断加省略号，
  // 完整名字放 `<title>` 里，鼠标悬停仍可读。
  const longest = list.reduce((m, r) => Math.max(m, String(r.label ?? r.chap ?? r.key ?? '').length), 0)
  const maxLabelW = opts.maxLabelWidth ?? 108
  const labelW = Math.max(opts.labelWidth ?? 72, Math.min(maxLabelW, longest * 8.6 + 4))
  const barW = Math.max(90, CHART_W - labelW - 26)
  const maxChars = Math.max(4, Math.floor((labelW - 4) / 8.6))

  list.forEach((r, i) => {
    const y = i * rowH + 4
    const raw = String(r.label ?? r.chap ?? r.key ?? '')
    const shown = raw.length > maxChars ? `${raw.slice(0, maxChars - 1)}…` : raw
    const label = svgEl('text', {
      x: '0', y: (y + rowH * 0.62).toFixed(2), 'font-size': '8.5',
      fill: 'currentColor', 'fill-opacity': '0.7',
    })
    label.textContent = shown
    if (shown !== raw) {
      const t = svgEl('title')
      t.textContent = raw
      label.appendChild(t)
    }
    svg.appendChild(label)

    // 主条
    const v = Number(r.value ?? r.approved ?? 0)
    const w1 = (barW * v) / max
    svg.appendChild(svgEl('rect', {
      x: labelW, y: (y + 3).toFixed(2), width: Math.max(w1, v > 0 ? 1.5 : 0).toFixed(2),
      height: (rowH * 0.42).toFixed(2), rx: '2', fill: opts.color ?? 'var(--accent)', 'fill-opacity': '0.65',
    }))

    // 第二条（待审）：叠在下面一行细条
    if (r.pending !== undefined) {
      const w2 = (barW * Number(r.pending ?? 0)) / max
      svg.appendChild(svgEl('rect', {
        x: labelW, y: (y + 3 + rowH * 0.46).toFixed(2), width: Math.max(w2, Number(r.pending) > 0 ? 1.5 : 0).toFixed(2),
        height: (rowH * 0.28).toFixed(2), rx: '2', fill: 'var(--warn)', 'fill-opacity': '0.6',
      }))
    }

    const tv = svgEl('text', {
      x: CHART_W - 2, y: (y + rowH * 0.62).toFixed(2), 'text-anchor': 'end', 'font-size': '8.5',
      fill: 'currentColor', 'fill-opacity': '0.75',
    })
    tv.textContent = r.pending !== undefined ? `${v}+${r.pending}` : String(v)
    svg.appendChild(tv)
  })
  return svg
}

/** 统计页当前范围：`all` 或 `subject`。切学科时单科视图跟着换。 */
state.statsScope = 'all'

/* ── 检索（M4.2）───────────────────────────────────────── */
state.search = { q: '', scope: 'all', data: null, busy: false }

/** 高亮命中词：只处理纯文本节点，不碰已生成的标签。 */
function highlight(text, terms) {
  const source = String(text ?? '')
  if (!terms || terms.length === 0) return document.createTextNode(source)
  const frag = document.createDocumentFragment()
  // 长词优先，避免「糖」把「糖类」切碎后剩下的部分匹配不上。
  const sorted = [...terms].sort((a, b) => b.length - a.length).map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
  if (sorted.length === 0) return document.createTextNode(source)
  const re = new RegExp(`(${sorted.join('|')})`, 'gi')
  let last = 0
  for (const m of source.matchAll(re)) {
    if (m.index > last) frag.appendChild(document.createTextNode(source.slice(last, m.index)))
    const mark = document.createElement('mark')
    mark.textContent = m[0]
    frag.appendChild(mark)
    last = m.index + m[0].length
  }
  if (last < source.length) frag.appendChild(document.createTextNode(source.slice(last)))
  return frag
}

function renderHits(data) {
  const list = $('seHits')
  list.textContent = ''
  const hits = data?.hits ?? []
  const empty = $('seEmpty')
  if (hits.length === 0) {
    empty.hidden = false
    empty.textContent = data?.query
      ? `没有命中「${data.query}」。${data.engine === 'like' ? '索引未建，当前只搜标题与卡片。' : '换个说法，或确认资料是否已导入。'}`
      : ''
    return
  }
  empty.hidden = true
  for (const hit of hits) {
    const li = document.createElement('li')
    const head = document.createElement('div')
    head.className = 'hithead'
    const badge = document.createElement('span')
    badge.className = 'hitbadge'
    badge.textContent = hit.kind === 'card' ? '卡片' : '资料'
    const title = document.createElement('span')
    title.className = 'hittitle'
    title.appendChild(highlight(hit.title, data.terms ?? [data.query]))
    head.append(badge, title)
    if (typeof hit.score === 'number') {
      const score = document.createElement('span')
      score.className = 'hitscore'
      score.textContent = hit.score.toFixed(2)
      head.appendChild(score)
    }
    li.appendChild(head)
    if (hit.snippet) {
      const snip = document.createElement('div')
      snip.className = 'hitsnip'
      snip.appendChild(highlight(hit.snippet, data.terms ?? [data.query]))
      li.appendChild(snip)
    }
    // 资料命中 → 跳到「资料」页打开该单元；卡片命中 → 跳到题库并带上检索词。
    li.addEventListener('click', () => openHit(hit))
    list.appendChild(li)
  }
}

async function openHit(hit) {
  if (hit.kind === 'card') {
    state.cards.q = String(hit.title ?? '').slice(0, 40)
    state.cards.audit = ''
    state.cards.offset = 0
    switchTab('cards')
    return
  }
  // 单元：复用「资料」页的阅读器。索引只给了 unit_id，没有 resource_id
  // （`doc` 表是 legacy 形状，不能加列），所以先切到该学科、载入资料列表，
  // 再从单元清单里反查它属于哪份资料。
  if (!hit.subjectId) { toast('该命中没有学科信息', true); return }
  state.subjectId = hit.subjectId
  localStorage.setItem('selfstudy.subject', hit.subjectId)
  await loadSubjects()
  switchTab('docs')
  await loadResources()
  // `loadResources()` 已经把第一份资料的单元载进来了，先查它，再逐个换。
  let res = null
  let unit = state_docs.units.find((u) => u.id === hit.id) ?? null
  if (unit) {
    res = state_docs.current
  } else {
    for (const r of state_docs.resources) {
      if (r.id === state_docs.current?.id) continue
      await selectResource(r)
      unit = state_docs.units.find((u) => u.id === hit.id) ?? null
      if (unit) { res = r; break }
    }
  }
  if (!res || !unit) { toast('找不到对应资料（可能已被删除或标为废稿）', true); return }
  await openUnit(res, unit)
}

async function loadSearchPanel() {
  $('seScopeAll').setAttribute('aria-pressed', String(state.search.scope === 'all'))
  $('seScopeOne').setAttribute('aria-pressed', String(state.search.scope === 'subject'))
  $('seScopeOne').disabled = !state.subjectId
  await refreshIndexStatus()
  if (state.search.data) renderHits(state.search.data)
  $('seQuery').focus()
}

async function refreshIndexStatus() {
  try {
    const st = await api('search/status')
    const note = $('seIndex')
    if (st.docs === 0) {
      note.textContent = '索引未建：当前只能搜标题与卡片。'
      note.style.color = 'var(--warn)'
    } else if (st.stale) {
      note.textContent = `索引格式过期（v${st.version}→v${st.expectedVersion}），需重建。`
      note.style.color = 'var(--warn)'
    } else {
      note.textContent = `索引 ${st.docs} 篇 · ${st.grams.toLocaleString()} 词元 · k1=${st.k1} b=${st.b}`
      note.style.color = ''
    }
    return st
  } catch (e) {
    $('seIndex').textContent = `索引状态不可用：${e.message}`
    return null
  }
}

async function runSearchPanel() {
  const q = $('seQuery').value.trim()
  if (q === '') { toast('先输入检索词', true); return }
  if (state.search.busy) return
  state.search.busy = true
  const go = $('seGo')
  go.disabled = true
  try {
    const params = new URLSearchParams({ q, limit: '30' })
    if (state.search.scope === 'subject' && state.subjectId) params.set('subject', state.subjectId)
    const t0 = performance.now()
    const data = await api(`search?${params.toString()}`)
    const wall = performance.now() - t0
    state.search.q = q
    state.search.data = data
    renderHits(data)
    const parts = [`${data.hits.length} 条`, `engine=${data.engine}`, `${wall.toFixed(0)} ms`]
    if (data.engine === 'bm25' && typeof data.ms === 'number') parts[2] = `服务端 ${data.ms.toFixed(0)} ms`
    if (data.relaxed) parts.push('已放宽为任一词命中')
    if (data.notice) parts.push(data.notice)
    $('seMeta').textContent = parts.join(' · ')
  } finally {
    state.search.busy = false
    go.disabled = false
  }
}

async function rebuildIndex() {
  const btn = $('seRebuild')
  btn.disabled = true
  btn.textContent = '建索引…'
  try {
    const stats = await api('search/rebuild?force=1', { method: 'POST', body: {} })
    const bits = [`${stats.docs} 篇`, `${stats.grams.toLocaleString()} 词元`, `${(stats.ms / 1000).toFixed(1)} s`]
    if (stats.missing) bits.push(`${stats.missing} 篇缺文件`)
    toast(`索引已重建：${bits.join(' · ')}`)
    await refreshIndexStatus()
    if (state.search.q) await runSearchPanel()
  } finally {
    btn.disabled = false
    btn.textContent = '重建索引'
  }
}

async function loadStats() {
  const scope = state.statsScope === 'subject' ? 'subject' : 'all'
  if (scope === 'subject' && !state.subjectId) {
    toast('先选一个学科', true)
    return
  }
  const qs = scope === 'subject'
    ? `stats?scope=subject&subject=${encodeURIComponent(state.subjectId)}`
    : 'stats?scope=all'
  const data = await api(qs)
  state.stats = data

  $('stScopeAll').setAttribute('aria-pressed', String(scope === 'all'))
  $('stScopeOne').setAttribute('aria-pressed', String(scope === 'subject'))
  $('stScopeOne').disabled = !state.subjectId
  $('stScopeNote').textContent = scope === 'all'
    ? '跨科总览：归档学科不进汇总。'
    : `单科诊断：${data.subject?.name ?? state.subjectId}（${data.subject?.phase ?? 'normal'} 阶段）`

  // 结论横幅：level 决定配色，headline 由后端按触发原因给出。
  const v = data.verdict ?? { level: 'info', headline: '', notes: [] }
  const banner = $('stVerdict')
  banner.hidden = false
  banner.className = `banner ${v.level === 'danger' ? 'danger' : v.level === 'warn' ? 'warn' : ''}`.trim()
  banner.textContent = v.headline ?? ''
  const notes = $('stVerdictNotes')
  notes.textContent = ''
  const list = v.notes ?? []
  notes.hidden = list.length === 0
  for (const n of list) {
    const li = document.createElement('li')
    li.textContent = n
    notes.appendChild(li)
  }

  const charts = data.charts ?? {}
  const trend = charts.reviewTrend ?? { days: 14, points: [], total: 0, max: 0 }
  drawTrend($('stTrend'), trend)
  $('stTrendNote').textContent = ` · 近 ${trend.days} 天 ${trend.total} 次（空心圈 = 忘了）`

  drawDonut($('stMix'), charts.auditMix ?? { slices: [], total: 0 })
  const mixTotal = charts.auditMix?.total ?? 0
  $('stMixNote').textContent = mixTotal > 0 ? ` · ${mixTotal} 张` : ''

  drawBars($('stBuckets'), charts.masteryBuckets?.buckets ?? [], '掌握度分布')
  const bucketTotal = charts.masteryBuckets?.total ?? 0
  $('stBucketNote').textContent = bucketTotal > 0 ? ` · 已通过 ${bucketTotal} 张` : ''

  // 第四张图按范围换：总览看学科对比，单科看章节错题。
  if (scope === 'all') {
    $('stFourthTitle').textContent = '学科对比（已通过 / 待审）'
    const rows = (charts.subjectCompare?.rows ?? []).map((r) => ({
      label: r.label, value: r.approved, pending: r.pending,
    }))
    drawHBars($('stFourth'), rows, {
      max: charts.subjectCompare?.max ?? 0,
      label: '学科对比',
      labelWidth: 78,
      empty: '还没有学科',
    })
  } else {
    $('stFourthTitle').textContent = '章节错题排行'
    const rows = (charts.chapterMistakes?.rows ?? []).map((r) => ({ label: r.chap, value: r.value }))
    drawHBars($('stFourth'), rows, {
      max: charts.chapterMistakes?.max ?? 0,
      label: '章节错题',
      labelWidth: 78,
      color: 'var(--danger)',
      empty: '这一科还没有错题',
    })
  }

  renderStatsRows(data)
}

/** 逐科指标表：总览列出全部学科，单科只列自己（对比基准仍然是全部）。 */
function renderStatsRows(data) {
  const tbody = $('stRows')
  tbody.textContent = ''
  const rows = data.scope === 'all'
    ? (data.rows ?? [])
    : [{
        id: data.subjectId,
        name: data.subject?.name ?? data.subjectId,
        phase: data.subject?.phase ?? 'normal',
        total: data.eval?.total ?? 0,
        pending: data.eval?.pending ?? 0,
        due: data.eval?.due ?? 0,
        masteryRate: data.eval?.masteryRate ?? null,
        selfStudyRate: data.eval?.selfStudyRate ?? null,
        mistakes: data.eval?.mistakes ?? 0,
        status: 'active',
      }]
  if (rows.length === 0) {
    const tr = document.createElement('tr')
    const td = document.createElement('td')
    td.colSpan = 8
    td.className = 'note'
    td.textContent = '还没有学科'
    tr.appendChild(td)
    tbody.appendChild(tr)
    return
  }
  for (const r of rows) {
    const tr = document.createElement('tr')
    if (r.status === 'archived') tr.className = 'archived'
    const cells = [
      r.name + (r.status === 'archived' ? '（已归档）' : ''),
      r.phase === 'final' ? '期末' : r.phase === 'midterm' ? '期中' : '平时',
      String(r.total ?? 0),
      String(r.pending ?? 0),
      String(r.due ?? 0),
      pct(r.masteryRate),
      pct(r.selfStudyRate),
      String(r.mistakes ?? 0),
    ]
    cells.forEach((text, i) => {
      const td = document.createElement('td')
      td.textContent = text
      if (i >= 2) td.style.fontVariantNumeric = 'tabular-nums'
      tr.appendChild(td)
    })
    tbody.appendChild(tr)
  }
  $('stRowsNote').textContent = data.scope === 'all'
    ? '掌握率 = S ≥ 21 天的卡 / 已通过卡；自学 = 已完成课时 / 总课时；归档学科只出现在表里，不计入汇总。'
    : '单科视图只列本科；切回「全部学科」看横向对比。'
}

/* ── tabs ──────────────────────────────────────────────── */
function switchTab(tab) {
  state.tab = tab
  for (const b of document.querySelectorAll('#tabs button')) {
    b.setAttribute('aria-selected', String(b.dataset.tab === tab))
  }
  for (const name of ['today', 'audit', 'review', 'cards', 'docs', 'syllabus', 'study', 'mistakes', 'exam', 'stats', 'search']) {
    $(`panel-${name}`).hidden = name !== tab
  }
  if (tab === 'audit' || tab === 'review') loadPreviews().catch((e) => toast(e.message, true))
  if (tab === 'cards') loadCardList().catch((e) => toast(e.message, true))
  if (tab === 'docs') loadResources().catch((e) => toast(e.message, true))
  if (tab === 'syllabus') loadSyllabus().catch((e) => toast(e.message, true))
  if (tab === 'study') loadTree().catch((e) => toast(e.message, true))
  if (tab === 'mistakes') loadMistakes().catch((e) => toast(e.message, true))
  if (tab === 'exam') loadExams().catch((e) => toast(e.message, true))
  if (tab === 'stats') loadStats().catch((e) => toast(e.message, true))
  if (tab === 'search') loadSearchPanel().catch((e) => toast(e.message, true))
}

/* ── overlay: audit (A/X/E) and review (space/1-4/u) ───── */
const ov = state.overlay

function overlayCard() { return ov.queue[ov.idx] ?? null }

function renderOverlay() {
  const card = overlayCard()
  $('ovFront').textContent = ''
  $('ovBackBody').textContent = ''
  $('ovEdit').hidden = true
  ov.editing = false
  if (!card) {
    $('ovMeta').textContent = ''
    $('ovFront').textContent = ov.mode === 'audit' ? '本批审核完成' : '本次复习完成'
    $('ovBack').classList.add('hidden')
    $('ovProg').textContent = `${ov.done} / ${ov.queue.length}`
    $('ovPrimary').textContent = '返回'
    return
  }
  const kindLabel = ov.mode === 'audit' ? '审核' : '复习'
  $('ovTitle').textContent = kindLabel
  $('ovMeta').textContent = [card.chap, card.src, card.kind, card.tags].filter(Boolean).join(' · ')
  renderRich($('ovFront'), card.front)
  renderRich($('ovBackBody'), card.back)
  $('ovProg').textContent = `${ov.idx + (ov.mode === 'audit' ? 0 : 0)} / ${ov.queue.length}`
  $('ovKeys').innerHTML = ov.mode === 'audit'
    ? '<span class="kbd">A</span> 通过 <span class="kbd">X</span> 拒绝 <span class="kbd">E</span> 编辑'
    : '<span class="kbd">空格</span> 显示背面 <span class="kbd">1</span>–<span class="kbd">4</span> 评分 <span class="kbd">U</span> 撤销'

  if (ov.mode === 'audit') {
    $('ovBack').classList.remove('hidden')
    $('ovPrimary').textContent = '通过 (A)'
    $('ovPrimary').onclick = () => auditAct('approve')
  } else {
    $('ovBack').classList.toggle('hidden', !ov.revealed)
    $('ovPrimary').textContent = ov.revealed ? '评分 3 (好)' : '显示背面 (空格)'
    $('ovPrimary').onclick = () => (ov.revealed ? grade(3) : reveal())
  }
}

async function startFlow(mode) {
  const path = mode === 'audit' ? 'audit-queue' : 'review-queue'
  const limit = mode === 'audit' ? 50 : 40
  const data = await api(`${path}?subject=${encodeURIComponent(state.subjectId)}&limit=${limit}`)
  if (data.cards.length === 0) {
    toast(mode === 'audit' ? '没有待审核卡片' : '没有到期卡片')
    return
  }
  ov.mode = mode
  ov.queue = data.cards
  ov.idx = 0
  ov.revealed = false
  ov.done = 0
  ov.lastGraded = null
  $('overlay').hidden = false
  renderOverlay()
}

function closeFlow() {
  $('overlay').hidden = true
  ov.mode = null
  ov.queue = []
  ov.idx = 0
  refreshAll().catch((e) => toast(e.message, true))
}

function advance() {
  ov.idx += 1
  ov.revealed = false
  ov.done += 1
  if (ov.idx >= ov.queue.length) {
    ov.idx = ov.queue.length
    ov.queue = ov.queue.slice(0, ov.idx)
  }
  renderOverlay()
}

async function auditAct(action) {
  const card = overlayCard()
  if (!card) { closeFlow(); return }
  try {
    if (action === 'edit') {
      ov.editing = true
      $('ovEdit').hidden = false
      $('ovEditFront').value = card.front
      $('ovEditBack').value = card.back
      $('ovEditFront').focus()
      return
    }
    await api('audit', { method: 'POST', body: { action, ids: [card.id] } })
    toast(action === 'approve' ? '已通过' : '已拒绝')
    advance()
  } catch (error) {
    toast(error.message, true)
  }
}

async function saveEdit() {
  const card = overlayCard()
  if (!card) return
  try {
    await api('audit', {
      method: 'POST',
      body: { action: 'edit', ids: [card.id], front: $('ovEditFront').value, back: $('ovEditBack').value },
    })
    card.front = $('ovEditFront').value
    card.back = $('ovEditBack').value
    ov.editing = false
    $('ovEdit').hidden = true
    renderOverlay()
    toast('已保存')
  } catch (error) {
    toast(error.message, true)
  }
}

function reveal() {
  ov.revealed = true
  renderOverlay()
}

async function grade(value) {
  const card = overlayCard()
  if (!card) return
  if (!ov.revealed) { reveal(); return }
  try {
    const res = await api('grade', {
      method: 'POST',
      body: { cardId: card.id, grade: value, elapsedMs: 0 },
    })
    ov.lastGraded = { cardId: card.id, reviewId: res.reviewId, front: card.front, back: card.back, meta: card }
    toast(`评分 ${value} · 下次 ${dueText(res.after.due)}`)
    advance()
  } catch (error) {
    toast(error.message, true)
  }
}

async function undoLast() {
  const target = ov.lastGraded
  if (!target) { toast('本批次还没有可撤销的复习'); return }
  try {
    const res = await api('undo', { method: 'POST', body: { cardId: target.cardId } })
    if (!res.undone) { toast(res.reason ?? '撤销失败', true); return }
    // Put the card back in front of the user at its restored state.
    ov.queue = ov.queue.slice()
    ov.queue.splice(Math.min(ov.idx, ov.queue.length), 0, target.meta)
    ov.idx = Math.min(ov.idx, ov.queue.length - 1)
    ov.revealed = true
    ov.lastGraded = null
    ov.done = Math.max(0, ov.done - 1)
    renderOverlay()
    toast('已撤销，卡片状态已回滚')
  } catch (error) {
    toast(error.message, true)
  }
}

/* ── keyboard ──────────────────────────────────────────── */
function typingInField(target) {
  const tag = target?.tagName
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target?.isContentEditable
}

document.addEventListener('keydown', (event) => {
  if ($('overlay').hidden) return
  if (typingInField(event.target)) {
    if (event.key === 'Escape') { event.preventDefault(); $('overlay').hidden = true; closeFlow(); return }
    if (event.key === 'Enter' && (event.ctrlKey || event.metaKey) && ov.editing) {
      event.preventDefault()
      saveEdit()
    }
    return
  }
  const key = event.key.toLowerCase()
  if (event.key === 'Escape') { event.preventDefault(); closeFlow(); return }
  if (ov.editing) return
  if (ov.mode === 'audit') {
    if (key === 'a') { event.preventDefault(); auditAct('approve') }
    else if (key === 'x') { event.preventDefault(); auditAct('reject') }
    else if (key === 'e') { event.preventDefault(); auditAct('edit') }
    return
  }
  if (ov.mode === 'review') {
    if (event.key === ' ') { event.preventDefault(); reveal() }
    else if (['1', '2', '3', '4'].includes(event.key)) { event.preventDefault(); grade(Number(event.key)) }
    else if (key === 'u') { event.preventDefault(); undoLast() }
  }
})

/* ── 考纲权重（M2.2 → S3.2 工作台） ──────────────────── */
const WEIGHT_TEXT = { 0: '跳过', 1: '速览', 2: '常规', 3: '深挖' }
const DIFF_TEXT = {
  added: '新增', upgraded: '升档', downgraded: '降档',
  keptManual: '锁定·保持', unchanged: '不变', suggestSkip: '建议跳过',
}
const SOURCE_TEXT = {
  ppt_extracted: '课件提取', manual: '手动',
  exam_mapped: '真题映射', multi_extracted: '多源提取',
}
const syState = {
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

function syLog(message) {
  $('syLog').textContent = message
}

async function loadAiStatus() {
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

/** 证据徽章：真题命中 / 来源角色 / 预测题型。 */
function syBadges(row) {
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

function syMatches(row) {
  const tokens = syState.filter.toLowerCase().split(/\s+/).filter((t) => t !== '')
  if (tokens.length === 0) return true
  const hay = `${row.topic ?? ''} ${row?.evidence?.reason ?? ''}`.toLowerCase()
  return tokens.every((t) => hay.includes(t))
}

function renderWeights() {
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

function renderSources() {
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

function renderCoverage() {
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

async function loadSources() {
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

async function loadSyllabus() {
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
async function setWeight(topic, weight, id) {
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
async function fillMissing(items) {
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

async function toggleLock(id) {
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
async function runExtract() {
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
async function runDraft() {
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

function openDiff(mode, res) {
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

function renderDiff() {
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

function closeDiff() {
  $('syDiffModal').hidden = true
  syState.pending = null
  syState.chosen = new Set()
}

async function applyDiff() {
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
        reason: r.reason,
        questionTypes: r.evidence?.questionTypes ?? [],
        examHits: r.evidence?.examHits ?? 0,
        confidence: r.evidence?.confidence ?? null,
        docRole: r.evidence?.docRole ?? '',
        cues: r.evidence?.cues ?? [],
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

async function clearPhase() {
  if (!state.subjectId) return
  if (!window.confirm(`清空「${syState.phase === 'final' ? '期末' : '期中'}」阶段的全部权重？`)) return
  try {
    const res = await api('ai/weights/delete', {
      method: 'POST',
      body: { subjectId: state.subjectId, phase: syState.phase, all: true },
    })
    syLog(`已清空 ${res.deleted} 条`)
    await loadSyllabus()
  } catch (error) { toast(error.message, true) }
}

async function addTopic() {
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
async function openUnitSource(unitId) {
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

/* ── 自学（M2.3）：树 → 讲义 → 出卡 → 费曼 ─────────────── */
const DEPTH_TEXT = { skim: '速览', standard: '常规', deep: '深挖' }
const FE_TEXT = {
  0: '完全讲不出', 1: '只记得名词', 2: '能复述结论',
  3: '能讲清因果', 4: '能举例与反例', 5: '能教别人并指出边界',
}
const studyState = {
  phase: 'midterm',
  tree: null,
  open: new Set(),
  unit: null,       // { id, title, lessonId, weight, fileRelPath, subjectId }
  view: 'lesson',   // 'lesson' | 'origin'
  busy: false,
}

function stLog(message) { $('treeLog').textContent = message }

function unitKey(resourceId, unitId) { return `${resourceId}::${unitId}` }

async function loadTree() {
  if (!state.subjectId) {
    studyState.tree = null
    renderTree()
    return
  }
  const archived = ''
  const res = await api(`study/tree?subject=${encodeURIComponent(state.subjectId)}&phase=${studyState.phase}${archived}`)
  studyState.tree = res
  for (const r of res.resources) studyState.open.add(r.id)
  renderTree()
}

function renderTree() {
  const tree = studyState.tree
  const host = $('treeList')
  const tot = $('treeTotals')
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
    return `
      <div class="tnode" data-node="${esc(res.id)}">
        <div class="thead" role="button" tabindex="0" data-toggle="${esc(res.id)}">
          <span class="caret">${open ? '▾' : '▸'}</span>
          <span>${esc(res.title)}</span>
          <span class="role">${esc(ROLE_LABEL[res.docRole] ?? res.docRole)} · v${res.version} · ${res.units.length} 单元</span>
        </div>
        <div class="tbody" ${open ? '' : 'hidden'}>${units || '<div class="note" style="padding:6px">这份资料还没有切出单元</div>'}</div>
      </div>`
  }).join('')
}

function findUnit(unitId) {
  const tree = studyState.tree
  if (!tree) return null
  for (const res of tree.resources) {
    for (const u of res.units) if (u.id === unitId) return { res, unit: u }
  }
  return null
}

function selectUnit(unitId) {
  const hit = findUnit(unitId)
  if (!hit) return
  studyState.unit = { ...hit.unit, resourceId: hit.res.id }
  studyState.view = 'lesson'
  renderTree()
  openLesson()
}

function lessonHost() { return $('lesBody') }

function renderLesson(lesson) {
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
    body.innerHTML = '<p class="note" style="margin:0">还没有讲义：点「AI 自学」按权重生成，或直接「原文」自己读。</p>'
    return
  }
  renderMarkdown(body, lesson.content, { subjectId: state.subjectId })
}

async function openLesson() {
  const u = studyState.unit
  if (!u) return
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
async function ensureCourse() {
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

async function teach(force) {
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

async function askFurther() {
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

async function makeCards() {
  const u = studyState.unit
  if (!u?.lesson?.id) { toast('先「生成课程」', true); return }
  $('lesCards').disabled = true
  toast('正在按权重出卡…')
  try {
    const res = await api('study/cards', { method: 'POST', body: { lessonId: u.lesson.id } })
    if (!res.ok) { toast(res.reason, true); return }
    const extra = res.duplicates ? `，跳过重复 ${res.duplicates}` : ''
    toast(`写入 ${res.written} 张待审卡${extra}${res.inBand ? '' : '（张数超出权重区间）'}`)
    await loadTree()
    await loadDashboard().catch(() => {})
  } catch (error) {
    toast(error.message, true)
  } finally {
    $('lesCards').disabled = false
  }
}

async function addManual() {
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

async function gradeFeyn() {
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

async function markDone() {
  const u = studyState.unit
  if (!u?.lesson?.id) { toast('先「生成课程」', true); return }
  try {
    const res = await api('study/lesson/complete', { method: 'POST', body: { lessonId: u.lesson.id } })
    if (!res.ok) { toast(res.reason ?? '标记失败', true); return }
    toast('已标记学完')
    await openLesson()
    await loadTree()
    await loadDashboard().catch(() => {})
  } catch (error) { toast(error.message, true) }
}

$('treeReload').addEventListener('click', () => { stLog(''); loadTree().catch((e) => toast(e.message, true)) })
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
$('lesFeyn').addEventListener('click', () => gradeFeyn())
$('manAdd').addEventListener('click', () => addManual())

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

/* ── 错题本（M3.2） ───────────────────────────────────── */

const mkState = {
  types: [],
  threshold: 3,
  list: [],
  total: 0,
  offset: 0,
  limit: 20,
  chap: '',
  errType: '',
  q: '',
  editing: '',
  alerts: [],
  chaps: [],
  byErrType: {},
}

function renderErrOptions() {
  const opts = mkState.types.map((t) => `<option value="${esc(t)}">${esc(t)}</option>`).join('')
  $('mkErrType').innerHTML = opts
  $('mkFilterErr').innerHTML = `<option value="">全部错因</option>${opts}`
}

async function loadMistakeMeta() {
  if (mkState.types.length > 0) return
  const res = await api('mistake/types')
  mkState.types = res.types ?? []
  mkState.threshold = Number(res.threshold ?? 3)
  renderErrOptions()
  $('mkHint').textContent = `同章满 ${mkState.threshold} 题会提醒`
}

async function loadMistakes() {
  if (!state.subjectId) return
  await loadMistakeMeta()
  const qs = new URLSearchParams({
    subject: state.subjectId,
    limit: String(mkState.limit),
    offset: String(mkState.offset),
  })
  if (mkState.chap) qs.set('chap', mkState.chap)
  if (mkState.errType) qs.set('errType', mkState.errType)
  if (mkState.q) qs.set('q', mkState.q)
  const res = await api(`mistakes?${qs.toString()}`)
  mkState.list = res.mistakes ?? []
  mkState.total = Number(res.total ?? 0)
  mkState.alerts = res.alerts ?? []
  mkState.chaps = res.chaps ?? []
  mkState.byErrType = res.byErrType ?? {}
  renderMistakes()
}

function renderMistakes() {
  // 章节下拉：保留当前选择，即使这一页没有它
  const chapOpts = [`<option value="">全部章节</option>`]
  for (const c of mkState.chaps) {
    const label = c.chap === '.' ? '（未分章）' : c.chap
    chapOpts.push(`<option value="${esc(c.chap)}">${esc(label)} · ${c.count}</option>`)
  }
  const chapSel = $('mkFilterChap')
  chapSel.innerHTML = chapOpts.join('')
  chapSel.value = mkState.chap
  if (chapSel.value !== mkState.chap) chapSel.value = ''
  $('mkFilterErr').value = mkState.errType

  // 同章提醒：这是「该回头看了」的唯一提示，所以放列表最上面
  const alertHost = $('mkAlertNote')
  alertHost.textContent = mkState.alerts.length > 0
    ? mkState.alerts.map((a) => `${a.chap === '.' ? '（未分章）' : a.chap} 已错 ${a.count} 题`).join('；')
    : ''

  const barHost = $('mkErrBars')
  const entries = Object.entries(mkState.byErrType)
  const max = Math.max(1, ...entries.map(([, n]) => Number(n)))
  barHost.innerHTML = entries.map(([type, n]) => `
    <div class="errbar">
      <span>${esc(type)}</span>
      <span class="track"><span class="fill" style="width:${(Number(n) / max) * 100}%"></span></span>
      <span class="n">${Number(n)}</span>
    </div>`).join('')
  $('mkNoStat').hidden = entries.some(([, n]) => Number(n) > 0)
  $('mkTotal').textContent = `共 ${mkState.total} 题`

  const host = $('mkList')
  host.textContent = ''
  for (const m of mkState.list) {
    const row = document.createElement('div')
    row.className = 'mrow'

    const top = document.createElement('div')
    top.className = 'top'
    const stem = document.createElement('div')
    stem.className = 'stem'
    renderRich(stem, m.stem)
    top.appendChild(stem)

    const meta = document.createElement('div')
    meta.className = 'meta'
    const bits = [m.chap === '.' ? '未分章' : m.chap, m.errType]
    if (m.cardId) bits.push('已转卡')
    meta.textContent = bits.join(' · ')
    top.appendChild(meta)
    row.appendChild(top)

    if (m.correct || m.wrongAnswer) {
      const ans = document.createElement('div')
      ans.className = 'meta'
      ans.style.marginTop = '4px'
      ans.textContent = [
        m.wrongAnswer ? `我写：${m.wrongAnswer}` : '',
        m.correct ? `正解：${m.correct}` : '',
      ].filter(Boolean).join('　|　')
      row.appendChild(ans)
    }

    const note = document.createElement('div')
    note.className = 'note'
    if (m.aiNote) renderRich(note, m.aiNote)
    row.appendChild(note)

    const acts = document.createElement('div')
    acts.className = 'acts'
    acts.innerHTML = `
      <button data-act="explain">${m.aiNote ? '重新解析' : 'AI 解析'}</button>
      <button data-act="note">手写解析</button>
      <button data-act="card">${m.cardId ? '查看卡' : '转成卡片'}</button>
      <button data-act="edit">改</button>
      <button data-act="del">删</button>`

    acts.addEventListener('click', async (event) => {
      const act = event.target?.dataset?.act
      if (!act) return
      try {
        if (act === 'explain') await explainMistakeRow(m.id, note)
        if (act === 'note') await writeMistakeNote(m)
        if (act === 'card') await toCard(m)
        if (act === 'edit') startEditMistake(m)
        if (act === 'del') await deleteMistakeRow(m)
      } catch (error) {
        toast(String(error.message ?? error), true)
      }
    })
    row.appendChild(acts)
    host.appendChild(row)
  }

  $('mkEmpty').hidden = mkState.list.length > 0
  const from = mkState.total === 0 ? 0 : mkState.offset + 1
  const to = Math.min(mkState.offset + mkState.limit, mkState.total)
  $('mkPageInfo').textContent = `${from}–${to} / ${mkState.total}`
  $('mkPrev').disabled = mkState.offset === 0
  $('mkNext').disabled = mkState.offset + mkState.limit >= mkState.total

  const badge = $('tabMistakeCount')
  badge.textContent = String(mkState.total)
  badge.hidden = mkState.total === 0
}

/**
 * AI 解析一条错题。
 *
 * 缓存命中时后端 `cached:true` 且 `model:''`——这时不弹「已完成」，因为
 * 学生点按钮期待的是「有新内容」；直接把解析贴出来更诚实。
 */
async function explainMistakeRow(mistakeId, noteHost) {
  noteHost.textContent = '解析中…'
  noteHost.style.color = 'var(--muted)'
  try {
    const res = await api('mistake/explain', { method: 'POST', body: { mistakeId } })
    noteHost.style.color = ''
    renderRich(noteHost, res.aiNote)
    const row = mkState.list.find((m) => m.id === mistakeId)
    if (row) row.aiNote = res.aiNote
    if (res.cached) toast('用的是已缓存的解析（未重复请求模型）')
  } catch (error) {
    noteHost.style.color = ''
    noteHost.textContent = ''
    // 离线不是错误：告诉学生还有手写通道，而不是让他对着一个红字发呆
    toast(`${error.message}　—　可以点「手写解析」离线补上`, true)
  }
}

async function writeMistakeNote(m) {
  const text = window.prompt('手写解析（Markdown；留空等于清掉解析）', m.aiNote ?? '')
  if (text === null) return
  await api('mistake/note', { method: 'POST', body: { mistakeId: m.id, aiNote: text } })
  toast(text.trim() === '' ? '已清掉解析' : '解析已保存')
  await loadMistakes()
}

async function toCard(m) {
  const res = await api('mistake/to-card', { method: 'POST', body: { mistakeId: m.id } })
  if (res.reused) {
    toast('这条错题早就转过卡了，已定位到那张')
  } else {
    toast('已转成卡片，进入待审核')
  }
  m.cardId = res.id
  await loadMistakes()
  loadDashboard().catch(() => {})
}

function startEditMistake(m) {
  mkState.editing = m.id
  $('mkStem').value = m.stem
  $('mkWrong').value = m.wrongAnswer ?? ''
  $('mkCorrect').value = m.correct ?? ''
  $('mkChap').value = m.chap === '.' ? '' : m.chap
  $('mkErrType').value = m.errType
  $('mkEditNote').hidden = false
  $('mkCancelEdit').hidden = false
  $('mkAdd').textContent = '保存修改'
  $('mkStem').focus()
}

function resetMistakeForm() {
  mkState.editing = ''
  $('mkStem').value = ''
  $('mkWrong').value = ''
  $('mkCorrect').value = ''
  $('mkChap').value = ''
  $('mkErrType').selectedIndex = 0
  $('mkEditNote').hidden = true
  $('mkCancelEdit').hidden = true
  $('mkAdd').textContent = '记下来'
}

async function saveMistake() {
  if (!state.subjectId) { toast('先选学科', true); return }
  const stem = $('mkStem').value.trim()
  if (stem === '') { toast('题干不能空着', true); $('mkStem').focus(); return }
  const body = {
    subjectId: state.subjectId,
    stem,
    wrongAnswer: $('mkWrong').value.trim(),
    correct: $('mkCorrect').value.trim(),
    errType: $('mkErrType').value,
    chap: $('mkChap').value.trim(),
  }
  if (mkState.editing) {
    await api('mistake/update', { method: 'POST', body: { mistakeId: mkState.editing, ...body } })
    toast('已保存修改')
  } else {
    await api('mistake/new', { method: 'POST', body })
    toast('已记下')
  }
  resetMistakeForm()
  mkState.offset = 0
  await loadMistakes()
}

async function deleteMistakeRow(m) {
  if (!window.confirm('删掉这条错题？（已转出的卡片会保留）')) return
  await api('mistake/delete', { method: 'POST', body: { mistakeId: m.id } })
  toast('已删除')
  // 删掉最后一页的唯一一条时回退一页，否则会停在空页上
  if (mkState.list.length === 1 && mkState.offset > 0) mkState.offset -= mkState.limit
  await loadMistakes()
}

/* ── 错题本接线 ───────────────────────────────────────── */
$('mkAdd').addEventListener('click', () => {
  saveMistake().catch((error) => toast(String(error.message ?? error), true))
})
$('mkReset').addEventListener('click', () => resetMistakeForm())
$('mkCancelEdit').addEventListener('click', () => resetMistakeForm())
$('mkSearchBtn').addEventListener('click', () => {
  mkState.q = $('mkSearch').value.trim()
  mkState.chap = $('mkFilterChap').value
  mkState.errType = $('mkFilterErr').value
  mkState.offset = 0
  loadMistakes().catch((error) => toast(String(error.message ?? error), true))
})
$('mkSearch').addEventListener('keydown', (event) => {
  if (event.key !== 'Enter') return
  event.preventDefault()
  $('mkSearchBtn').click()
})
$('mkFilterChap').addEventListener('change', () => $('mkSearchBtn').click())
$('mkFilterErr').addEventListener('change', () => $('mkSearchBtn').click())
$('mkPrev').addEventListener('click', () => {
  mkState.offset = Math.max(0, mkState.offset - mkState.limit)
  loadMistakes().catch((error) => toast(String(error.message ?? error), true))
})
$('mkNext').addEventListener('click', () => {
  if (mkState.offset + mkState.limit >= mkState.total) return
  mkState.offset += mkState.limit
  loadMistakes().catch((error) => toast(String(error.message ?? error), true))
})
// Ctrl+Enter 直接存：错题录入是高频动作，鼠标去点按钮太慢
$('mkStem').addEventListener('keydown', (event) => {
  if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
    event.preventDefault()
    $('mkAdd').click()
  }
})

/** 允许接收粘贴的输入框：题库编辑器与手动出卡都算。 */
const PASTE_TARGETS = ['ceFront', 'ceBack', 'manFront', 'manBack', 'mkStem']

/**
 * 从剪贴板取图片 → 存盘 → 在光标处插入 Markdown 图片语法。
 *
 * 只处理 `image/*`：文本粘贴必须留给浏览器原生行为，否则用户复制一段
 * 题目文字会被我们吞掉。图片上限与后端一致（12 MB），超限时提示而不是
 * 静默失败——学生需要知道为什么图没进去。
 */
async function handlePaste(event) {
  const target = event.target
  if (!(target instanceof HTMLElement) || !PASTE_TARGETS.includes(target.id)) return
  const items = Array.from(event.clipboardData?.items ?? [])
  const imageItem = items.find((it) => it.kind === 'file' && /^image\//.test(it.type))
  if (!imageItem) return
  const file = imageItem.getAsFile()
  if (!file) return
  event.preventDefault()
  if (file.size > 12 * 1024 * 1024) {
    toast(`图片 ${humanBytes(file.size)} 超过 12 MB 上限，未保存`, true)
    return
  }
  try {
    const dataUrl = await new Promise((resolve, reject) => {
      const reader = new FileReader()
      reader.onload = () => resolve(String(reader.result ?? ''))
      reader.onerror = () => reject(reader.error ?? new Error('读取剪贴板失败'))
      reader.readAsDataURL(file)
    })
    const comma = dataUrl.indexOf(',')
    const out = await api('image', {
      method: 'POST',
      body: {
        subjectId: state.subjectId,
        mime: file.type,
        data: comma >= 0 ? dataUrl.slice(comma + 1) : dataUrl,
      },
    })
    const rel = String(out.relPath ?? '').replace(/\\/g, '/')
    const md = `![](${rel})`
    insertAtCaret(target, md)
    toast(out.deduped ? '这张图已存在，直接插入' : `已保存贴图 ${humanBytes(out.bytes)}`)
  } catch (error) {
    toast(String(error.message ?? error), true)
  }
}

/** 在 textarea/input 的光标处插入文本，并保持焦点与滚动位置。 */
function insertAtCaret(el, text) {
  const start = el.selectionStart ?? el.value.length
  const end = el.selectionEnd ?? el.value.length
  const before = el.value.slice(0, start)
  const after = el.value.slice(end)
  const pad = before === '' || /\n$/.test(before) ? '' : '\n'
  el.value = `${before}${pad}${text}\n${after}`
  const caret = before.length + pad.length + text.length + 1
  el.setSelectionRange(caret, caret)
  el.focus()
}

document.addEventListener('paste', (event) => {
  handlePaste(event).catch((error) => toast(String(error.message ?? error), true))
})

/* ── M3.3 出卷 ─────────────────────────────────────────── */
const exState = {
  blueprint: null,
  exams: [],
  samples: [],
  creating: false,
}

function exPhaseLabel(phase) {
  return phase === 'final' ? '期末' : phase === 'midterm' ? '期中' : '平时'
}

/* 样卷下拉：只列本学科的 exam_sample。 */
async function loadExamSamples() {
  if (!state.subjectId) return
  const data = await api(`resources?subject=${encodeURIComponent(state.subjectId)}`)
  exState.samples = (data.resources ?? []).filter((r) => r.docRole === 'exam_sample' && r.status !== 'archived')
  const sel = $('exSample')
  const keep = sel.value
  sel.innerHTML = [`<option value="">不关联（按蓝图微调）</option>`]
    .concat(exState.samples.map((r) => `<option value="${esc(r.id)}">${esc(r.title)}</option>`))
    .join('')
  sel.value = exState.samples.some((r) => r.id === keep) ? keep : ''
}

function renderBlueprint() {
  const bp = exState.blueprint
  const list = $('exBpList')
  const empty = $('exBpEmpty')
  if (!bp || bp.ok === false) {
    list.textContent = ''
    empty.hidden = false
    empty.textContent = bp?.reason ?? '点「预览蓝图」看这份卷子怎么配题'
    $('exBpNote').textContent = ''
    return
  }
  empty.hidden = true
  const rows = (bp.sections ?? []).filter((s) => s.count > 0 || s.eligible)
  list.innerHTML = rows.map((s) => {
    const label = s.chapter === '.' ? '（未分章）' : s.chapter
    const w = '★'.repeat(Math.max(0, Math.min(3, s.weight))) || '—'
    const factor = s.mistakeFactor > 1 ? `　错题 ${s.mistakes} 道 ×${s.mistakeFactor}` : ''
    return `<div class="bp-row">
      <div class="bp-head">
        <span class="bp-name">${esc(label)}</span>
        <span class="bp-count">${s.count} 题</span>
      </div>
      <div class="bp-meta">权重 ${w}　库存 ${s.cards} 卡${factor}　score ${s.score}</div>
      ${s.shortfall > 0 ? `<div class="bp-warn">卡不够：少了 ${s.shortfall} 题</div>` : ''}
    </div>`
  }).join('')
  const sum = rows.reduce((a, s) => a + s.count, 0)
  $('exBpNote').textContent = bp.notice || `${sum} / ${bp.total} 题　${bp.weighted ? '按考纲权重' : '平时阶段（权重统一按 2 档）'}`
}

async function loadBlueprint() {
  if (!state.subjectId) return
  const qs = new URLSearchParams({
    subject: state.subjectId,
    phase: $('exPhase').value,
    total: $('exTotal').value || '20',
  })
  if ($('exSample').value) qs.set('sample', $('exSample').value)
  const bp = await api(`exam/blueprint?${qs.toString()}`)
  exState.blueprint = bp
  renderBlueprint()
  $('exHint').textContent = bp.ok === false ? (bp.reason ?? '') : `已排 ${bp.placed} 题`
}

function renderExams() {
  const list = $('exList')
  const empty = $('exEmpty')
  if (exState.exams.length === 0) {
    list.innerHTML = ''
    empty.hidden = false
    return
  }
  empty.hidden = true
  list.innerHTML = exState.exams.map((e) => {
    const when = new Date((e.created || 0) * 1000)
    const stamp = `${when.getMonth() + 1}-${String(when.getDate()).padStart(2, '0')} ${String(when.getHours()).padStart(2, '0')}:${String(when.getMinutes()).padStart(2, '0')}`
    return `<div class="ex-row" data-id="${esc(e.id)}">
      <div class="ex-main">
        <div class="ex-title">${esc(e.title)}</div>
        <div class="ex-meta">${esc(stamp)}　${esc(exPhaseLabel(e.scope?.phase))}　${Number(e.scope?.placed ?? 0)} 题</div>
      </div>
      <div class="ex-btns">
        <button data-act="print">打印</button>
        <button data-act="tex">.tex</button>
        <button data-act="md">.md</button>
        <button data-act="del" class="danger">删</button>
      </div>
    </div>`
  }).join('')
}

async function loadExams() {
  if (!state.subjectId) return
  await loadExamSamples()
  const data = await api(`exams?subject=${encodeURIComponent(state.subjectId)}`)
  exState.exams = data.exams ?? []
  renderExams()
}

/* 打印走独立窗口：`window.open` 到 `/selfstudy/exam/<id>/print`。 */
function openExamPrint(examId) {
  const url = `${API.replace(/\/api\/?$/, '')}/exam/${encodeURIComponent(examId)}/print`
  const win = window.open(url, '_blank')
  if (!win) toast('浏览器拦了新窗口，请允许弹出窗口后重试', true)
}

async function createExam() {
  if (!state.subjectId) { toast('先选一个学科', true); return }
  if (exState.creating) return
  exState.creating = true
  $('exCreate').disabled = true
  try {
    const body = {
      subjectId: state.subjectId,
      phase: $('exPhase').value,
      total: Number($('exTotal').value || 20),
      title: $('exTitle').value.trim(),
      sampleResourceId: $('exSample').value,
    }
    const res = await api('exam/new', { method: 'POST', body })
    if (res.ok === false) {
      toast(res.reason ?? '出卷失败', true)
      exState.blueprint = res.blueprint ?? exState.blueprint
      renderBlueprint()
      return
    }
    toast(`已出卷：${res.exam.title}`)
    $('exTitle').value = ''
    await loadExams()
    openExamPrint(res.exam.id)
  } finally {
    exState.creating = false
    $('exCreate').disabled = false
  }
}

function exportExam(examId, format) {
  const base = API.replace(/\/api\/?$/, '')
  const a = document.createElement('a')
  a.href = `${base}/api/exam/export?id=${encodeURIComponent(examId)}&format=${format}`
  a.download = ''
  document.body.appendChild(a)
  a.click()
  a.remove()
}

async function deleteExam(examId, title) {
  if (!window.confirm(`删除「${title}」？卷子删掉后不可恢复，卡片与错题不受影响。`)) return
  await api('exam/delete', { method: 'POST', body: { id: examId } })
  toast('已删除')
  await loadExams()
}

$('exBlueprint').addEventListener('click', () => {
  loadBlueprint().catch((e) => toast(e.message, true))
})
$('exCreate').addEventListener('click', () => {
  createExam().catch((e) => toast(e.message, true))
})
$('exRefresh').addEventListener('click', () => {
  loadExams().catch((e) => toast(e.message, true))
})
$('exPhase').addEventListener('change', () => {
  const t = $('exTotal')
  if (t.value === '20' || t.value === '30') t.value = $('exPhase').value === 'final' ? '30' : '20'
  loadBlueprint().catch(() => { /* 蓝图预览失败不打断操作 */ })
})
$('exList').addEventListener('click', (event) => {
  const btn = event.target.closest('button[data-act]')
  const row = event.target.closest('.ex-row')
  if (!btn || !row) return
  const id = row.dataset.id
  const exam = exState.exams.find((e) => e.id === id)
  const act = btn.dataset.act
  if (act === 'print') openExamPrint(id)
  if (act === 'tex') exportExam(id, 'tex')
  if (act === 'md') exportExam(id, 'md')
  if (act === 'del') deleteExam(id, exam?.title ?? id).catch((e) => toast(e.message, true))
})

/* ── wiring ────────────────────────────────────────────── */
async function refreshAll() {
  await loadSubjects()
  await loadDashboard()
  loadBackups().catch(() => {})
  loadExportPanel().catch(() => {})
  if (state.tab === 'audit' || state.tab === 'review') await loadPreviews()
  if (state.tab === 'cards') await loadCardList()
  if (state.tab === 'syllabus') await loadSyllabus()
  if (state.tab === 'mistakes') await loadMistakes()
}

$('subjectSel').addEventListener('change', async (event) => {
  state.subjectId = event.target.value
  localStorage.setItem('selfstudy.subject', state.subjectId)
  state.cards.offset = 0
  try {
    await loadSubjects()
    await loadDashboard()
    await loadPreviews()
    if (state.tab === 'cards') await loadCardList()
    if (state.tab === 'syllabus') await loadSyllabus()
    if (state.tab === 'mistakes') { mkState.offset = 0; mkState.chap = ''; mkState.errType = ''; mkState.q = ''; await loadMistakes() }
  } catch (error) { toast(error.message, true) }
})

$('phaseSel').addEventListener('change', async (event) => {
  const phase = event.target.value
  try {
    const out = await api('phase', { method: 'POST', body: { subjectId: state.subjectId, phase } })
    state.phase = phase
    await loadSubjects()
    await loadDashboard()
    const bits = [`已切到${phase === 'final' ? '期末' : phase === 'midterm' ? '期中' : '平时'}阶段`]
    if (out.retention != null && phase !== 'normal') bits.push(`保持率 ${pct(out.retention)}`)
    if (phase !== 'normal') bits.push(out.weighted ? `考纲权重 ${out.weightRows} 条` : '暂无考纲权重')
    toast(bits.join('，'))
    if (state.tab === 'review') await loadPreviews()
  } catch (error) { toast(error.message, true) }
})

for (const b of document.querySelectorAll('#tabs button')) {
  b.addEventListener('click', () => switchTab(b.dataset.tab))
}
$('goAudit').addEventListener('click', () => startFlow('audit').catch((e) => toast(e.message, true)))
$('goReview').addEventListener('click', () => startFlow('review').catch((e) => toast(e.message, true)))
$('startAudit').addEventListener('click', () => startFlow('audit').catch((e) => toast(e.message, true)))
$('auditGroupBy').addEventListener('change', renderAuditGroupOptions)
$('auditBatchApprove').addEventListener('click', () => batchApproveAudit().catch((e) => toast(e.message, true)))
$('startReview').addEventListener('click', () => startFlow('review').catch((e) => toast(e.message, true)))
$('stScopeAll').addEventListener('click', () => {
  state.statsScope = 'all'
  loadStats().catch((e) => toast(e.message, true))
})
$('stScopeOne').addEventListener('click', () => {
  state.statsScope = 'subject'
  loadStats().catch((e) => toast(e.message, true))
})
$('stRefresh').addEventListener('click', () => loadStats().catch((e) => toast(e.message, true)))
$('expCsv').addEventListener('click', () => doExport('csv'))
$('expMd').addEventListener('click', () => doExport('md'))
$('expApkg').addEventListener('click', () => doExport('apkg'))
$('expTex').addEventListener('click', () => doExport('tex'))
$('seGo').addEventListener('click', () => runSearchPanel().catch((e) => toast(e.message, true)))
$('seQuery').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') runSearchPanel().catch((err) => toast(err.message, true))
})
$('seScopeAll').addEventListener('click', () => {
  state.search.scope = 'all'
  loadSearchPanel().catch((e) => toast(e.message, true))
})
$('seScopeOne').addEventListener('click', () => {
  state.search.scope = 'subject'
  loadSearchPanel().catch((e) => toast(e.message, true))
})
$('seRebuild').addEventListener('click', () => rebuildIndex().catch((e) => toast(e.message, true)))
$('ovExit').addEventListener('click', closeFlow)
$('ovEditSave').addEventListener('click', saveEdit)
$('ovEditCancel').addEventListener('click', () => {
  ov.editing = false
  $('ovEdit').hidden = true
})

$('cardSearchBtn').addEventListener('click', () => {        state.cards.q = $('cardSearch').value.trim()
  state.cards.audit = $('cardAudit').value
  state.cards.offset = 0
  loadCardList().catch((e) => toast(e.message, true))
})
$('cardSearch').addEventListener('keydown', (event) => {
  if (event.key === 'Enter') $('cardSearchBtn').click()
})
$('cardNewBtn').addEventListener('click', () => openCardEditor(null))
$('archiveBtn').addEventListener('click', async () => {
  const current = state.subjects.find((s) => s.id === state.subjectId)
  if (!current) return
  const ok = window.confirm(
    `归档「${current.name}」？\n\n· 本科不再出现在学科下拉里\n· 卡片、复习日志、讲义全部保留\n· 想看归档学科需在接口上带 archived=1`
  )
  if (!ok) return
  try {
    await api('subject/status', { method: 'POST', body: { subjectId: state.subjectId, status: 'archived' } })
    toast(`已归档 ${current.name}`)
    localStorage.removeItem('selfstudy.subject')
    state.subjectId = ''
    await refreshAll()
  } catch (error) { toast(String(error.message ?? error), true) }
})
$('ceCancel').addEventListener('click', closeCardEditor)
$('ceSave').addEventListener('click', () => saveCardEditor())
$('cardModal').addEventListener('click', (event) => {
  if (event.target === $('cardModal')) closeCardEditor()
})
$('cardRows').addEventListener('click', (event) => {
  const editBtn = event.target.closest('[data-card-edit]')
  if (editBtn) {
    const id = editBtn.dataset.cardEdit
    const card = (state.cardList ?? []).find((c) => c.id === id)
    openCardEditor(card ?? { id, front: '', back: '' })
    return
  }
  const delBtn = event.target.closest('[data-card-del]')
  if (delBtn) deleteCardRow(delBtn.dataset.cardDel)
})
$('prevPage').addEventListener('click', () => {
  state.cards.offset = Math.max(0, state.cards.offset - state.cards.limit)
  loadCardList().catch((e) => toast(e.message, true))
})
$('nextPage').addEventListener('click', () => {
  state.cards.offset += state.cards.limit
  loadCardList().catch((e) => toast(e.message, true))
})

/* ── 资料页接线 ────────────────────────────────────────── */
$('impGo').addEventListener('click', () => runImport())
$('resArchived').addEventListener('change', () => loadResources().catch((e) => toast(e.message, true)))
$('unitRepair').addEventListener('click', async () => {
  try {
    const dry = await api('vault/repair', { method: 'POST', body: { dryRun: true } })
    if (dry.broken === 0) { toast('没有断链'); return }
    const ok = window.confirm(`发现 ${dry.broken} 个断链，其中 ${dry.fixable} 个可按内容哈希修复。现在修复？`)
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

/* ── boot ──────────────────────────────────────────────── */
renderRich($('sc1'), '状态函数 $dS = \\dfrac{\\delta Q_{rev}}{T}$，吉布斯自由能 $\\Delta G = \\Delta H - T\\Delta S$。')
renderRich($('sc2'), '\\ce{2H2 + O2 -> 2H2O} 与 \\ce{CH3COOH <=> H+ + CH3COO-}')
renderRich($('sc3'), '阿司匹林（乙酰水杨酸）：\n```smiles\nCC(=O)Oc1ccccc1C(=O)O\n```')

try {
  await refreshAll()
} catch (error) {
  toast(`加载失败：${error.message}`, true)
  $('statGrid').innerHTML = `<div class="empty">加载失败：${esc(error.message)}</div>`
}
