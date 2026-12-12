/**
 * 全屏审核 / 复习浮层（U2.2）
 *
 * 从 app.js 整体搬出：渲染、队列推进、审核动作、评分、撤销与快捷键。
 * 与 app.js 的唯一反向依赖走 `configureOverlay({ afterClose })`，避免循环 import。
 *
 * 修复清单：
 * 1. `#ovProg` 改 1-based，并同步 `#ovProgressBar` 宽度；
 * 2. 编辑态按 Esc 只取消编辑（不关浮层），再按一次才退出；
 * 3. `elapsedMs` 用真实毫秒（上限 600000），不再恒为 0。
 */
import { api } from './api.js'
import { $, state, toast, dueText } from './state.js'
import { renderRich } from './render.js'
import { overlayBlockedByDialog } from './ui.js'

/** 单卡最长计时：挂机切走再回来时不要上报离谱的耗时。 */
const MAX_ELAPSED_MS = 600000

const ov = state.overlay
const hooks = { afterClose: null }

/** app.js 注入「关闭后刷新面板」，避免 overlay.js 反向 import app.js。 */
export function configureOverlay(options = {}) {
  if (typeof options.afterClose === 'function') hooks.afterClose = options.afterClose
  renderDock()
}

function overlayCard() {
  return ov.queue[ov.idx] ?? null
}

/** 每张卡片只在第一次出现时起计时，翻面/重绘不重置。 */
function markShown(card) {
  if (!card) return
  if (ov.shownCardId !== card.id) {
    ov.shownCardId = card.id
    ov.cardShownAt = performance.now()
  }
}

function elapsedMs() {
  const started = Number(ov.cardShownAt) || 0
  if (!started) return 0
  return Math.min(MAX_ELAPSED_MS, Math.max(0, Math.round(performance.now() - started)))
}

function setProgress(done, total) {
  const span = Math.max(1, Number(total) || 0)
  const ratio = total > 0 ? Math.min(1, Math.max(0, done / span)) : 0
  const bar = $('ovProgressBar')
  if (bar) bar.style.width = `${(ratio * 100).toFixed(2)}%`
}

/* ── 底部操作栏 ────────────────────────────────────────── */
function dockButton({ label, hint = '', variant = '', disabled = false, onClick }) {
  const btn = document.createElement('button')
  btn.type = 'button'
  btn.textContent = label
  btn.dataset.variant = variant
  btn.disabled = disabled
  if (hint) {
    btn.title = hint
    btn.setAttribute('aria-label', `${label}（${hint}）`)
  }
  btn.addEventListener('click', onClick)
  return btn
}

function renderDock() {
  const dock = $('ovDock')
  if (!dock) return
  dock.textContent = ''
  const card = overlayCard()
  const editing = !$('ovEdit')?.hidden
  if (!card) {
    dock.appendChild(dockButton({ label: '返回', variant: 'primary', onClick: () => closeFlow() }))
    return
  }
  if (ov.mode === 'audit') {
    dock.append(
      dockButton({ label: '✕ 拒绝', hint: 'X', variant: 'danger', disabled: editing || ov.busy, onClick: () => auditAct('reject') }),
      dockButton({ label: '✎ 编辑', hint: 'E', disabled: editing || ov.busy, onClick: () => auditAct('edit') }),
      dockButton({ label: '✓ 通过', hint: 'A', variant: 'primary', disabled: editing || ov.busy, onClick: () => auditAct('approve') }),
    )
    return
  }
  if (!ov.revealed) {
    dock.append(
      dockButton({ label: '显示答案', hint: '空格', variant: 'primary', disabled: editing || ov.busy, onClick: reveal }),
      dockButton({ label: '✎ 编辑', hint: 'E', disabled: editing || ov.busy, onClick: () => auditAct('edit') }),
      // 撤销常驻：没有可撤销的复习时置灰，而不是让按钮忽隐忽现。
      dockButton({
        label: '↶ 撤销',
        hint: 'U',
        variant: 'danger',
        disabled: editing || ov.busy || !ov.lastGraded,
        onClick: undoLast,
      }),
    )
    return
  }
  const grades = [
    { value: 1, label: '1 · 重来', variant: 'g1' },
    { value: 2, label: '2 · 困难', variant: 'g2' },
    { value: 3, label: '3 · 良好', variant: 'g3' },
    { value: 4, label: '4 · 简单', variant: 'g4' },
  ]
  for (const g of grades) {
    dock.appendChild(dockButton({
      label: g.label,
      hint: `快捷键 ${g.value}`,
      variant: g.variant,
      disabled: editing || ov.busy,
      onClick: () => grade(g.value),
    }))
  }
  dock.append(
    dockButton({
      label: '↶ 撤销',
      hint: 'U',
      disabled: editing || ov.busy || !ov.lastGraded,
      onClick: undoLast,
    }),
    dockButton({ label: '✎ 编辑', hint: 'E', disabled: editing || ov.busy, onClick: () => auditAct('edit') }),
  )
}

