/**
 * 阶段策略（M3.1）：把「学科当前处于哪个阶段」翻译成复习队列的过滤与排序规则。
 *
 * 计划 §3.1 要求：切入冲刺后 `desired_retention=0.95`、FSRS **仅推 `weight > 0`
 * 考纲内卡片并按权重降序优先**；切回 `normal` 恢复全量。
 *
 * 三个口径上的坑，这里一次说清：
 *
 * 1. **空考纲不等于「全部排除」。** 真实库里 `topic_weights` 可能是 0 行（还没录
 *    考纲）。若严格按字面过滤，切到 `final` 后队列会直接空掉，学生连已通过的卡都
 *    复习不了——那是把「没录考纲」误判成「考纲里什么都没有」。所以：整科一条权重
 *    都没有时**退化为全量**，并在返回值里带 `notice` 让 UI 明说。
 * 2. **`weight = 0` 永远排除。** 这是考纲里被显式划掉的内容，与 `normal` 无关。
 * 3. **未命中的单元按默认 2 档。** 与 `course.js` 的 `weightOfUnit` 同一口径，
 *    否则「自学树里有这节课」和「复习队列里有这张卡」会互相矛盾。
 *
 * 保留率只对 `final` 生效（`midterm` 仍是 0.9）——`fsrs.js` 的 `RETENTION`
 * 常量不动，`verify-fsrs.mjs` 的逐例比对门禁因此保持全绿。
 */

import { WEIGHT_PHASES, weightOfUnit } from './course.js'

/** 冲刺阶段的目标保留率。`normal`/`midterm` 用 `fsrs.js` 的默认 0.9。 */
export const SPRINT_RETENTION = 0.95

/** 只有 `final` 收紧保留率；`midterm` 维持 0.9。 */
export const RETENTION_PHASES = ['final']

/** 未命中考纲的单元按「常规」2 档计。 */
export const DEFAULT_WEIGHT = 2

const PHASES = ['normal', 'midterm', 'final']

/**
 * 读一个学科当前阶段（不信任客户端传来的值）。
 * @param {any} db
 * @param {string} subjectId
 * @returns {'normal'|'midterm'|'final'}
 */
export function readPhase(db, subjectId) {
  const row = db.prepare('SELECT study_phase FROM subjects WHERE id = ?').get(subjectId)
  const phase = String(row?.study_phase ?? 'normal')
  return PHASES.includes(phase) ? phase : 'normal'
}

/**
 * 当前学科的复习策略。
 *
 * `phaseOverride` 让**只读查询**按另一个阶段的口径算一遍（agent 的
 * `study_due`、`/study due <学科> <阶段>` 用），不改写学科的 `study_phase`：
 * 静默改阶段会让「今日」页的数字和学生刚看到的对不上。
 *
 * @param {any} db
 * @param {string} subjectId
 * @param {'normal'|'midterm'|'final'} [phaseOverride] - 省略/非法时用学科当前阶段
 * @returns {{
 *   subjectId: string,
 *   phase: 'normal'|'midterm'|'final',
 *   retention: number,
 *   weighted: boolean,
 *   weightRows: number,
 *   notice: string,
 *   weightOfCard: (card: { unitId?: string, unit_id?: string }) => number,
 * }}
 */
export function phasePolicy(db, subjectId, phaseOverride) {
  const phase = PHASES.includes(String(phaseOverride ?? ''))
    ? String(phaseOverride)
    : readPhase(db, subjectId)
  const retention = RETENTION_PHASES.includes(phase) ? SPRINT_RETENTION : 0.9

  // 只有冲刺阶段才读考纲；`normal` 下不查表，避免每次复习多一次扫描。
  if (!WEIGHT_PHASES.includes(phase)) {
    return {
      subjectId,
      phase,
      retention,
      weighted: false,
      weightRows: 0,
      notice: '',
      weightOfCard: () => DEFAULT_WEIGHT,
    }
  }

  const rows = db.prepare(`
    SELECT unit_id AS unitId, topic_name AS topic, weight
      FROM topic_weights WHERE subject_id = ? AND phase = ?
  `).all(subjectId, phase)

  const weightRows = rows.length
  const weighted = weightRows > 0

  // 单元标题要参与「按标题最长匹配」的兜底，所以整表读一次（一科几十到几百行）。
  const units = db.prepare(`
    SELECT u.id, u.title
      FROM resource_units u
      JOIN resources r ON r.id = u.resource_id
     WHERE r.subject_id = ?
  `).all(subjectId)

  /** @type {Map<string, number>} */
  const byUnit = new Map()
  for (const unit of units) {
    const hit = weightOfUnit(rows, unit)
    byUnit.set(String(unit.id), Number(hit.weight))
  }

  const weightOfCard = (card) => {
    const unitId = String(card?.unitId ?? card?.unit_id ?? '')
    if (unitId === '') return DEFAULT_WEIGHT
    const w = byUnit.get(unitId)
    return w === undefined ? DEFAULT_WEIGHT : w
  }

  return {
    subjectId,
    phase,
    retention,
    weighted,
    weightRows,
    notice: weighted
      ? ''
      : `本学科 ${phase} 阶段还没有录入考纲权重，已退化为全量复习；录入权重后才会按 weight>0 过滤。`,
    weightOfCard,
  }
}

/**
 * 一张卡是否进当前阶段的复习队列。
 *
 * `weight = 0` 是唯一的硬性排除条件：它表示考纲里明确不考。
 * @param {ReturnType<typeof phasePolicy>} policy
 * @param {any} card
 */
export function inScope(policy, card) {
  if (!policy.weighted) return true
  return policy.weightOfCard(card) > 0
}

/**
 * 按「权重降序 → 到期时间 → id」排序。
 *
 * 权重只在加权阶段才有意义；`normal` 下保持 FSRS 原本的 `due, id` 顺序，
 * 免得「平时」的队列看起来也在按考纲挑卡。
 *
 * @param {ReturnType<typeof phasePolicy>} policy
 * @param {any[]} cards
 */
export function sortForPhase(policy, cards) {
  const out = cards.slice()
  if (!policy.weighted) {
    out.sort((a, b) => (a.due - b.due) || String(a.id).localeCompare(String(b.id)))
    return out
  }
  out.sort((a, b) => {
    const w = policy.weightOfCard(b) - policy.weightOfCard(a)
    if (w !== 0) return w
    const d = a.due - b.due
    if (d !== 0) return d
    return String(a.id).localeCompare(String(b.id))
  })
  return out
}
