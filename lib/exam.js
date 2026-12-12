/**
 * 考前出卷（M3.3）。
 *
 * 计划 §3.3 要的东西：
 *
 * 1. `study_exams` 落库（表已在 `db.js` 建好，这里只写读写）；
 * 2. 按 `考纲权重 × (1 + 错题系数)` 预填蓝图 —— 高权重、错题多的章节在卷面
 *    上占更多题；
 * 3. 可关联一份 `exam_sample` 样卷（借它的题型顺序与题量），也可以不关联，
 *    纯按蓝图微调；
 * 4. 独立窗口 `/selfstudy/exam/<id>/print` 出 A4 打印页；
 * 5. 预留 `.tex` / `.md` 导出；
 * 6. 答案页「记入错题」一键回流 `mistakes`。
 *
 * 三条设计约束，先讲清楚，因为它们决定了实现形状：
 *
 * 1. **出卷不依赖模型。** 蓝图是纯算术（权重、错题数、卡数都是库里的既有
 *    事实），题目从该章节的 `cards` 里取。宿主没挂 LLM 时出卷仍然 100% 可用，
 *    这与 M2.3「无模型下离线阅读与手动出卡可用」是同一条原则。AI 只可能用来
 *    润色题干，不是出卷的前置条件，所以这里根本不调用它。
 * 2. **蓝图是快照，不是视图。** 出卷那一刻的权重与错题数写进 `blueprint_json`，
 *    之后改考纲、记新错题都不会回头改写一份已经出的卷子——考完复盘时要看的
 *    是「当时为什么这么配题」。
 * 3. **错题回流只写 `mistakes`，不动卷子。** 卷子是历史记录，错题本是学习
 *    状态的账本，两者的生命周期不同。
 */

import { createHash, randomBytes } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { basename, join, sep } from 'node:path'

import { WEIGHT_PHASES, weightOfUnit } from './course.js'
import { listTopicWeights } from './ai.js'
import { createMistake, ERR_TYPES, CHAP_ALERT_THRESHOLD } from './mistakes.js'
import { stripFrontmatter } from './md-normalizer.js'
import { resolveChapterKey } from './syllabus-miner.js'

/** 每 3 道同章错题给蓝图加一份「1 倍」加成，最多加到 2 倍。 */
export const MISTAKE_STEP = CHAP_ALERT_THRESHOLD
export const MISTAKE_FACTOR_CAP = 2

/** 默认题量：期中 20、期末 30，`normal` 阶段按 20。 */
export const DEFAULT_TOTAL = { midterm: 20, final: 30, normal: 20 }

/** 题型档：卡片 `kind` → 卷面题型标签。 */
export const KIND_TO_TYPE = {
  def: '名词解释',
  term: '名词解释',
  fact: '简答',
  note: '简答',
  qa: '计算',
}

/** 卷面题型顺序（也是没有样卷时的默认配比）。 */
export const TYPE_ORDER = ['名词解释', '简答', '计算']

/** 默认题型配比；有样卷时按样卷实测比例替换。 */
export const TYPE_RATIO = { 名词解释: 0.3, 简答: 0.45, 计算: 0.25 }

const nowSec = () => Date.now() / 1000

/** `第10章_脂质和生物膜 · 第10章_批次1` → `第10章_脂质和生物膜`。 */
export function chapterOf(title) {
  const head = String(title ?? '').split('·')[0]
  return head.trim()
}

/** 错题数 → 加成系数。0 道 = 1.0，3 道 = 2.0，6 道及以上封顶 3.0。 */
export function mistakeFactor(count) {
  const n = Math.max(0, Number(count) || 0)
  return 1 + Math.min(n / MISTAKE_STEP, MISTAKE_FACTOR_CAP)
}

/**
 * 把 `count` 道题按 `share` 分到各段，用最大余数法保证总数正好等于 `total`。
 *
 * 单独抽出来是因为它是最容易被写错的一步：先取整再补差会系统性偏向前面的段，
 * 而最大余数法在总数小（20 题分 8 段）时也不会丢掉一道题。
 *
 * @param {{ share: number, eligible: boolean }[]} rows
 * @param {number} total
 * @returns {number[]}
 */
export function allocateCounts(rows, total) {
  const n = Math.max(0, Math.floor(Number(total) || 0))
  const weights = rows.map((r) => (r.eligible ? Math.max(0, Number(r.share) || 0) : 0))
  const sum = weights.reduce((a, b) => a + b, 0)
  if (n === 0 || sum <= 0) return rows.map(() => 0)

  const exact = weights.map((w) => (w / sum) * n)
  const out = exact.map((v) => Math.floor(v))
  let left = n - out.reduce((a, b) => a + b, 0)
  const order = exact
    .map((v, i) => ({ i, frac: v - Math.floor(v), w: weights[i] }))
    .filter((r) => r.w > 0)
    .sort((a, b) => b.frac - a.frac || b.w - a.w || a.i - b.i)
  for (let k = 0; left > 0 && k < order.length; k += 1) {
    out[order[k].i] += 1
    left -= 1
  }
  // 段数多于题量时最大余数法也会漏，按 share 从大到小补到 eligible 段。
  if (left > 0) {
    const rest = order.slice()
    for (let k = 0; left > 0 && k < rest.length; k += 1) {
      out[rest[k].i] += 1
      left -= 1
    }
  }
  // 每个可考段至少 1 题：题量够的时候不允许出现「权重 3 却 0 题」。
  const eligibleIdx = weights.map((w, i) => (w > 0 ? i : -1)).filter((i) => i >= 0)
  if (n >= eligibleIdx.length) {
    for (const i of eligibleIdx) {
      if (out[i] > 0) continue
      const donor = out
        .map((v, j) => ({ j, v }))
        .filter((r) => r.v > 1)
        .sort((a, b) => b.v - a.v)[0]
      if (!donor) break
      out[donor.j] -= 1
      out[i] += 1
    }
  }
  return out
}