/** 请求飞行中：锁住所有操作，避免连点重复提交。 */
function setBusy(value) {
  ov.busy = Boolean(value)
  if (ov.busy) {
    for (const btn of document.querySelectorAll('#ovDock button')) btn.disabled = true
    return
  }
  renderDock()
}

/* ── 渲染 ──────────────────────────────────────────────── */
export function renderOverlay() {
  const card = overlayCard()
  $('ovFront').textContent = ''
  $('ovBackBody').textContent = ''
  $('ovEdit').hidden = true
  ov.editing = false

  if (!card) {
    $('ovMeta').textContent = ''
    $('ovFront').textContent = ov.mode === 'audit' ? '本批审核完成' : '本次复习完成'
    $('ovBack').classList.add('hidden')
    $('ovProg').textContent = `${Math.min(ov.done, ov.queue.length)} / ${ov.queue.length}`
    setProgress(ov.queue.length, ov.queue.length)
    $('ovPrimary').textContent = '返回'
    $('ovPrimary').onclick = () => closeFlow()
    $('ovKeys').innerHTML = ''
    renderDock()
    return
  }

  markShown(card)
  const kindLabel = ov.mode === 'audit' ? '审核' : '复习'
  $('ovTitle').textContent = kindLabel
  $('ovMeta').textContent = [card.chap, card.src, card.kind, card.tags].filter(Boolean).join(' · ')
  renderRich($('ovFront'), card.front)
  renderRich($('ovBackBody'), card.back)
  // 1-based：进队列第一张就是 1 / N。
  $('ovProg').textContent = `${ov.idx + 1} / ${ov.queue.length}`
  setProgress(ov.idx + 1, ov.queue.length)
  $('ovKeys').innerHTML = ov.mode === 'audit'
    ? '<span class="kbd">A</span> 通过 <span class="kbd">X</span> 拒绝 <span class="kbd">E</span> 编辑'
    : ov.revealed
      ? '<span class="kbd">1</span>–<span class="kbd">4</span> 评分 <span class="kbd">U</span> 撤销 <span class="kbd">E</span> 编辑'
      : '<span class="kbd">空格</span> 显示背面 <span class="kbd">E</span> 编辑'

  if (ov.mode === 'audit') {
    $('ovBack').classList.remove('hidden')
    $('ovBack').classList.remove('reveal')
    $('ovPrimary').textContent = '通过 (A)'
    $('ovPrimary').onclick = () => auditAct('approve')
  } else {
    $('ovBack').classList.toggle('hidden', !ov.revealed)
    $('ovBack').classList.toggle('reveal', Boolean(ov.revealed))
    $('ovPrimary').textContent = ov.revealed ? '评分 3 (良好)' : '显示背面 (空格)'
    $('ovPrimary').onclick = () => (ov.revealed ? grade(3) : reveal())
  }
  renderDock()
}

/* ── 队列生命周期 ──────────────────────────────────────── */
export async function startFlow(mode) {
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
  ov.busy = false
  ov.shownCardId = null
  ov.cardShownAt = 0
  $('overlay').hidden = false
  renderOverlay()
  $('ovDock')?.querySelector('button')?.focus?.({ preventScroll: true })
}

