/**
 * 控制器：today（U4.1 自 app.js 拆出）。
 * 所有函数按域命名导出；顶层的 DOM 监听收进 `wire()`，由 app.js 在面板挂载后调用。
 */
import { api, API } from '../api.js'
import { $, esc, state, toast, pct, humanBytes, dueText } from '../state.js'
import { drawSmiles, renderRich } from '../render.js'
import { renderMarkdown } from '../md-render.js'
import { vaultUrl } from '../urls.js'
import { uiConfirm, debounce } from '../ui.js'
import { startFlow } from '../overlay.js'
import { switchTab } from '../app.js'
import { loadSubjects } from '../app.js'

export async function loadDashboard() {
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

export async function loadBackups() {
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


export function fillExportScope() {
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
export async function loadExportPanel() {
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
export function doExport(format) {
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
/* 运维区折叠：默认收起，用户展开后记住选择（U3.1） */
export const TODAY_MAINT_KEY = 'dsh_today_maint'

/** 面板挂载后恢复上次的展开态（模块顶层拿不到 DOM）。 */
function restoreTodayMaint() {
  const box = $('todayMaint')
  if (!box) return
  try {
    if (localStorage.getItem(TODAY_MAINT_KEY) === 'open') box.open = true
  } catch { /* 隐私模式禁写 storage，保持默认收起 */ }
}

export function wire() {
  restoreTodayMaint()
  $('todayMaint')?.addEventListener('toggle', (event) => {
    try {
      localStorage.setItem(TODAY_MAINT_KEY, event.target.open ? 'open' : 'closed')
    } catch { /* 同上，静默降级为不持久化 */ }
  })
  $('expCsv').addEventListener('click', () => doExport('csv'))
  $('expMd').addEventListener('click', () => doExport('md'))
  $('expApkg').addEventListener('click', () => doExport('apkg'))
  $('expTex').addEventListener('click', () => doExport('tex'))
}
