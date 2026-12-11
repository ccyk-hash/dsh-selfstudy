/**
 * 面板模板装配器。
 *
 * `web/index.html` 只保留骨架（顶栏 + 页签 + 空 `<main>`），11 个面板各自是
 * 一个 ESM 模板模块，浏览器刷新即生效——没有打包、没有构建步骤。
 * 与 `app.js` 的约定：模块求值时**先**注入，之后代码才能 `$('panel-xxx')`。
 */
import today from './today.js'
import audit from './audit.js'
import review from './review.js'
import cards from './cards.js'
import docs from './docs.js'
import syllabus from './syllabus.js'
import study from './study.js'
import mistakes from './mistakes.js'
import exam from './exam.js'
import stats from './stats.js'
import search from './search.js'

/** 页签顺序，与 `#tabs` 里 `data-tab` 的排列一致。 */
export const PANEL_ORDER = Object.freeze([
  'today', 'audit', 'review', 'cards', 'docs', 'syllabus',
  'study', 'mistakes', 'exam', 'stats', 'search',
])

const TEMPLATES = { today, audit, review, cards, docs, syllabus, study, mistakes, exam, stats, search }

/**
 * 把全部面板模板注入 `<main id="view">`。
 * @param {HTMLElement | null} host
 * @returns {HTMLElement | null}
 */
export function mountPanels(host) {
  if (!host) return null
  if (host.dataset.panelsMounted === '1') return host
  host.innerHTML = PANEL_ORDER.map((name) => TEMPLATES[name]).join('\n')
  host.dataset.panelsMounted = '1'
  return host
}
