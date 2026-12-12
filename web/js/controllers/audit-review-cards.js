/**
 * 控制器：audit-review-cards（U4.1 自 app.js 拆出）。
 * 所有函数按域命名导出；顶层的 DOM 监听收进 `wire()`，由 app.js 在面板挂载后调用。
 */
import { api } from '../api.js'
import { $, esc, state, toast, pct, humanBytes, dueText } from '../state.js'
import { drawSmiles, renderRich } from '../render.js'
import { renderMarkdown } from '../md-render.js'
import { vaultUrl } from '../urls.js'
import { uiConfirm, debounce } from '../ui.js'
import { startFlow } from '../overlay.js'
import { wireSearch, refreshAll } from '../app.js'
import { loadDashboard } from './today.js'

export const ce = { editing: '', afterSave: null }
export function openCardEditor(card, { afterSave = null } = {}) {
  ce.editing = card?.id ?? ''
  ce.afterSave = afterSave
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
export function closeCardEditor() {
  $('cardModal').hidden = true
  ce.editing = ''
  ce.afterSave = null
}
export async function saveCardEditor() {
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
    // 从审核预览行进来时，回填那一行 / 那一屏（U3.1）
    const after = ce.afterSave
    closeCardEditor()
    await loadCardList()
    await loadDashboard().catch(() => {})
    if (after) await after().catch(() => {})
  } catch (error) { toast(String(error.message ?? error), true) }
}
export async function deleteCardRow(cardId) {
  const ok = await uiConfirm({
    title: '删除卡片',
    message: `复习日志里指向它的记录会一并删除，且不可恢复。\n卡片：${cardId}`,
    confirmText: '删除',
    danger: true,
  })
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
export async function loadCardList() {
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


/** 面板挂载后接线。 */
export let lastAuditGroups = { byChap: [], bySrc: [], pending: 0 }
export let lastAuditCards = []
export function renderAuditGroupOptions() {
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
export async function batchApproveAudit() {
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
export async function loadPreviews() {
  if (!state.subjectId) return
  const [audit, review, groups] = await Promise.all([
    api(`audit-queue?subject=${encodeURIComponent(state.subjectId)}&limit=8`),
    api(`review-queue?subject=${encodeURIComponent(state.subjectId)}&limit=8`),
    api(`audit-groups?subject=${encodeURIComponent(state.subjectId)}`).catch(() => ({ byChap: [], bySrc: [], pending: 0 })),
  ])
  lastAuditGroups = groups ?? { byChap: [], bySrc: [], pending: 0 }
  renderAuditGroupOptions()
  lastAuditCards = audit.cards ?? []
  $('auditPreview').innerHTML = lastAuditCards.length
    ? lastAuditCards.map((c) => `
        <tr data-card="${esc(c.id)}">
          <td>${esc(c.front)}</td><td>${esc(c.back)}</td><td class="mono">${esc(c.chap)}</td>
          <td class="rowops">
            <button class="mini" data-act="approve" title="通过（快捷键 A）" aria-label="通过">✓</button>
            <button class="mini" data-act="reject" title="拒绝（快捷键 X）" aria-label="拒绝">✕</button>
            <button class="mini" data-act="edit" title="编辑这张卡" aria-label="编辑">✎</button>
          </td>
        </tr>`).join('')
    : '<tr><td colspan="4" class="note">没有待审核卡片</td></tr>'
  $('reviewPreview').innerHTML = review.cards.length
    ? review.cards.map((c) => `
        <tr><td>${esc(c.front)}</td><td><span class="spoiler" title="点一下揭晓，再点重新遮住">${esc(c.back)}</span></td><td class="mono">${esc(dueText(c.due))}</td></tr>`).join('')
    : '<tr><td colspan="3" class="note">没有到期卡片</td></tr>'
}

/** 只刷新待审计分组（行内通过/拒绝后不该整屏重排） */
export async function refreshAuditGroups() {
  if (!state.subjectId) return
  try {
    const groups = await api(`audit-groups?subject=${encodeURIComponent(state.subjectId)}`)
    lastAuditGroups = groups ?? { byChap: [], bySrc: [], pending: 0 }
    renderAuditGroupOptions()
  } catch { /* 分组只是批量入口的提示，失败不打断行内操作 */ }
}

/**
 * 审核预览行内三键（U3.1）：✓/✕ 直接落库并局部移除该行，✎ 复用题库的卡片编辑弹窗。
 */

/** 复习预览防剧透：点一下揭晓，再点重新遮住（hover 只是临时预览，见 .spoiler 样式） */


/** 面板挂载后接线。 */

export function wire() {

  $('reviewPreview').addEventListener('click', (event) => {
    const cell = event.target.closest('.spoiler')
    if (!cell) return
    cell.classList.toggle('revealed')
  })
  $('auditPreview').addEventListener('click', async (event) => {
    const btn = event.target.closest('button[data-act]')
    if (!btn) return
    const tr = btn.closest('tr')
    const id = tr?.dataset.card
    if (!id) return
    if (btn.dataset.act === 'edit') {
      const card = lastAuditCards.find((c) => String(c.id) === String(id))
      if (card) openCardEditor(card, { afterSave: () => loadPreviews() })
      return
    }
    const action = btn.dataset.act
    tr.querySelectorAll('button').forEach((b) => { b.disabled = true })
    try {
      await api('audit', { method: 'POST', body: { action, ids: [id] } })
      tr.remove()
      lastAuditCards = lastAuditCards.filter((c) => String(c.id) !== String(id))
      if ($('auditPreview').children.length === 0) {
        $('auditPreview').innerHTML = '<tr><td colspan="4" class="note">没有待审核卡片</td></tr>'
      }
      await loadDashboard().catch(() => {})
      await refreshAuditGroups()
      toast(action === 'approve' ? '已通过（可在题库退回待审）' : '已拒绝（可在题库退回待审）', 'ok')
    } catch (error) {
      tr.querySelectorAll('button').forEach((b) => { b.disabled = false })
      toast(String(error.message ?? error), true)
    }
  })
  $('auditGroupBy').addEventListener('change', renderAuditGroupOptions)
  $('auditBatchApprove').addEventListener('click', () => batchApproveAudit().catch((e) => toast(e.message, true)))
  $('startReview').addEventListener('click', () => startFlow('review').catch((e) => toast(e.message, true)))
  $('cardSearchBtn').addEventListener('click', () => {        state.cards.q = $('cardSearch').value.trim()
    state.cards.audit = $('cardAudit').value
    state.cards.offset = 0
    loadCardList().catch((e) => toast(e.message, true))
  })
  $('cardSearch').addEventListener('keydown', (event) => {
    if (event.key === 'Enter') $('cardSearchBtn').click()
  })
  wireSearch('cardSearch', 'cardClear', () => $('cardSearchBtn').click())
  $('cardNewBtn').addEventListener('click', () => openCardEditor(null))
  $('archiveBtn').addEventListener('click', async () => {
    const current = state.subjects.find((s) => s.id === state.subjectId)
    if (!current) return
    const ok = await uiConfirm({
      title: `归档「${current.name}」`,
      message: '· 本科不再出现在学科下拉里\n· 卡片、复习日志、讲义全部保留\n· 想看归档学科需在接口上带 archived=1',
      confirmText: '归档',
      danger: true,
    })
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
}