export function closeFlow() {
  $('overlay').hidden = true
  ov.mode = null
  ov.queue = []
  ov.idx = 0
  ov.revealed = false
  ov.busy = false
  ov.shownCardId = null
  ov.cardShownAt = 0
  hooks.afterClose?.()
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

/* ── 审核 ──────────────────────────────────────────────── */
export async function auditAct(action) {
  const card = overlayCard()
  if (!card) { closeFlow(); return }
  if (action === 'edit') {
    ov.editing = true
    $('ovEdit').hidden = false
    $('ovEditFront').value = card.front
    $('ovEditBack').value = card.back
    renderDock()
    $('ovEditFront').focus()
    return
  }
  if (ov.busy) return
  setBusy(true)
  try {
    await api('audit', { method: 'POST', body: { action, ids: [card.id] } })
    toast(action === 'approve' ? '已通过' : '已拒绝', action === 'approve' ? 'ok' : 'warn')
    setBusy(false)
    advance()
  } catch (error) {
    setBusy(false)
    toast(error.message, 'danger')
  }
}

function cancelEdit() {
  if ($('ovEdit').hidden) return false
  ov.editing = false
  $('ovEdit').hidden = true
  renderOverlay()
  return true
}

export async function saveEdit() {
  const card = overlayCard()
  if (!card || ov.busy) return
  setBusy(true)
  try {
    await api('audit', {
      method: 'POST',
      body: { action: 'edit', ids: [card.id], front: $('ovEditFront').value, back: $('ovEditBack').value },
    })
    card.front = $('ovEditFront').value
    card.back = $('ovEditBack').value
    ov.editing = false
    $('ovEdit').hidden = true
    setBusy(false)
    renderOverlay()
    toast('已保存', 'ok')
  } catch (error) {
    setBusy(false)
    toast(error.message, 'danger')
  }
}

/* ── 复习 ──────────────────────────────────────────────── */
export function reveal() {
  if (ov.mode !== 'review' || ov.revealed) return
  ov.revealed = true
  renderOverlay()
}

export async function grade(value) {
  const card = overlayCard()
  if (!card) return
  if (!ov.revealed) { reveal(); return }
  if (ov.busy) return
  setBusy(true)
  try {
    const res = await api('grade', {
      method: 'POST',
      body: { cardId: card.id, grade: value, elapsedMs: elapsedMs() },
    })
    ov.lastGraded = { cardId: card.id, reviewId: res.reviewId, front: card.front, back: card.back, meta: card }
    setBusy(false)
    toast(`评分 ${value} · 下次 ${dueText(res.after.due)}`, 'ok')
    advance()
  } catch (error) {
    setBusy(false)
    toast(error.message, 'danger')
  }
}

export async function undoLast() {
  const target = ov.lastGraded
  if (!target) { toast('本批次还没有可撤销的复习', 'warn'); return }
  if (ov.busy) return
  setBusy(true)
  try {
    const res = await api('undo', { method: 'POST', body: { cardId: target.cardId } })
    if (!res.undone) {
      setBusy(false)
      toast(res.reason ?? '撤销失败', 'warn')
      return
    }
    // 把卡片放回用户面前，并让它按「重新看到」计时。
    ov.queue = ov.queue.slice()
    ov.queue.splice(Math.min(ov.idx, ov.queue.length), 0, target.meta)
    ov.idx = Math.min(ov.idx, ov.queue.length - 1)
    ov.revealed = true
    ov.lastGraded = null
    ov.done = Math.max(0, ov.done - 1)
    ov.shownCardId = null
    setBusy(false)
    renderOverlay()
    toast('已撤销，卡片状态已回滚', 'ok')
  } catch (error) {
    setBusy(false)
    toast(error.message, 'danger')
  }
}

/* ── 键盘 ──────────────────────────────────────────────── */
function typingInField(target) {
  const tag = target?.tagName
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target?.isContentEditable
}

document.addEventListener('keydown', (event) => {
  if ($('overlay').hidden) return
  // 确认框 / 灯箱盖在上面时，Esc 归它们处理。
  if (overlayBlockedByDialog()) return

  if (typingInField(event.target)) {
    if (event.key === 'Escape') {
      event.preventDefault()
      // 编辑态只退编辑，浮层保持打开。
      if (cancelEdit()) return
      closeFlow()
      return
    }
    if (event.key === 'Enter' && (event.ctrlKey || event.metaKey) && ov.editing) {
      event.preventDefault()
      saveEdit()
    }
    return
  }

  const key = String(event.key || '').toLowerCase()
  if (event.key === 'Escape') {
    event.preventDefault()
    if (cancelEdit()) return
    closeFlow()
    return
  }
  if (ov.editing) {
    if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
      event.preventDefault()
      saveEdit()
    }
    return
  }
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

/* ── 顶栏接线 ──────────────────────────────────────────── */
$('ovExit').addEventListener('click', closeFlow)
$('ovEditSave').addEventListener('click', () => saveEdit())
$('ovEditCancel').addEventListener('click', () => {
  if (!cancelEdit()) {
    ov.editing = false
    $('ovEdit').hidden = true
    renderOverlay()
  }
})