/**
 * 把因「卡不够」被削掉的题量回流给还有余量的章节。
 *
 * 没有这一步，`total=30` 在一章缺卡时会静默出成 25 题：被削掉的名额凭空
 * 消失，卷面比承诺的短，而且缺在权重最高的那一章最容易被忽略。回流按
 * `score` 从大到小补，每轮只补一章，直到补齐或所有章节都吃满。
 *
 * @param {{ chapter: string, count: number, cards: number, score: number, eligible: boolean }[]} sections
 * @param {number} total
 */
function redistribute(sections, total) {
  let deficit = Math.max(0, total - sections.reduce((sum, s) => sum + s.count, 0))
  if (deficit === 0) return
  const order = sections
    .filter((s) => s.eligible && s.count < s.cards)
    .sort((a, b) => b.score - a.score || b.cards - a.cards)
  // 每轮每个有余量的章节最多 +1，循环到补齐为止——这样回流也按 score 分摊，
  // 不会因为某章库存大就一口气吃掉全部缺口。
  let guard = 0
  while (deficit > 0 && order.length > 0 && guard < 1000) {
    guard += 1
    let moved = false
    for (const s of order) {
      if (deficit === 0) break
      if (s.count >= s.cards) continue
      s.count += 1
      deficit -= 1
      moved = true
    }
    if (!moved) break
  }
}

/**
 * 找到与单元对应的权重行本体（`weightOfUnit` 只回权重，拿不到 `evidence`）。
 *
 * 匹配规则必须与 `course.js` 的 `weightOfUnit` 完全一致，否则「树里显示的星级」
 * 与「出卷用的证据」会指向两行不同的权重，章节倾斜就自相矛盾了。
 *
 * @param {Array<any>} rows
 * @param {{ id: string, title: string }} unit
 * @returns {any|null}
 */
function matchWeightRow(rows, unit) {
  if (!Array.isArray(rows) || rows.length === 0) return null
  const bare = String(unit.title ?? '').replace(/^[\s第\d]+[章节]\s*/u, '').trim()
  let best = null
  let bestScore = -1
  for (const row of rows) {
    const hit =
      row.unitId === unit.id ||
      row.topic === unit.title ||
      (bare !== '' && row.topic === bare) ||
      (row.topic !== '' && (unit.title.includes(row.topic) || (bare !== '' && bare.includes(row.topic))))
    if (!hit) continue
    const score = row.unitId === unit.id ? 1e6 + row.topic.length : row.topic.length
    if (score > bestScore) {
      bestScore = score
      best = row
    }
  }
  return best
}

/** 读一个学科的章节快照：章节名 → { weight, units, cards, mistakes }。 */
/**
 * 章键 → 人类可读章名（考纲 v2 S4 续：让课件的章归属能进入蓝图）。
 *
 * 口径：优先教材，其次笔记/课件；只认带显式章标记的单元标题，保留原后缀
 * （`第9章_糖类` 原样返回），这样「原本就带章的教材桶」章名 100% 不变。
 * 只有纯靠 `chapter_hint` 建立、全科找不到带章标题的键，才退化成 `第N章`。
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string} subjectId
 * @returns {Map<string, string>} chNN / appendix → 章名
 */
export function buildChapterLabelMap(db, subjectId) {
  const rows = db.prepare(`
    SELECT u.title AS title, r.doc_role AS doc_role
      FROM resource_units u
      JOIN resources r ON r.id = u.resource_id
     WHERE r.subject_id = ? AND r.status <> 'archived'
     ORDER BY CASE r.doc_role WHEN 'textbook' THEN 0 WHEN 'notes' THEN 1
                              WHEN 'slides' THEN 2 ELSE 3 END, u.seq
  `).all(subjectId)

  const map = new Map()
  for (const row of rows) {
    const { chapterKey } = resolveChapterKey({ title: row.title }, {})
    if (chapterKey === 'misc' || map.has(chapterKey)) continue
    map.set(chapterKey, chapterOf(row.title))
  }
  // 兜底命名：ch00 → 绪论，其余 → 第N章。
  for (const [key, label] of map) {
    if (!label || label === '.') map.set(key, key === 'ch00' ? '绪论' : `第${Number(key.slice(2))}章`)
  }
  return map
}

