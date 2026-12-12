import { api } from './api.js'
import { $, esc, state, toast, pct, humanBytes, dueText } from './state.js'
import { drawSmiles, renderRich } from './render.js'
import { renderMarkdown } from './md-render.js'
import { vaultUrl } from './urls.js'
import { mountPanels } from './panels/index.js'
import { configureOverlay, startFlow } from './overlay.js'
import { uiConfirm } from './ui.js'
import { ce, loadCardList, loadPreviews, wire as wireAuditReviewCards } from './controllers/audit-review-cards.js'
import { loadResources, loadSyllabus, loadTree, wire as wireDocsSyllabusStudy } from './controllers/docs-syllabus-study.js'
import { loadSearchPanel, loadStats, mkState, loadMistakes, loadExams, wire as wireMistakesExamStatsSearch } from './controllers/mistakes-exam-stats-search.js'
import { loadDashboard, loadBackups, loadExportPanel, wire as wireToday } from './controllers/today.js'

// 面板模板先注入，后面的 `$('panel-…')` 才有元素可取。
mountPanels(document.getElementById('view'))
/* ── subjects ──────────────────────────────────────────── */
export async function loadSubjects() {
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
  document.body.dataset.phase = state.phase
  $('streakChip').textContent = `连续 ${data.streak} 天`
  $('streakChip').className = `chip${data.streak > 0 ? '' : ' warn'}`
  $('archiveBtn').disabled = !state.subjectId
}

/* ── tabs ──────────────────────────────────────────────── */
/* ── 面板骨架屏 ──────────────────────────────────────────
   只在「该面板还没拉过一次数据」时铺 3–5 行 `.skeleton` 占位；
   已有缓存（切回来）直接走原渲染，跳过 120ms 计时器，避免闪烁。 */
const panelLoaded = new Set()
const panelTimers = new Map()

function skeletonHtml(host, rows = 4) {
  const inTable = host?.tagName === 'TBODY'
  return Array.from({ length: rows }, () =>
    inTable
      ? '<tr class="skeleton-row"><td colspan="9"><span class="skeleton"></span></td></tr>'
      : '<li class="skeleton-row"><span class="skeleton"></span></li>').join('')
}

function withSkeleton(key, hostId, load) {
  if (panelLoaded.has(key)) { load(); return }
  const host = $(hostId)
  if (!host || panelTimers.has(key)) { load(); return }
  host.innerHTML = skeletonHtml(host, 4)
  panelTimers.set(key, setTimeout(() => {
    panelTimers.delete(key)
    Promise.resolve(load()).then(() => panelLoaded.add(key)).catch(() => {})
  }, 120))
}

/* ── 搜索框统一接线：实时防抖 + 清空 ──────────────────── */
export function wireSearch(inputId, clearId, fire) {
  const input = $(inputId)
  const clear = $(clearId)
  if (!input || !clear) return
  let timer = 0
  const sync = () => { clear.hidden = input.value === '' }
  input.addEventListener('input', () => {
    sync()
    clearTimeout(timer)
    timer = setTimeout(fire, 120)
  })
  input.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape' || input.value === '') return
    event.stopPropagation()
    input.value = ''
    sync()
    clearTimeout(timer)
    fire()
  })
  clear.addEventListener('click', () => {
    input.value = ''
    sync()
    clearTimeout(timer)
    fire()
    input.focus()
  })
  sync()
}

export function switchTab(tab) {
  state.tab = tab
  for (const b of document.querySelectorAll('#tabs button')) {
    b.setAttribute('aria-selected', String(b.dataset.tab === tab))
  }
  for (const name of ['today', 'audit', 'review', 'cards', 'docs', 'syllabus', 'study', 'mistakes', 'exam', 'stats', 'search']) {
    $(`panel-${name}`).hidden = name !== tab
  }
  if (tab === 'audit' || tab === 'review') {
    withSkeleton('previews', tab === 'audit' ? 'auditPreview' : 'reviewPreview',
      () => loadPreviews().catch((e) => toast(e.message, true)))
  }
  if (tab === 'cards') withSkeleton('cards', 'cardRows', () => loadCardList().catch((e) => toast(e.message, true)))
  if (tab === 'docs') withSkeleton('docs', 'resList', () => loadResources().catch((e) => toast(e.message, true)))
  if (tab === 'syllabus') withSkeleton('syllabus', 'syList', () => loadSyllabus().catch((e) => toast(e.message, true)))
  if (tab === 'study') withSkeleton('study', 'treeList', () => loadTree().catch((e) => toast(e.message, true)))
  if (tab === 'mistakes') withSkeleton('mistakes', 'mkList', () => loadMistakes().catch((e) => toast(e.message, true)))
  if (tab === 'exam') withSkeleton('exam', 'exList', () => loadExams().catch((e) => toast(e.message, true)))
  if (tab === 'stats') withSkeleton('stats', 'stRows', () => loadStats().catch((e) => toast(e.message, true)))
  if (tab === 'search') loadSearchPanel().catch((e) => toast(e.message, true))
  // 分组后 11 个 tab 仍是一行；窄屏被滑出屏幕时把当前项居中带回，避免「切了却看不见」。
  document.querySelector(`#tabs button[data-tab="${tab}"]`)
    ?.scrollIntoView({ behavior: 'smooth', inline: 'center', block: 'nearest' })
}

