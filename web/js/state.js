export const $ = (id) => document.getElementById(id)
export const esc = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c])

export const state = {
  subjects: [],
  subjectId: localStorage.getItem('selfstudy.subject') ?? '',
  phase: 'normal',
  tab: 'today',
  dash: null,
  cards: { offset: 0, limit: 25, total: 0, q: '', audit: '' },
  overlay: { mode: null, queue: [], idx: 0, revealed: false, lastGraded: null, done: 0, editing: false },
}

let toastTimer = 0
export function toast(message, isError = false) {
  const el = $('toast')
  el.textContent = message
  el.className = `toast show${isError ? ' err' : ''}`
  clearTimeout(toastTimer)
  toastTimer = setTimeout(() => { el.className = 'toast' }, isError ? 4200 : 2000)
}

export const pct = (v) => (v === null || v === undefined ? '—' : `${Math.round(v * 100)}%`)
export const humanBytes = (n) => {
  const v = Number(n) || 0
  if (v < 1024) return `${v} B`
  if (v < 1024 * 1024) return `${(v / 1024).toFixed(1)} KB`
  return `${(v / 1024 / 1024).toFixed(1)} MB`
}
export function dueText(due) {
  const days = (Number(due) - Date.now() / 1000) / 86400
  if (days <= 0) return '现在'
  if (days < 1) return `${Math.round(days * 24)} 小时后`
  return `${Math.round(days)} 天后`
}