function chapterSnapshot(db, subjectId, phase) {
  const weighted = WEIGHT_PHASES.includes(phase)
  const rows = weighted ? listTopicWeights(db, { subjectId, phase }) : []
  const labelMap = buildChapterLabelMap(db, subjectId)

  const units = db.prepare(`
    SELECT u.id, u.title, u.unit_type, u.char_count, u.file_rel_path,
           r.doc_role, r.id AS resource_id, r.title AS resource_title,
           r.vault_rel_dir, r.chapter_hint
      FROM resource_units u
      JOIN resources r ON r.id = u.resource_id
     WHERE r.subject_id = ? AND r.status <> 'archived'
     ORDER BY u.seq
  `).all(subjectId)

  const chapters = new Map()
  const ensure = (name) => {
    const key = name === '' ? '.' : name
    if (!chapters.has(key)) {
      chapters.set(key, {
        chapter: key, units: [], weight: 0, weightSource: 'default',
        cards: 0, mistakes: 0, charCount: 0,
        // S3.1：真题证据聚合。`examScore` 是各单元 `exam_score` 之和，
        // `typeCounts` 是 `evidence_json.questionTypes` 的频次表——
        // 章级只留「哪些题型在这儿反复考」，具体理由留在单元级。
        examScore: 0, typeCounts: new Map(), evidences: 0,
      })
    }
    return chapters.get(key)
  }

  for (const unit of units) {
    // 章归属走与挖矿同一条六级兜底；课件因此能并进教材的章桶，
    // 否则 `chapter_hint` 配好了也进不了蓝图（Q3 的「最后一公里」）。
    const { chapterKey } = resolveChapterKey(unit, {
      title: unit.resource_title,
      vaultRelDir: unit.vault_rel_dir,
      chapterHint: unit.chapter_hint,
    })
    const name = chapterKey === 'misc'
      ? chapterOf(unit.title)
      : (labelMap.get(chapterKey) ?? (chapterKey === 'appendix' ? '附录' : chapterOf(unit.title)))
    const row = ensure(name)
    row.units.push({ id: unit.id, title: unit.title, docRole: unit.doc_role })
    // 章节篇幅：`char_count` 之和。没有权重行时靠它决定「这一章该出几道题」。
    row.charCount += Number(unit.char_count ?? 0)
    if (weighted) {
      const hit = matchWeightRow(rows, { id: unit.id, title: unit.title })
      const w = hit === null
        ? { weight: 2, source: 'default' }
        : { weight: hit.weight, source: 'phase' }
      // 章节权重取该章内最高单元权重：一章里有一节标了「必考」，整章都算必考。
      if (w.weight > row.weight) {
        row.weight = w.weight
        row.weightSource = w.source
      } else if (row.weight === 0 && w.weight === 0) {
        row.weightSource = w.source
      }
      // 证据聚合贴着命中行做：只统计真正挂在这一章单元上的权重行。
      if (hit !== null) {
        row.examScore += Number(hit.examScore ?? 0)
        const types = Array.isArray(hit.evidence?.questionTypes) ? hit.evidence.questionTypes : []
        if (types.length > 0) row.evidences += 1
        for (const type of types) {
          const key = String(type ?? '').trim()
          if (key === '') continue
          row.typeCounts.set(key, (row.typeCounts.get(key) ?? 0) + 1)
        }
      }
    } else {
      row.weight = 2
      row.weightSource = 'default'
    }
  }

  for (const card of db.prepare(`
    SELECT chap, COUNT(*) AS n FROM cards
     WHERE subject_id = ? AND audit <> 'rejected'
     GROUP BY chap
  `).all(subjectId)) {
    const row = ensure(String(card.chap ?? '.'))
    row.cards = Number(card.n ?? 0)
  }

  for (const mk of db.prepare(`
    SELECT chap, COUNT(*) AS n FROM mistakes WHERE subject_id = ? GROUP BY chap
  `).all(subjectId)) {
    const row = ensure(String(mk.chap ?? '.'))
    row.mistakes = Number(mk.n ?? 0)
  }

  // 整门课**一条权重行都没有**时，用篇幅（`char_count`）定档：最长的一章给
  // 3 档、中位给 2 档、其余 1 档。没有这一步，一门还没打过星的课所有章节都是
  // 2 档，题量平均撒开，「重点章节」在卷面上完全看不出来。
  if (weighted && rows.length === 0) {
    const tally = [...chapters.values()].filter((row) => row.charCount > 0)
    if (tally.length > 0) {
      const maxChar = Math.max(...tally.map((row) => row.charCount))
      for (const row of tally) {
        const ratio = row.charCount / maxChar
        row.weight = ratio >= 0.6 ? 3 : ratio >= 0.25 ? 2 : 1
        row.weightSource = 'char_count'
      }
    }
  }

  // 没有权重行的章节按 2 档（与 `weightOfUnit` 的缺省一致），不悄悄给 0。
  //
  // 但**只有卡片、没有单元的章节**（`chap` 为空/`.` 的那一堆）不能按「没有
  // 权重行」处理：它压根没有 unit 可以挂权重，若沿用 0 就永久不可考。真实库里
  // `fact`/`term` 两类卡片恰好全落在 `.` 这一章，一旦被排除，任何卷子都只剩
  // `def`，卷面退化成纯名词解释——题型配比再准也救不回来。所以这里给有卡片
  // 的章节补一档默认权重。
  for (const row of chapters.values()) {
    if (!weighted) row.weight = 2
    else if (row.units.length > 0 && row.weight === 0 && row.weightSource === 'default') row.weight = 2
    else if (row.units.length === 0 && row.cards > 0 && row.weight === 0) {
      row.weight = 2
      row.weightSource = 'default'
    }
  }

  return chapters
}

