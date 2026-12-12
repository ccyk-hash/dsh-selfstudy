/**
 * 控制器：mistakes-exam-stats-search（U4.1 自 app.js 拆出）。
 * 所有函数按域命名导出；顶层的 DOM 监听收进 `wire()`，由 app.js 在面板挂载后调用。
 */
import { api, API } from '../api.js'
import { $, esc, state, toast, pct, humanBytes, dueText } from '../state.js'
import { drawSmiles, renderRich } from '../render.js'
import { renderMarkdown } from '../md-render.js'
import { vaultUrl } from '../urls.js'
import { uiConfirm, debounce } from '../ui.js'
import { startFlow } from '../overlay.js'
import { loadSubjects, wireSearch, switchTab } from '../app.js'
import { state_docs, loadResources, selectResource, openUnit } from './docs-syllabus-study.js'
import { loadDashboard } from './today.js'

export const SVG_NS = 'http://www.w3.org/2000/svg'
export const CHART_W = 320
export const CHART_H = 150
export function svgEl(name, attrs = {}) {
  const el = document.createElementNS(SVG_NS, name)
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v))
  return el
}
export function newChart(host, label) {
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
export function chartEmpty(host, message) {
  host.textContent = ''
  const p = document.createElement('div')
  p.className = 'chartempty'
  p.textContent = message
  host.appendChild(p)
}
export function drawTrend(host, trend) {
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
export function drawDonut(host, mix) {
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
export function drawBars(host, buckets, label) {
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
export function drawHBars(host, rows, opts = {}) {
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
export function highlight(text, terms) {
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
export function renderHits(data) {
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
export async function openHit(hit) {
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
export async function loadSearchPanel() {
  $('seScopeAll').setAttribute('aria-pressed', String(state.search.scope === 'all'))
  $('seScopeOne').setAttribute('aria-pressed', String(state.search.scope === 'subject'))
  $('seScopeOne').disabled = !state.subjectId
  await refreshIndexStatus()
  if (state.search.data) renderHits(state.search.data)
  $('seQuery').focus()
}
export async function refreshIndexStatus() {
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
export async function runSearchPanel() {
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
export async function rebuildIndex() {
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
export async function loadStats() {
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
export function renderStatsRows(data) {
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
export const mkState = {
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
export function renderErrOptions() {
  const opts = mkState.types.map((t) => `<option value="${esc(t)}">${esc(t)}</option>`).join('')
  $('mkErrType').innerHTML = opts
  $('mkFilterErr').innerHTML = `<option value="">全部错因</option>${opts}`
}
export async function loadMistakeMeta() {
  if (mkState.types.length > 0) return
  const res = await api('mistake/types')
  mkState.types = res.types ?? []
  mkState.threshold = Number(res.threshold ?? 3)
  renderErrOptions()
  $('mkHint').textContent = `同章满 ${mkState.threshold} 题会提醒`
}
export async function loadMistakes() {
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
export function renderMistakes() {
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
export async function explainMistakeRow(mistakeId, noteHost) {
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

export async function writeMistakeNote(m) {
  const text = window.prompt('手写解析（Markdown；留空等于清掉解析）', m.aiNote ?? '')
  if (text === null) return
  await api('mistake/note', { method: 'POST', body: { mistakeId: m.id, aiNote: text } })
  toast(text.trim() === '' ? '已清掉解析' : '解析已保存')
  await loadMistakes()
}

export async function toCard(m) {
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

export function startEditMistake(m) {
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

export function resetMistakeForm() {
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

export async function saveMistake() {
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

export async function deleteMistakeRow(m) {
  const ok = await uiConfirm({
    title: '删除错题',
    message: '已转出的卡片会保留，只删掉这条错题记录。',
    confirmText: '删除',
    danger: true,
  })
  if (!ok) return
  await api('mistake/delete', { method: 'POST', body: { mistakeId: m.id } })
  toast('已删除')
  // 删掉最后一页的唯一一条时回退一页，否则会停在空页上
  if (mkState.list.length === 1 && mkState.offset > 0) mkState.offset -= mkState.limit
  await loadMistakes()
}

/* ── 错题本接线 ───────────────────────────────────────── */
wireSearch('mkSearch', 'mkClear', () => $('mkSearchBtn').click())
// Ctrl+Enter 直接存：错题录入是高频动作，鼠标去点按钮太慢

/** 允许接收粘贴的输入框：题库编辑器与手动出卡都算。 */
export const PASTE_TARGETS = ['ceFront', 'ceBack', 'manFront', 'manBack', 'mkStem']

/**
 * 从剪贴板取图片 → 存盘 → 在光标处插入 Markdown 图片语法。
 *
 * 只处理 `image/*`：文本粘贴必须留给浏览器原生行为，否则用户复制一段
 * 题目文字会被我们吞掉。图片上限与后端一致（12 MB），超限时提示而不是
 * 静默失败——学生需要知道为什么图没进去。
 */
export async function handlePaste(event) {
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
export function insertAtCaret(el, text) {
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


/* ── M3.3 出卷 ─────────────────────────────────────────── */
export const exState = {
  blueprint: null,
  exams: [],
  samples: [],
  creating: false,
}

export function exPhaseLabel(phase) {
  return phase === 'final' ? '期末' : phase === 'midterm' ? '期中' : '平时'
}

/* 样卷下拉：只列本学科的 exam_sample。 */
export async function loadExamSamples() {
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

export function renderBlueprint() {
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

export async function loadBlueprint() {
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

export function renderExams() {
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

export async function loadExams() {
  if (!state.subjectId) return
  await loadExamSamples()
  const data = await api(`exams?subject=${encodeURIComponent(state.subjectId)}`)
  exState.exams = data.exams ?? []
  renderExams()
}

/* 打印走独立窗口：`window.open` 到 `/selfstudy/exam/<id>/print`。 */
export function openExamPrint(examId) {
  const url = `${API.replace(/\/api\/?$/, '')}/exam/${encodeURIComponent(examId)}/print`
  const win = window.open(url, '_blank')
  if (!win) toast('浏览器拦了新窗口，请允许弹出窗口后重试', true)
}

export async function createExam() {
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

export function exportExam(examId, format) {
  const base = API.replace(/\/api\/?$/, '')
  const a = document.createElement('a')
  a.href = `${base}/api/exam/export?id=${encodeURIComponent(examId)}&format=${format}`
  a.download = ''
  document.body.appendChild(a)
  a.click()
  a.remove()
}

export async function deleteExam(examId, title) {
  const ok = await uiConfirm({
    title: `删除「${title}」`,
    message: '卷子删掉后不可恢复；卡片与错题不受影响。',
    confirmText: '删除',
    danger: true,
  })
  if (!ok) return
  await api('exam/delete', { method: 'POST', body: { id: examId } })
  toast('已删除')
  await loadExams()
}



/** 面板挂载后接线。 */
export function wire() {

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

  $('mkStem').addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
      event.preventDefault()
      $('mkAdd').click()
    }
  })

  document.addEventListener('paste', (event) => {
    handlePaste(event).catch((error) => toast(String(error.message ?? error), true))
  })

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
  $('stScopeAll').addEventListener('click', () => {
    state.statsScope = 'all'
    loadStats().catch((e) => toast(e.message, true))
  })
  $('stScopeOne').addEventListener('click', () => {
    state.statsScope = 'subject'
    loadStats().catch((e) => toast(e.message, true))
  })
  $('stRefresh').addEventListener('click', () => loadStats().catch((e) => toast(e.message, true)))
  $('seGo').addEventListener('click', () => runSearchPanel().catch((e) => toast(e.message, true)))
  $('seQuery').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') runSearchPanel().catch((err) => toast(err.message, true))
  })
  wireSearch('seQuery', 'seClear', () => {
    if ($('seQuery').value.trim() === '') { state.search.data = null; $('seHits').innerHTML = ''; return }
    runSearchPanel().catch((e) => toast(e.message, true))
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
  state.statsScope = 'all'
  state.search = { q: '', scope: 'all', data: null, busy: false }
}
