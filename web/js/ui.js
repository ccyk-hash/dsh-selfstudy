/**
 * 通用交互基础设施（U2.1）
 *
 * - `uiConfirm`：替代浏览器原生 confirm 的 Promise 版确认弹窗；
 * - `openLightbox` / `closeLightbox`：`figure.shot > img` 的放大查看；
 * - `toast`：从 state.js 转出（第二参数兼容 boolean 与语义字符串）；
 * - `debounce`：搜索/输入防抖。
 *
 * 该模块不依赖 app.js，可被任意面板直接 import。
 */
import { $, toast } from './state.js'

export { toast }

/** 双击/连续按键时常量：弹窗刚打开的这一小段时间内忽略遮罩点击。 */
const BACKDROP_GUARD_MS = 300

/* ── debounce ──────────────────────────────────────────── */
export function debounce(fn, wait = 250) {
  let timer = 0
  const wrapped = (...args) => {
    clearTimeout(timer)
    timer = setTimeout(() => fn(...args), wait)
  }
  wrapped.cancel = () => clearTimeout(timer)
  return wrapped
}

/* 弹层打开期间要屏蔽下层快捷键（overlay 自己也监听 keydown）。 */
export function overlayBlockedByDialog() {
  return !$('confirmModal')?.hidden || !$('imgLightbox')?.hidden
}

/* 焦点归还：元素已被移除或不可聚焦时静默跳过。 */
function restoreFocus(el) {
  if (!el || typeof el.focus !== 'function' || !el.isConnected) return
  try { el.focus({ preventScroll: true }) } catch { /* 元素已不可聚焦 */ }
}

/* ── uiConfirm ─────────────────────────────────────────── */
let confirmResolve = null
let confirmOpenedAt = 0
let confirmReturnFocus = null

/**
 * @param {{ title?: string, message?: string, confirmText?: string, cancelText?: string, danger?: boolean }} opts
 * @returns {Promise<boolean>} 确认为 true；取消 / Esc / 点遮罩为 false
 */
export function uiConfirm({
  title = '确认',
  message = '',
  confirmText = '确认',
  cancelText = '取消',
  danger = false,
} = {}) {
  const modal = $('confirmModal')
  const ok = $('cmConfirmOk')
  const cancel = $('cmConfirmCancel')
  if (!modal || !ok || !cancel) return Promise.resolve(false)

  // 已经有一个在等答案：先把它当作取消收尾，避免 Promise 永远悬着。
  if (confirmResolve) {
    const pending = confirmResolve
    confirmResolve = null
    pending(false)
  }

  $('cmConfirmTitle').textContent = title
  const msg = $('cmConfirmMsg')
  msg.textContent = message
  msg.hidden = !message
  ok.textContent = confirmText
  cancel.textContent = cancelText
  ok.classList.toggle('dangerSolid', Boolean(danger))
  ok.classList.toggle('primary', !danger)

  confirmReturnFocus = document.activeElement
  modal.hidden = false
  confirmOpenedAt = performance.now()
  // 主按钮拿焦点：Enter 直接确认，键盘用户不必再 Tab。
  ok.focus({ preventScroll: true })

  return new Promise((resolve) => {
    const finish = (value) => {
      confirmResolve = null
      modal.hidden = true
      ok.onclick = null
      cancel.onclick = null
      restoreFocus(confirmReturnFocus)
      confirmReturnFocus = null
      resolve(value)
    }
    confirmResolve = finish
    ok.onclick = () => finish(true)
    cancel.onclick = () => finish(false)
  })
}

function finishConfirm(value) {
  if (confirmResolve) confirmResolve(value)
}

/* ── 图片灯箱 ──────────────────────────────────────────── */
let lightboxReturnFocus = null

export function openLightbox(src, alt = '') {
  const box = $('imgLightbox')
  const img = $('lbImg')
  if (!box || !img || !src) return
  lightboxReturnFocus = document.activeElement
  img.src = src
  img.alt = alt
  box.hidden = false
  box.classList.add('show')
  $('lbClose')?.focus({ preventScroll: true })
}

export function closeLightbox() {
  const box = $('imgLightbox')
  if (!box || box.hidden) return
  box.hidden = true
  box.classList.remove('show')
  $('lbImg').src = ''
  restoreFocus(lightboxReturnFocus)
  lightboxReturnFocus = null
}

/* 事件委托：卡片/讲义里的贴图统一走灯箱，不必逐个绑监听。 */
document.addEventListener('click', (event) => {
  const img = event.target instanceof HTMLImageElement ? event.target : null
  if (!img) return
  if (img.id === 'lbImg') return
  const fig = img.closest('figure.shot')
  if (!fig) return
  event.preventDefault()
  openLightbox(img.currentSrc || img.src, img.alt)
})

$('lbClose')?.addEventListener('click', closeLightbox)

// 点遮罩关闭；点图片本身不关（放大看细节时容易误触）。
$('imgLightbox')?.addEventListener('click', (event) => {
  if (event.target === $('imgLightbox')) closeLightbox()
})

/* ── 统一 Esc：先关确认框，再关灯箱；都关掉后让事件继续往下走 ── */
document.addEventListener(
  'keydown',
  (event) => {
    if (event.key !== 'Escape') return
    if (confirmResolve) {
      event.preventDefault()
      event.stopPropagation()
      finishConfirm(false)
      return
    }
    if (!$('imgLightbox')?.hidden) {
      event.preventDefault()
      event.stopPropagation()
      closeLightbox()
    }
  },
  true,
)

/* 遮罩点击取消：打开后 BACKDROP_GUARD_MS 内忽略，避免双击/连点把弹窗顺手关掉。 */
$('confirmModal')?.addEventListener('click', (event) => {
  if (event.target !== $('confirmModal')) return
  if (performance.now() - confirmOpenedAt < BACKDROP_GUARD_MS) return
  finishConfirm(false)
})