/**
 * 样卷的骨架：题型顺序 + 每型题量。
 *
 * 样卷是 HTML（`exam_sample` 单元的 vault 形态），`<h2>` 里写「二、单项选择
 * （10 题）」这种标题，所以题型与题量都能从标题里读出来。读不出就返回空骨架，
 * 调用方退回默认配比——样卷坏了不该让出卷失败。
 *
 * @param {string} html
 */
export function sampleOutline(html) {
  const source = String(html ?? '')
  const heads = [...source.matchAll(/<h2[^>]*>([\s\S]*?)<\/h2>/gi)]
    .map((m) => m[1].replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ').trim())
    .filter((t) => t !== '')
  const types = []
  for (const head of heads) {
    const type = TYPE_ORDER.find((t) => head.includes(t)) ?? null
    if (type === null) continue
    if (types.some((t) => t.type === type)) continue
    const num = head.match(/(\d+)\s*题/)
    types.push({ type, count: num ? Number(num[1]) : null, heading: head })
  }
  return types
}

/**
 * 预填蓝图。
 *
 * `score = 权重 × (1 + 错题系数)`；`share = score / Σscore`；题量用最大余数法
 * 分配到正好 `total` 题。样卷只影响题型顺序与题量提示，不改章节权重。
 *
 * @param {any} db
 * @param {{ subjectId: string, phase?: string, sampleResourceId?: string, total?: number,
 *   sampleHtml?: string }} opts
 */
export function buildBlueprint(db, opts) {
  const subjectId = String(opts?.subjectId ?? '')
  if (!subjectId) throw new Error('subjectId 必填')
  const subject = db.prepare('SELECT id, name, study_phase FROM subjects WHERE id = ?').get(subjectId)
  if (!subject) throw new Error(`学科不存在：${subjectId}`)

  const phase = String(opts?.phase ?? '') || String(subject.study_phase ?? 'normal')
  const total = Math.min(Math.max(Number(opts?.total) || DEFAULT_TOTAL[phase] || DEFAULT_TOTAL.normal, 1), 200)
  const chapters = chapterSnapshot(db, subjectId, phase)

  const sections = [...chapters.values()]
    .map((row) => {
      const factor = mistakeFactor(row.mistakes)
      // 章级题型画像：频次降序，最多留 4 种。这是「这一章爱考什么」的直接答案，
      // 也是 S3.1 要求的「题型倾斜信息」唯一载体（本仓库出卷是纯算术，
      // 没有 AI 命题环节——见计划文档「实现注记 · S3」）。
      const questionTypes = [...row.typeCounts.entries()]
        .map(([type, count]) => ({ type, count }))
        .sort((a, b) => b.count - a.count || a.type.localeCompare(b.type, 'zh'))
        .slice(0, 4)
      return {
        chapter: row.chapter,
        units: row.units,
        weight: row.weight,
        weightSource: row.weightSource,
        cards: row.cards,
        mistakes: row.mistakes,
        mistakeFactor: Number(factor.toFixed(3)),
        score: Number((row.weight * factor).toFixed(3)),
        eligible: row.weight > 0 && row.cards > 0,
        examScore: row.examScore,
        evidences: row.evidences,
        questionTypes,
        topTypes: questionTypes.map((t) => t.type),
        promptHint: questionTypes.length === 0
          ? ''
          : `真题高频题型：${questionTypes.map((t) => `${t.type}×${t.count}`).join('、')}`,
      }
    })
    // 分数相同时用真题证据做**次序**上的加码（不改 `score` 公式本身，
    // 免得老断言的占比数字全变）：同样必考的章，真题考得多的排在前面。
    .sort((a, b) =>
      b.score - a.score ||
      b.examScore - a.examScore ||
      b.weight - a.weight ||
      a.chapter.localeCompare(b.chapter))

  const sumScore = sections.reduce((sum, s) => sum + (s.eligible ? s.score : 0), 0)
  for (const s of sections) {
    s.share = sumScore > 0 ? Number(((s.eligible ? s.score : 0) / sumScore).toFixed(4)) : 0
  }
  const counts = allocateCounts(sections, total)
  sections.forEach((s, i) => {
    s.count = counts[i]
    // 卡不够就按卡数封顶，并把缺口标出来，而不是让卷面出现空题。
    s.shortfall = Math.max(0, s.count - s.cards)
    if (s.count > s.cards) s.count = s.cards
  })
  redistribute(sections, total)

  const sample = String(opts?.sampleResourceId ?? '')
  let sampleTypes = []
  if (sample !== '') {
    const row = db.prepare('SELECT id, doc_role, subject_id FROM resources WHERE id = ?').get(sample)
    if (!row || row.subject_id !== subjectId) throw new Error(`样卷不存在或不属于该学科：${sample}`)
    if (row.doc_role !== 'exam_sample') throw new Error('关联的样卷必须是 exam_sample 资料')
    sampleTypes = sampleOutline(opts?.sampleHtml ?? '')
  }

  const placed = sections.reduce((sum, s) => sum + s.count, 0)
  return {
    ok: true,
    subjectId,
    subjectName: subject.name,
    phase,
    weighted: WEIGHT_PHASES.includes(phase),
    total,
    placed,
    sections,
    sampleResourceId: sample,
    sampleTypes,
    formula: 'score = 权重 × (1 + min(错题数/3, 2))',
    // 真题题型倾斜汇总：前端出卷面板直接把这几行显示在「命题依据」下面。
    examHints: sections
      .filter((s) => s.promptHint !== '')
      .map((s) => ({ chapter: s.chapter, hint: s.promptHint, examScore: s.examScore })),
    notice: sumScore === 0
      ? '没有任何可考章节（权重为 0 或该章没有卡片），这份蓝图出不了卷'
      : placed < total
        ? `题量不足：蓝图只排出 ${placed}/${total} 题，缺的是卡片数量`
        : '',
  }
}

/* ───────────────────────── 样卷读取 ───────────────────────── */

/**
 * 把一份 `resources` 行还原成金库里的绝对路径。
 *
 * v17 起 `resources.file_rel_path` 是权威位置（`<doc_role>/<目录>/<文件>.md`，
 * 相对金库里的学科目录），直接拼到 `<vaultRoot>/<subject_id>/` 下即可。老行还
 * 留着 `vault_rel_dir + basename(source_path)` 的形状，作为回退保留：迁移脚本
 * 一定会补上列，但读路径不该因为一条没补到的老行直接 500。
 *
 * @param {string} vaultRoot - `<data>/vault`
 * @param {{ subject_id: string, file_rel_path?: string, vault_rel_dir?: string, source_path?: string }} row
 * @returns {string}
 */
export function resourceAbsPath(vaultRoot, row) {
  const subject = String(row?.subject_id ?? '')
  const rel = String(row?.file_rel_path ?? '')
  if (rel !== '') {
    return join(String(vaultRoot), subject, ...rel.split('/').filter(Boolean))
  }
  const dir = String(row?.vault_rel_dir ?? '').split('/').join(sep)
  const name = basename(String(row?.source_path ?? ''))
  return join(String(vaultRoot), subject, dir, name)
}

/**
 * 读一份样卷的 HTML。读不到就返回空串——蓝图会退回 `TYPE_RATIO` 配比，
 * 不会因为样卷文件丢了就出不了卷。
 *
 * @param {string} vaultRoot
 * @param {string} resourceId
 * @param {any} db
 * @returns {Promise<string>}
 */
export async function readSampleHtml(vaultRoot, resourceId, db) {
  const id = String(resourceId ?? '')
  if (id === '') return ''
  const row = db.prepare(
    'SELECT id, subject_id, file_rel_path, vault_rel_dir, source_path FROM resources WHERE id = ?',
  ).get(id)
  if (!row) return ''
  const text = await readFile(resourceAbsPath(vaultRoot, row), 'utf8').catch(() => '')
  // 迁移之后样卷也是 `.md`：剥掉 Frontmatter，别让 `title: …` 混进题型解析。
  return String(row.file_rel_path ?? '').endsWith('.md') ? stripFrontmatter(text) : text
}

/* ───────────────────────── 出卷 ───────────────────────── */

/**
 * 题型配比：样卷实测到两种以上题型就用样卷的比例，否则退回 `TYPE_RATIO`。
 *
 * 为什么必须按配比取题：卡片库的 `kind` 分布是真实偏差的（生化上册
 * def/term 41 张、fact 15 张、qa 0 张），若只按 `due` 顺序取题，一张卷子会
 * 被名词解释灌满，简答一道不出——卷面就退化成默写清单，考不出综合能力。
 * 配比不足的题型由 `allocateCounts` 把名额让给还有余量的题型，题量不缩水。
 *
 * @param {{ type: string, count: number|null }[]} sampleTypes
 * @returns {Record<string, number>}
 */
export function typeRatio(sampleTypes) {
  const usable = (sampleTypes ?? [])
    .filter((t) => t && TYPE_ORDER.includes(t.type) && Number(t.count) > 0)
  if (usable.length >= 2) {
    const sum = usable.reduce((n, t) => n + Number(t.count), 0)
    const ratio = {}
    for (const t of usable) ratio[t.type] = Number(t.count) / sum
    return ratio
  }
  return { ...TYPE_RATIO }
}

/**
 * 从一章的卡片里挑题。
 *
 * 先按题型配比分名额（最大余数法），每个题型内部按 `due ASC, id ASC` 稳定
 * 取题；某个题型库存不够时，剩下的名额按到期顺序从该章其余卡片补齐——
 * 宁可题型比例失真，也不要凭空少题。
 */
function pickCards(db, subjectId, chapter, want, used, ratio) {
  const rows = db.prepare(`
    SELECT id, chap, kind, front, back, due
      FROM cards
     WHERE subject_id = ? AND chap = ? AND audit <> 'rejected'
     ORDER BY due ASC, id ASC
  `).all(subjectId, chapter)

  const buckets = new Map(TYPE_ORDER.map((type) => [type, []]))
  for (const row of rows) {
    if (used.has(row.id)) continue
    const type = KIND_TO_TYPE[row.kind] ?? '简答'
    if (!buckets.has(type)) buckets.set(type, [])
    buckets.get(type).push(row)
  }

  const quota = allocateCounts(
    TYPE_ORDER.map((type) => ({
      share: Number(ratio?.[type] ?? TYPE_RATIO[type] ?? 0),
      eligible: (buckets.get(type) ?? []).length > 0,
    })),
    want,
  )

  const picked = []
  const take = (row) => {
    used.add(row.id)
    picked.push({
      cardId: row.id,
      kind: row.kind ?? 'qa',
      type: KIND_TO_TYPE[row.kind] ?? '简答',
      stem: String(row.front ?? '').trim(),
      answer: String(row.back ?? '').trim(),
    })
  }

  TYPE_ORDER.forEach((type, i) => {
    const bucket = buckets.get(type) ?? []
    for (let k = 0; k < quota[i] && bucket.length > 0; k += 1) take(bucket.shift())
  })

  // 补齐：某题型库存不足时不让题量掉下来。
  if (picked.length < want) {
    for (const row of rows) {
      if (picked.length >= want) break
      if (used.has(row.id)) continue
      take(row)
    }
  }
  return picked
}

/**
 * 出一份卷子并落库。
 *
 * @param {any} db
 * @param {{ subjectId: string, phase?: string, sampleResourceId?: string, total?: number,
 *   title?: string, sampleHtml?: string, blueprint?: any }} opts
 */
export function createExam(db, opts) {
  const subjectId = String(opts?.subjectId ?? '')
  if (!subjectId) throw new Error('subjectId 必填')
  const blueprint = opts?.blueprint ?? buildBlueprint(db, opts)
  if (blueprint.placed === 0) {
    return { ok: false, reason: blueprint.notice || '蓝图排不出任何题目', code: 'EMPTY_BLUEPRINT', blueprint }
  }

  const used = new Set()
  const questions = []
  const ratio = typeRatio(blueprint.sampleTypes)
  for (const section of blueprint.sections) {
    if (section.count <= 0) continue
    const picked = pickCards(db, subjectId, section.chapter, section.count, used, ratio)
    for (const card of picked) {
      questions.push({ ...card, chapter: section.chapter, no: questions.length + 1 })
    }
  }
  if (questions.length === 0) {
    return { ok: false, reason: '蓝图有题量但章节里没有可用卡片', code: 'NO_CARDS', blueprint }
  }

  // 题号重排：上面按章节取题，题号要按卷面顺序（题型序 → 章节序）走。
  questions.sort((a, b) => {
    const ta = TYPE_ORDER.indexOf(a.type)
    const tb = TYPE_ORDER.indexOf(b.type)
    return (ta < 0 ? 99 : ta) - (tb < 0 ? 99 : tb) || a.chapter.localeCompare(b.chapter) || a.no - b.no
  })
  questions.forEach((q, i) => { q.no = i + 1 })

  const paper = renderPaperMarkdown(blueprint, questions)
  const answer = renderAnswerMarkdown(blueprint, questions)

  const title = String(opts?.title ?? '').trim() ||
    `${blueprint.subjectName} · ${blueprint.phase === 'final' ? '期末' : blueprint.phase === 'midterm' ? '期中' : '阶段'}模拟卷（${questions.length} 题）`
  const id = `exam/${subjectId}#${createHash('sha1')
    .update(`${title}|${Date.now()}|${randomBytes(6).toString('hex')}`)
    .digest('hex')
    .slice(0, 12)}`

  const scopeJson = {
    phase: blueprint.phase,
    total: blueprint.total,
    placed: blueprint.placed,
    sampleTypes: blueprint.sampleTypes ?? [],
    formula: blueprint.formula,
  }
  const blueprintJson = {
    ...blueprint,
    questions: questions.map((q) => ({
      no: q.no, type: q.type, chapter: q.chapter, cardId: q.cardId, kind: q.kind,
    })),
  }

  db.prepare(`
    INSERT INTO study_exams (id, subject_id, title, scope_json, sample_resource_id,
      blueprint_json, paper_md, answer_md, created)
    VALUES (?,?,?,?,?,?,?,?,?)
  `).run(
    id, subjectId, title,
    JSON.stringify(scopeJson),
    blueprint.sampleResourceId === '' ? null : blueprint.sampleResourceId,
    JSON.stringify(blueprintJson),
    paper, answer, nowSec(),
  )

  return { ok: true, exam: getExam(db, id).exam, blueprint }
}

/** 卷面 Markdown：题干 + 每章分节。答案在另一份里，打印时分成两段。 */
export function renderPaperMarkdown(blueprint, questions) {
  const lines = []
  const phaseLabel = blueprint.phase === 'final' ? '期末' : blueprint.phase === 'midterm' ? '期中' : '阶段'
  lines.push(`# ${blueprint.subjectName} · ${phaseLabel}模拟卷`, '')
  lines.push(`> 共 ${questions.length} 题　满分 100 分　建议用时 ${Math.max(60, questions.length * 4)} 分钟`)
  lines.push(`> 命题依据：${blueprint.formula}`, '')
  let currentType = ''
  for (const q of questions) {
    if (q.type !== currentType) {
      currentType = q.type
      lines.push('', `## ${currentType}`, '')
    }
    lines.push(`**${q.no}.** ${q.stem}`, '')
  }
  return lines.join('\n')
}

/** 答案页 Markdown：与卷面同序，附章节与卡号，方便回流出错题。 */
export function renderAnswerMarkdown(blueprint, questions) {
  const lines = [`# ${blueprint.subjectName} · 答案与解析`, '']
  for (const q of questions) {
    lines.push(`**${q.no}.**（${q.chapter} · ${q.type}）`, '', q.answer, '')
  }
  return lines.join('\n')
}

/** Uniform projection: DB snake_case → desk camelCase. */
function shapeExam(row, { withBody = true } = {}) {
  const exam = {
    id: row.id,
    subjectId: row.subject_id,
    title: row.title,
    scope: safeJson(row.scope_json, {}),
    sampleResourceId: row.sample_resource_id ?? '',
    created: Number(row.created ?? 0),
  }
  if (withBody) {
    exam.blueprint = safeJson(row.blueprint_json, {})
    exam.paper = row.paper_md ?? ''
    exam.answer = row.answer_md ?? ''
  }
  return exam
}

function safeJson(text, fallback) {
  try {
    const parsed = JSON.parse(String(text ?? ''))
    return parsed ?? fallback
  } catch {
    return fallback
  }
}

/** 一个学科的卷子列表，最新在前。 */
export function listExams(db, opts = {}) {
  const subjectId = String(opts.subjectId ?? '').trim()
  if (subjectId === '') throw new Error('subjectId 必填')
  const limit = Math.min(Math.max(Number(opts.limit) || 30, 1), 200)
  const rows = db.prepare(`
    SELECT id, subject_id, title, scope_json, sample_resource_id, created
      FROM study_exams WHERE subject_id = ?
     ORDER BY created DESC LIMIT ?
  `).all(subjectId, limit)
  return { ok: true, exams: rows.map((r) => shapeExam(r, { withBody: false })) }
}

/** 一份卷子（含正文与蓝图）。 */
export function getExam(db, examId) {
  const id = String(examId ?? '')
  if (id === '') return { ok: false, reason: 'examId 必填', code: 'BAD_INPUT' }
  const row = db.prepare('SELECT * FROM study_exams WHERE id = ?').get(id)
  if (!row) return { ok: false, reason: `卷子不存在：${id}`, code: 'NOT_FOUND' }
  return { ok: true, exam: shapeExam(row) }
}

/** 删一份卷子。只删卷子本身，不碰卡片与错题。 */
export function deleteExam(db, examId) {
  const id = String(examId ?? '')
  if (id === '') throw new Error('examId 必填')
  const row = db.prepare('SELECT id FROM study_exams WHERE id = ?').get(id)
  if (!row) throw new Error(`卷子不存在：${id}`)
  db.prepare('DELETE FROM study_exams WHERE id = ?').run(id)
  return { ok: true, id }
}

/* ───────────────────────── 导出 ───────────────────────── */

const TEX_ESCAPE = [
  [/\\/g, '\\textbackslash{}'],
  [/&/g, '\\&'],
  [/%/g, '\\%'],
  [/\$/g, '\\$'],
  [/#/g, '\\#'],
  [/_/g, '\\_'],
  [/~/g, '\\textasciitilde{}'],
  [/\^/g, '\\textasciicircum{}'],
]

/**
 * 导出 `.tex`：`ctexart` + `mhchem` + `amsmath`。
 *
 * 正文里的 `$...$` 与 `\ce{}` 原样保留——它们本来就是 LaTeX，转义会把公式
 * 变成字面量。只有普通文本段落需要转义，所以按 `$` 切成「公式段 / 文本段」
 * 交替处理。
 */
export function toLatex(exam, which = 'paper') {
  const md = String(which === 'answer' ? exam.answer : exam.paper)
  const body = []
  for (const rawLine of md.split('\n')) {
    const line = rawLine.replace(/\s+$/, '')
    if (line === '') { body.push(''); continue }
    if (line.startsWith('# ')) { body.push(`\\section*{${escapeTexText(line.slice(2))}}`, ''); continue }
    if (line.startsWith('## ')) { body.push(`\\subsection*{${escapeTexText(line.slice(3))}}`, ''); continue }
    if (line.startsWith('> ')) { body.push(`\\noindent\\textit{${escapeTexText(line.slice(2))}}\\\\`); continue }
    body.push(escapeTexKeepMath(line), '')
  }
  return [
    '\\documentclass[UTF8,a4paper,11pt]{ctexart}',
    '\\usepackage[margin=2cm]{geometry}',
    '\\usepackage{amsmath,amssymb}',
    '\\usepackage[version=4]{mhchem}',
    '\\usepackage{graphicx}',
    '\\begin{document}',
    '',
    ...body,
    '',
    '\\end{document}',
    '',
  ].join('\n')
}

function escapeTexText(text) {
  let out = String(text ?? '')
  for (const [re, rep] of TEX_ESCAPE) out = out.replace(re, rep)
  return out
}

/**
 * 文本段转义、公式段原样：`$..$` 与 `$$..$$` 都当公式。
 *
 * 导出给 `lib/export.js` 用：题库导出的 `.tex` 必须和卷子共用同一套转义规则，
 * 复制一份迟早会漂移。
 */
export function escapeTexKeepMath(line) {
  const parts = String(line ?? '').split(/(\$\$[\s\S]*?\$\$|\$[^$]*\$)/g)
  return parts
    .map((part, i) => {
      if (i % 2 === 1) return part
      return escapeTexText(part).replace(/\*\*([^*]+)\*\*/g, '\\textbf{$1}')
    })
    .join('')
}

/** 导出 `.md`：原文就是 Markdown，只补一个来源脚注。 */
export function toMarkdown(exam, which = 'paper') {
  const md = String(which === 'answer' ? exam.answer : exam.paper)
  return `${md}\n\n---\n\n> 由 dsh-selfstudy 生成 · ${new Date((exam.created || Date.now() / 1000) * 1000).toISOString().slice(0, 10)}\n`
}

/* ───────────────────────── 错题回流 ───────────────────────── */

/**
 * 答案页点「记入错题」→ 写一条 `mistakes`。
 *
 * 只写错题本，不改卷子：卷子是历史，错题本是学习状态。同一道题重复点两次会
 * 生成两条错题（`createMistake` 的 id 带随机量），这是有意的——「我又错了一次」
 * 本身就是信息。
 *
 * @param {any} db
 * @param {{ examId: string, no: number, wrongAnswer?: string, errType?: string }} input
 */
export function addExamMistake(db, input) {
  const examId = String(input?.examId ?? '')
  if (examId === '') throw new Error('examId 必填')
  const got = getExam(db, examId)
  if (got.ok === false) throw new Error(got.reason)
  const exam = got.exam
  const no = Number(input?.no)
  const questions = Array.isArray(exam.blueprint?.questions) ? exam.blueprint.questions : []
  const meta = questions.find((q) => Number(q.no) === no)
  if (!meta) throw new Error(`这份卷子没有第 ${input?.no} 题`)

  const card = meta.cardId
    ? db.prepare('SELECT front, back FROM cards WHERE id = ?').get(meta.cardId)
    : null
  const stem = String(card?.front ?? '').trim() || `第 ${no} 题（${meta.chapter}）`
  const correct = String(card?.back ?? '').trim()
  const errType = String(input?.errType ?? '').trim()
  if (errType !== '' && !ERR_TYPES.includes(errType)) {
    throw new Error(`errType 必须是 ${ERR_TYPES.join(' / ')}，收到 ${errType}`)
  }

  const created = createMistake(db, {
    subjectId: exam.subjectId,
    chap: meta.chapter,
    stem,
    wrongAnswer: String(input?.wrongAnswer ?? ''),
    correct,
    errType: errType || ERR_TYPES[0],
    resourceId: '',
    unitId: '',
  })
  return { ok: true, ...created, no, chapter: meta.chapter, examId }
}

/* ───────────────────────── 打印页数据 ───────────────────────── */

/**
 * 打印页要的一份数据：卷面分节 + 每题的类型/章节/题干/答案。
 *
 * 打印页是独立窗口，只认这一份 JSON——它不读 desk 的 state，也不需要 DSH 的
 * 侧栏与主题，这正是「无侧栏干扰」的落点。
 */
export function examForPrint(db, examId) {
  const got = getExam(db, examId)
  if (got.ok === false) return got
  const exam = got.exam
  const metas = Array.isArray(exam.blueprint?.questions) ? exam.blueprint.questions : []
  const answers = new Map()
  for (const block of String(exam.answer ?? '').split(/\n(?=\*\*\d+\.\*\*)/)) {
    const m = block.match(/^\*\*(\d+)\.\*\*/)
    if (!m) continue
    answers.set(Number(m[1]), block.replace(/^\*\*\d+\.\*\*[^\n]*\n+/, '').trim())
  }

  const questions = []
  let currentType = ''
  for (const line of String(exam.paper ?? '').split('\n')) {
    const head = line.match(/^##\s+(.+)$/)
    if (head) { currentType = head[1].trim(); continue }
    const q = line.match(/^\*\*(\d+)\.\*\*\s*([\s\S]*)$/)
    if (!q) continue
    const no = Number(q[1])
    const meta = metas.find((m) => Number(m.no) === no) ?? {}
    questions.push({
      no,
      type: meta.type ?? currentType,
      chapter: meta.chapter ?? '',
      cardId: meta.cardId ?? '',
      stem: q[2].trim(),
      answer: answers.get(no) ?? '',
    })
  }

  const sections = (exam.blueprint?.sections ?? [])
    .filter((s) => Number(s.count) > 0)
    .map((s) => ({ chapter: s.chapter, count: s.count, weight: s.weight, mistakes: s.mistakes }))

  return {
    ok: true,
    exam: {
      id: exam.id,
      subjectId: exam.subjectId,
      title: exam.title,
      created: exam.created,
      phase: exam.scope?.phase ?? 'normal',
      total: questions.length,
    },
    sections,
    questions,
  }
}