/**
 * 两侧渐隐只在 `#tabs` 真的还能往那一侧滚时出现，静态宽屏不挂 mask。
 * 用类名而不是改 style，避免下次渲染把 style 覆盖掉。
 */
function syncTabsScroll() {
  const tabs = $('tabs')
  const max = tabs.scrollWidth - tabs.clientWidth
  tabs.classList.toggle('can-left', max > 1 && tabs.scrollLeft > 1)
  tabs.classList.toggle('can-right', max > 1 && tabs.scrollLeft < max - 1)
}

/* Ctrl+K 或非输入态下的「/」：直接跳到「检索」并聚焦搜索框。 */
function focusSearch() {
  switchTab('search')
  const q = $('seQuery')
  if (!q) return
  q.focus()
  q.select?.()
}

/* ── keyboard helper ──────────────────────────────────── */
/* 输入态判定：焦点在字段里时全局快捷键要让位（overlay 内部另有一份）。 */
function typingInField(target) {
  const tag = target?.tagName
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target?.isContentEditable
}

/* 全局跳转到检索：Ctrl+K（mac 记 Cmd+K）或非输入态下的「/」。
   overlay 打开时让位给流内快捷键，避免打断复习。 */
document.addEventListener('keydown', (event) => {
  if (!$('overlay').hidden) return
  const key = String(event.key || '').toLowerCase()
  if ((event.ctrlKey || event.metaKey) && key === 'k') {
    event.preventDefault()
    focusSearch()
    return
  }
  if (key === '/' && !typingInField(event.target)) {
    event.preventDefault()
    focusSearch()
  }
})

/* tab 条滚动时刷新两侧渐隐；窗口尺寸变化后重新量一次。 */
$('tabs').addEventListener('scroll', syncTabsScroll, { passive: true })
window.addEventListener('resize', syncTabsScroll)

/* ── wiring ────────────────────────────────────────────── */
export async function refreshAll() {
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
    document.body.dataset.phase = phase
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
/* 浮层关闭后刷新面板：回调注入，避免 overlay.js 反向 import app.js 造成循环。 */
configureOverlay({ afterClose: () => { refreshAll().catch((e) => toast(e.message, true)) } })

/* 各控制器自己接线：面板挂载完成后调用，避免控制器模块在 import 期碰 DOM。 */
wireToday()
wireAuditReviewCards()
wireDocsSyllabusStudy()
wireMistakesExamStatsSearch()

/* ── boot ──────────────────────────────────────────────── */
renderRich($('sc1'), '状态函数 $dS = \\dfrac{\\delta Q_{rev}}{T}$，吉布斯自由能 $\\Delta G = \\Delta H - T\\Delta S$。')
renderRich($('sc2'), '\\ce{2H2 + O2 -> 2H2O} 与 \\ce{CH3COOH <=> H+ + CH3COO-}')
renderRich($('sc3'), '阿司匹林（乙酰水杨酸）：\n```smiles\nCC(=O)Oc1ccccc1C(=O)O\n```')

syncTabsScroll()

/* 顶栏高度可能随字体/换行变化：把真实高度写进 --header-h，供吸顶工具条使用 */
function syncHeaderH() {
  const top = document.querySelector('.top')
  const height = Math.round(top?.offsetHeight || 0) || 52
  document.documentElement.style.setProperty('--header-h', `${height}px`)
}
syncHeaderH()
if (typeof ResizeObserver === 'function') {
  const top = document.querySelector('.top')
  if (top) new ResizeObserver(syncHeaderH).observe(top)
}

try {
  await refreshAll()
} catch (error) {
  toast(`加载失败：${error.message}`, true)
  $('statGrid').innerHTML = `<div class="empty">加载失败：${esc(error.message)}</div>`
}
