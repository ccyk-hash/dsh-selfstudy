/**
 * 自学闭环（M2.3）：资料树 × 考纲权重 × 讲义 / 出卡 / 费曼。
 *
 * 这一层把三样东西缝在一起：
 *
 * 1. **资料树**——`resources` → `resource_units`，每个单元挂上当前阶段的权重星级。
 *    归档版本默认不出现（计划 §M2.3「默认隐藏 archived」）。
 * 2. **讲义**——`study_courses` / `study_lessons`。一个 (学科 × 阶段) 一门课，
 *    一个非零权重单元一节。`weight=0` 的单元**不建课节**，只记一条 `skipped`。
 * 3. **出卡**——讲义末尾抽 `pending` 卡，张数由权重决定：3 档 6–8 张、2 档 3–5 张、
 *    1 档 1–2 张。所有卡片都进 `cards.audit='pending'`，必须人工 A 通过才可复习。
 *
 * 两条硬约束：
 *
 * - **无模型可用**。每个 AI 入口都返回**值**（`ok:false` + `reason`）而不是抛错；
 *   讲义退化为原文摘录，出卡退化为手动通道，费曼退化为自评。离线阅读与手动出卡
 *   在任何情况下都是 100% 可用的。
 * - **权重只读**。这里不写 `topic_weights`，只按 `phase` 读；改权重仍然走
 *   `ai.js` 的考纲页，两处口径因此不会漂移。
 */

import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'

import { transact, resolveLessonId } from './db.js'
import { listTopicWeights, resolveAiRoute, streamText, CHEM_SYSTEM_PROMPT } from './ai.js'
// Phase 4.3 门禁：资源状态 / 完全重复 / 噪声正面 / kind 口径，四条写库路径共用。
import { checkCard, coerceKind, normalizeText, resourceStatus } from './card-guard.js'
// M4.2：`toPlainText` / `clip` 搬到 `text.js`，因为建索引必须与讲义用同一套
// HTML→纯文本规则。否则「搜到的片段」与「讲义里的原文」对不上。
import { clip, toPlainText } from './text.js'

/** 只有这两个阶段有考纲权重；`normal` 下所有单元按「常规」处理。 */
export const WEIGHT_PHASES = ['midterm', 'final']

/** 权重 → 自学深度。0 档不出课节，所以没有对应项。 */
export const DEPTH_BY_WEIGHT = { 1: 'skim', 2: 'standard', 3: 'deep' }

/** 权重 → 出卡张数区间。计划 §M2.3 的验收就钉在这张表上。 */
export const CARD_BAND = {
  1: [1, 2],
  2: [3, 5],
  3: [6, 8],
}

export const DEPTH_LABEL = { skim: '速览', standard: '常规', deep: '深挖' }

/** 费曼检验的 0–5 级。 */
export const FEYNMAN_LABEL = {
  0: '完全讲不出',
  1: '只记得名词',
  2: '能复述结论',
  3: '能讲清因果',
  4: '能举例与反例',
  5: '能教别人并指出边界',
}

const nowSec = () => Date.now() / 1000

const shortId = (prefix, key) =>
  `${prefix}_${createHash('sha1').update(String(key)).digest('hex').slice(0, 12)}`

const clampWeight = (value) => {
  const n = Number(value)
  if (!Number.isFinite(n)) return null
  const i = Math.round(n)
  return i >= 0 && i <= 3 ? i : null
}

/** 去掉「1.2 」/「第 3 节 」这类编号，只留标题本体。 */
function bareTitle(text) {
  return String(text ?? '').replace(/^[\d.\s第章节条款一二三四五六七八九十、（）()]+/, '').trim()
}

/**
 * 一个单元的权重：先按 `unit_id` 精确命中，再按标题最长匹配回退。
 *
 * 之所以要回退：`topic_weights.unit_id` 可能为空——手动添加的知识点没有单元，
 * 而「按大纲起草」只按标题写行。没有命中时按 2 档处理，并标 `default`，
 * 让界面能诚实地写「未设权重，按常规处理」。
 *
 * @param {{ weight: number, unitId: string, topic: string }[]} rows
 * @param {{ id: string, title: string }} unit
 */
export function weightOfUnit(rows, unit) {
  let best = null
  let bestLen = -1
  const stem = bareTitle(unit.title)
  for (const row of rows) {
    const hit =
      row.unitId === unit.id ||
      row.topic === unit.title ||
      (stem !== '' && row.topic === stem) ||
      (row.topic !== '' && (unit.title.includes(row.topic) || (stem !== '' && stem.includes(row.topic))))
    if (!hit) continue
    const score = row.unitId === unit.id ? 1e6 + row.topic.length : row.topic.length
    if (score > bestLen) {
      bestLen = score
      best = row
    }
  }
  if (best === null) return { weight: 2, source: 'default', topics: [] }
  return {
    weight: best.weight,
    source: 'phase',
    topics: rows.filter((r) => r.unitId === unit.id).map((r) => ({ topic: r.topic, weight: r.weight })),
  }
}

/**
 * 左栏树：学科 → 资料（隐藏 archived）→ 单元，每个单元带权重星级与进度。
 *
 * @param {any} db
 * @param {{ subjectId: string, phase?: string, includeArchived?: boolean }} opts
 */
export function buildStudyTree(db, opts) {
  const subjectId = String(opts?.subjectId ?? '')
  if (!subjectId) throw new Error('subjectId 必填')
  const subject = db.prepare('SELECT id, name, study_phase FROM subjects WHERE id = ?').get(subjectId)
  if (!subject) throw new Error(`学科不存在：${subjectId}`)

  const phase = String(opts?.phase ?? '') || String(subject.study_phase ?? 'normal')
  const includeArchived = opts?.includeArchived === true
  const weighted = WEIGHT_PHASES.includes(phase)
  const rows = weighted ? listTopicWeights(db, { subjectId, phase }) : []

  const resources = db.prepare(`
    SELECT id, doc_role, title, source_format, status, version, vault_rel_dir
      FROM resources
     WHERE subject_id = ? ${includeArchived ? '' : "AND status <> 'archived'"}
     ORDER BY doc_role, title, version DESC
  `).all(subjectId)

  const lessons = new Map()
  for (const row of db.prepare(`
    SELECT l.id, l.unit_id, l.title, l.status, l.mastery_level, l.course_id
      FROM study_lessons l
      JOIN study_courses c ON c.id = l.course_id
     WHERE c.subject_id = ? AND c.syllabus_json LIKE ?
     ORDER BY l.seq
  `).all(subjectId, `%"phase":"${phase}"%`)) {
    if (row.unit_id) lessons.set(row.unit_id, row)
  }

  const cardCounts = new Map()
  for (const row of db.prepare(`
    SELECT unit_id,
           SUM(CASE WHEN audit = 'pending' THEN 1 ELSE 0 END) AS pending,
           SUM(CASE WHEN audit = 'ok'      THEN 1 ELSE 0 END) AS approved
      FROM cards WHERE subject_id = ? AND unit_id <> ''
     GROUP BY unit_id
  `).all(subjectId)) {
    cardCounts.set(row.unit_id, { pending: Number(row.pending ?? 0), approved: Number(row.approved ?? 0) })
  }

  const tree = []
  for (const resource of resources) {
    const units = db.prepare(`
      SELECT id, seq, unit_type, title, file_rel_path, page_start, page_end
        FROM resource_units WHERE resource_id = ? ORDER BY seq
    `).all(resource.id)
    tree.push({
      id: resource.id,
      title: resource.title,
      docRole: resource.doc_role,
      status: resource.status,
      version: Number(resource.version ?? 1),
      sourceFormat: resource.source_format,
      units: units.map((unit) => {
        const w = weighted
          ? weightOfUnit(rows, { id: unit.id, title: unit.title })
          : { weight: 2, source: 'default', topics: [] }
        const lesson = lessons.get(unit.id) ?? null
        const cards = cardCounts.get(unit.id) ?? { pending: 0, approved: 0 }
        return {
          id: unit.id,
          seq: Number(unit.seq),
          title: unit.title,
          unitType: unit.unit_type,
          fileRelPath: unit.file_rel_path,
          pageStart: unit.page_start === null ? null : Number(unit.page_start),
          pageEnd: unit.page_end === null ? null : Number(unit.page_end),
          weight: w.weight,
          weightSource: w.source,
          topics: w.topics,
          depth: DEPTH_BY_WEIGHT[w.weight] ?? null,
          lesson: lesson
            ? {
                id: lesson.id,
                status: lesson.status,
                mastery: Number(lesson.mastery_level ?? 0),
                courseId: lesson.course_id,
              }
            : null,
          cards,
        }
      }),
    })
  }

  const flat = tree.flatMap((r) => r.units)
  return {
    ok: true,
    subjectId,
    subjectName: subject.name,
    phase,
    weighted,
    totals: {
      units: flat.length,
      skipped: flat.filter((u) => u.weight === 0).length,
      deep: flat.filter((u) => u.weight === 3).length,
      lessons: flat.filter((u) => u.lesson !== null).length,
      pendingCards: flat.reduce((sum, u) => sum + u.cards.pending, 0),
    },
    resources: tree,
  }
}

/** 取 (学科 × 阶段) 的课程行，没有就是 null。 */
function findCourse(db, subjectId, phase) {
  return db.prepare(
    'SELECT id, subject_id, title, source_type, resource_id, depth, syllabus_json, created, updated FROM study_courses WHERE subject_id = ? AND syllabus_json LIKE ?'
  ).get(subjectId, `%"phase":"${phase}"%`) ?? null
}

/**
 * 建/续课程：给每个非零权重单元一节课，`weight=0` 只记跳过。
 *
 * 幂等——同一单元第二次调用复用已有课节（保留已写讲义与费曼记录），
 * 所以「重新规划」不会毁掉学生的进度。
 *
 * @param {any} db
 * @param {{ subjectId: string, phase?: string }} opts
 */
export function ensureCourse(db, opts) {
  const subjectId = String(opts?.subjectId ?? '')
  if (!subjectId) throw new Error('subjectId 必填')
  const subject = db.prepare('SELECT id, name, study_phase FROM subjects WHERE id = ?').get(subjectId)
  if (!subject) {
    return { ok: false, reason: `学科不存在：${subjectId}`, code: 'NO_SUBJECT' }
  }
  const phase = String(opts?.phase ?? '') || String(subject.study_phase ?? 'normal')
  if (!['normal', 'midterm', 'final'].includes(phase)) {
    throw new Error(`phase 必须是 normal/midterm/final，收到 ${phase}`)
  }

  const tree = buildStudyTree(db, { subjectId, phase })
  const units = tree.resources.flatMap((r) => r.units.map((u) => ({ ...u, resourceId: r.id })))
  if (units.length === 0) {
    return { ok: false, reason: '本科还没有可用资料，先到「资料」导入教材或课件', code: 'NO_UNITS' }
  }

  const courseId = shortId('course', `${subjectId}|${phase}`)
  const title = `${subject.name} · ${phase === 'final' ? '期末' : phase === 'midterm' ? '期中' : '常规'}自学`
  const skipped = units
    .filter((u) => u.weight === 0)
    .map((u) => ({ unitId: u.id, title: u.title, weight: 0, reason: '考纲权重 0，自学跳过' }))
  const kept = units.filter((u) => u.weight > 0)

  const ts = nowSec()
  const result = transact(db, () => {
    const existing = findCourse(db, subjectId, phase)
    let created = 0
    let reused = 0
    if (existing === null) {
      db.prepare(`
        INSERT INTO study_courses (id, subject_id, title, source_type, resource_id, depth, syllabus_json, created, updated)
        VALUES (?,?,?,?,?,?,?,?,?)
      `).run(
        courseId, subjectId, title, 'resource', kept[0]?.resourceId ?? null, 'standard',
        JSON.stringify({ phase, units: kept.map((u) => ({ unitId: u.id, weight: u.weight })), skipped }),
        ts, ts,
      )
    }
    const realId = existing?.id ?? courseId
    const seen = new Set(
      db.prepare('SELECT unit_id FROM study_lessons WHERE course_id = ? AND unit_id IS NOT NULL')
        .all(realId).map((r) => r.unit_id)
    )
    let seq = Number(db.prepare('SELECT COALESCE(MAX(seq), 0) AS n FROM study_lessons WHERE course_id = ?').get(realId).n)
    for (const unit of kept) {
      if (seen.has(unit.id)) { reused += 1; continue }
      seq += 1
      db.prepare(`
        INSERT INTO study_lessons (id, course_id, seq, unit_id, title, content_md, source_pages,
          questions_json, feynman_note, mastery_level, status, updated)
        VALUES (?,?,?,?,?,'','','[]',NULL,0,'pending',?)
      `).run(shortId('lesson', `${realId}|${unit.id}`), realId, seq, unit.id, unit.title, ts)
      created += 1
    }
    if (existing !== null) {
      db.prepare('UPDATE study_courses SET syllabus_json = ?, updated = ? WHERE id = ?')
        .run(JSON.stringify({ phase, units: kept.map((u) => ({ unitId: u.id, weight: u.weight })), skipped }), ts, realId)
    }
    return { courseId: realId, created, reused }
  })

  return {
    ok: true,
    ...result,
    phase,
    title,
    lessons: kept.length,
    skipped,
    units: kept.map((u) => ({ unitId: u.id, title: u.title, weight: u.weight, depth: DEPTH_BY_WEIGHT[u.weight] })),
  }
}

/** 课程 + 课节清单（含权重与出卡数），供自学面板渲染。 */
export function listCourse(db, opts) {
  const subjectId = String(opts?.subjectId ?? '')
  if (!subjectId) throw new Error('subjectId 必填')
  const subject = db.prepare('SELECT id, study_phase FROM subjects WHERE id = ?').get(subjectId)
  const phase = String(opts?.phase ?? '') || String(subject?.study_phase ?? 'normal')
  const course = findCourse(db, subjectId, phase)
  if (course === null) return { ok: true, phase, course: null, lessons: [] }
  const syllabus = JSON.parse(course.syllabus_json)
  const weightOf = new Map((syllabus.units ?? []).map((u) => [u.unitId, Number(u.weight)]))
  const lessons = db.prepare(`
    SELECT id, seq, unit_id, title, content_md, source_pages, questions_json,
           feynman_note, mastery_level, status, updated
      FROM study_lessons WHERE course_id = ? ORDER BY seq
  `).all(course.id)
  return {
    ok: true,
    phase,
    course: {
      id: course.id,
      title: course.title,
      depth: course.depth,
      created: Number(course.created ?? 0),
      skipped: syllabus.skipped ?? [],
    },
    lessons: lessons.map((l) => ({
      id: l.id,
      seq: Number(l.seq),
      unitId: l.unit_id,
      title: l.title,
      weight: weightOf.get(l.unit_id) ?? 2,
      depth: DEPTH_BY_WEIGHT[weightOf.get(l.unit_id) ?? 2] ?? 'standard',
      status: l.status,
      mastery: Number(l.mastery_level ?? 0),
      hasContent: String(l.content_md ?? '').trim() !== '',
      chars: String(l.content_md ?? '').length,
      sourcePages: l.source_pages ?? '',
      questions: safeJson(l.questions_json, []),
      feynman: l.feynman_note ?? '',
      updated: Number(l.updated ?? 0),
    })),
  }
}

function safeJson(text, fallback) {
  try {
    const value = JSON.parse(String(text ?? ''))
    return value ?? fallback
  } catch {
    return fallback
  }
}

/** 单节课的完整内容。 */
export function getLesson(db, lessonId) {
  const row = db.prepare(`
    SELECT l.*, c.subject_id, c.syllabus_json FROM study_lessons l
      JOIN study_courses c ON c.id = l.course_id WHERE l.id = ?
  `).get(String(lessonId ?? ''))
  if (!row) return { ok: false, reason: `课节不存在：${lessonId}`, code: 'NOT_FOUND' }
  const unit = row.unit_id
    ? db.prepare('SELECT file_rel_path, page_start, page_end, resource_id FROM resource_units WHERE id = ?').get(row.unit_id)
    : null
  const syllabus = safeJson(row.syllabus_json, {})
  const weight = Number((syllabus.units ?? []).find((u) => u.unitId === row.unit_id)?.weight ?? 2)
  return {
    ok: true,
    lesson: {
      id: row.id,
      courseId: row.course_id,
      subjectId: row.subject_id,
      unitId: row.unit_id,
      seq: Number(row.seq),
      title: row.title,
      content: row.content_md ?? '',
      sourcePages: row.source_pages ?? '',
      questions: safeJson(row.questions_json, []),
      feynman: row.feynman_note ?? '',
      mastery: Number(row.mastery_level ?? 0),
      status: row.status,
      weight,
      depth: DEPTH_BY_WEIGHT[weight] ?? 'standard',
      unit: unit
        ? {
            fileRelPath: unit.file_rel_path,
            pageStart: unit.page_start === null ? null : Number(unit.page_start),
            pageEnd: unit.page_end === null ? null : Number(unit.page_end),
            resourceId: unit.resource_id,
          }
        : null,
    },
  }
}

/* ───────────────────────── 讲义生成 ───────────────────────── */

const LESSON_MAX_TOKENS = 4000
const LESSON_TIMEOUT_MS = 180_000
const CARDS_MAX_TOKENS = 3000
const CARDS_TIMEOUT_MS = 150_000

const DEPTH_BRIEF = {
  deep: [
    '深度：深挖（考纲 3 档）。要讲透机理与推导，给出易错点、与相邻知识点的对比、以及 1–2 道典型题的解法骨架。',
    '篇幅：不少于 1200 字。',
  ],
  standard: [
    '深度：常规（考纲 2 档）。讲清定义、结论与关键推导步骤，配一个例子。',
    '篇幅：600–1000 字。',
  ],
  skim: [
    '深度：速览（考纲 1 档）。只给结论清单与必背要点，不展开推导。',
    '篇幅：300–500 字。',
  ],
}

/** 读单元原文；读不到就返回空串（讲义退化为纯 AI，或直接失败）。 */
async function readUnitText(db, lesson, vaultRoot) {
  const unit = lesson.unit
  if (!unit || !vaultRoot) return ''
  // v17 之后正文是纯 `.md`，统一走 `readUnitBody()`：它会剥掉顶部 YAML
  // frontmatter——原样返回会把 `---\ntitle: …\n---` 当成讲义第一屏。
  try {
    return readVaultBody(vaultRoot, lesson.subjectId, unit.fileRelPath)
  } catch {
    // 只剩一个理由会走到这里：门禁夹具里那种未迁移的 `.html` 切片。
    try {
      const text = await readFile(join(vaultRoot, lesson.subjectId, ...unit.fileRelPath.split('/')), 'utf8')
      return /\.html?$/i.test(unit.fileRelPath) ? toPlainText(text) : text
    } catch {
      return ''
    }
  }
}

/**
 * 生成一节课的讲义。
 *
 * 无模型时**不报错**：退回「原文摘录」讲义（`source: 'excerpt'`），学生照样能读，
 * 也能手动出卡——这是计划 §M2.3 验收里「无模型下离线阅读与手动出卡 100% 可用」
 * 的落点。
 *
 * @param {any} db
 * @param {any} scope
 * @param {{ lessonId: string, vaultRoot?: string, force?: boolean }} opts
 */
export async function teachLesson(db, scope, opts) {
  const got = getLesson(db, opts?.lessonId)
  if (got.ok === false) return got
  const lesson = got.lesson
  if (lesson.weight === 0) {
    return { ok: false, reason: '该单元考纲权重为 0，自学跳过', code: 'WEIGHT_ZERO' }
  }
  if (lesson.content !== '' && opts?.force !== true) {
    return { ok: true, lesson: { ...lesson, cached: true }, source: 'cache', model: '' }
  }

  const raw = await readUnitText(db, lesson, opts?.vaultRoot)
  const brief = DEPTH_BRIEF[lesson.depth] ?? DEPTH_BRIEF.standard
  const route = resolveAiRoute(scope)

  if (!route.available) {
    const excerpt = clip(raw, 4000)
    if (excerpt === '') {
      return { ok: false, reason: `AI 不可用（${route.reason}），且原文读取失败`, code: 'AI_UNAVAILABLE' }
    }
    const content = [
      `# ${lesson.title}`,
      '',
      `> AI 不可用（${route.reason}）。下面是本单元原文摘录，可离线阅读并手动出卡。`,
      '',
      excerpt,
    ].join('\n')
    saveLessonContent(db, lesson.id, content, 'excerpt')
    return {
      ok: true,
      source: 'excerpt',
      model: '',
      lesson: { ...lesson, content, cached: false },
      notice: `AI 不可用：${route.reason}`,
    }
  }

  const prompt = [
    '你在给一名本科生写「自学讲义」。下面是教材某一单元的原文。',
    ...brief,
    '',
    '硬性要求：',
    '- 只依据原文；原文没写的不要编，缺内容就写「原文未展开」。',
    '- 化学反应用 $\\ce{...}$，有机结构式用 ```smiles 代码块（块内一行 SMILES），数学用 $...$。',
    '- 输出 Markdown：用 `##` 分 3–6 段，第一段是「一句话结论」。',
    '- 最后加一段 `## 自测`，列 2–4 个只有一句话的问题（不要给答案）。',
    '',
    `单元标题：${lesson.title}`,
    '',
    '原文：',
    clip(raw, 6000) || '（原文为空，请按标题给出该主题的常规教学要点，并标注「原文未提供」）',
  ].join('\n')

  let answer = ''
  try {
    for await (const delta of streamText(scope, {
      prompt,
      maxTokens: LESSON_MAX_TOKENS,
      timeoutMs: LESSON_TIMEOUT_MS,
    })) {
      if (delta.type === 'text') answer += delta.text
    }
  } catch (error) {
    return { ok: false, reason: String(error?.message ?? error), code: error?.code === 'AI_UNAVAILABLE' ? 'AI_UNAVAILABLE' : 'AI_FAILED' }
  }

  if (answer.trim() === '') {
    return { ok: false, reason: '模型返回空内容，未写入讲义', code: 'AI_EMPTY' }
  }
  const content = `# ${lesson.title}\n\n${answer.trim()}`
  saveLessonContent(db, lesson.id, content, 'ai')
  return {
    ok: true,
    source: 'ai',
    model: `${route.provider}/${route.model}`,
    lesson: { ...lesson, content, cached: false },
  }
}

function saveLessonContent(db, lessonId, content, mode) {
  db.prepare(`
    UPDATE study_lessons SET content_md = ?, status = 'learning', updated = ? WHERE id = ?
  `).run(content, nowSec(), lessonId)
  return mode
}

/**
 * `???` 断点追讲：把追问追加到讲义末尾的「追讲」段。
 *
 * `???` 单独出现时理解为「从这里继续讲」——模型看不到光标位置，所以让它接着
 * 讲义最后一段往下讲；带文字时按问题回答。历史保留在 `content_md` 里，重开
 * 页面还在。
 *
 * @param {any} db
 * @param {any} scope
 * @param {{ lessonId: string, question: string }} opts
 */
export async function explainFurther(db, scope, opts) {
  const got = getLesson(db, opts?.lessonId)
  if (got.ok === false) return got
  const lesson = got.lesson
  const raw = String(opts?.question ?? '').trim()
  if (raw === '') return { ok: false, reason: '先写下要追问的内容，或只写 ??? 表示继续讲', code: 'BAD_REQUEST' }

  const route = resolveAiRoute(scope)
  if (!route.available) {
    return { ok: false, reason: `AI 不可用：${route.reason}`, code: 'AI_UNAVAILABLE' }
  }

  const bare = raw.replace(/^\?{2,}\s*/, '').trim()
  const ask = bare === ''
    ? '学生在这里画了 `???` 表示没听懂。请接着讲义最后一段继续往下讲：把跳过的推导补全，再给一个具体例子。'
    : `学生的追问（前面的 ??? 是断点标记）：${bare}`

  const prompt = [
    '你在继续一节自学讲义的讲解。下面是已经讲过的内容。',
    ask,
    '',
    '要求：中文；只讲这一点，不要重复全文；化学用 $\\ce{...}$，结构式用 ```smiles；不超过 600 字。',
    '',
    '已有讲义：',
    clip(lesson.content, 6000),
  ].join('\n')

  let answer = ''
  try {
    for await (const delta of streamText(scope, {
      prompt,
      system: CHEM_SYSTEM_PROMPT,
      maxTokens: 2000,
      timeoutMs: LESSON_TIMEOUT_MS,
    })) {
      if (delta.type === 'text') answer += delta.text
    }
  } catch (error) {
    return { ok: false, reason: String(error?.message ?? error), code: 'AI_FAILED' }
  }
  if (answer.trim() === '') return { ok: false, reason: '模型返回空内容', code: 'AI_EMPTY' }

  const asked = bare === '' ? '???' : `??? ${bare}`
  const block = `\n\n### 追讲 · ${asked}\n\n${answer.trim()}`
  const content = `${lesson.content}${block}`
  saveLessonContent(db, lesson.id, content, 'ai')
  return { ok: true, answer: answer.trim(), content, model: `${route.provider}/${route.model}` }
}

/* ───────────────────────── 出卡 ───────────────────────── */

/**
 * 从讲义或单元原文抽 `pending` 卡，张数由权重决定。
 *
 * 模型给的张数落在区间外时**只重试一次**（把区间写得更硬），仍不合规就按实际
 * 写库并在返回值里标 `inBand:false`——宁可如实报告，也不复制卡片凑数。
 *
 * `source: 'lesson'` 只用讲义；`'origin'` 只用单元原文；`'auto'`（默认）优先
 * 非空讲义，否则读取原文。返回值里的 `source` 始终标明本次实际使用的数据源。
 *
 * @param {any} db
 * @param {any} scope
 * @param {{ lessonId: string, dryRun?: boolean, vaultRoot?: string, source?: 'auto' | 'lesson' | 'origin' }} opts
 */
export async function extractLessonCards(db, scope, opts) {
  const got = getLesson(db, opts?.lessonId)
  if (got.ok === false) return got
  const lesson = got.lesson
  if (lesson.weight === 0) {
    return { ok: false, reason: '该单元考纲权重为 0，不出卡', code: 'WEIGHT_ZERO' }
  }

  const sourceMode = opts?.source === 'lesson' || opts?.source === 'origin' ? opts.source : 'auto'
  let usedSource = ''
  let sourceText = ''
  if (sourceMode !== 'origin' && lesson.content.trim() !== '') {
    usedSource = 'lesson'
    sourceText = lesson.content
  } else if (sourceMode === 'lesson') {
    return { ok: false, reason: '这节课还没有讲义，先生成讲义再出卡', code: 'NO_CONTENT' }
  }
  if (usedSource === '') {
    const raw = await readUnitText(db, lesson, opts?.vaultRoot)
    if (raw.trim() !== '') {
      usedSource = 'origin'
      sourceText = raw
    } else if (sourceMode === 'origin') {
      return { ok: false, reason: '这节课的原文为空，无法出卡', code: 'NO_CONTENT' }
    } else {
      return { ok: false, reason: '这节课还没有讲义，且读取不到原文，无法出卡', code: 'NO_CONTENT' }
    }
  }

  const [lo, hi] = CARD_BAND[lesson.weight] ?? CARD_BAND[2]
  const route = resolveAiRoute(scope)
  if (!route.available) {
    return { ok: false, reason: `AI 不可用：${route.reason}`, code: 'AI_UNAVAILABLE', band: [lo, hi] }
  }

  const sourceLead = usedSource === 'origin'
    ? '把下面这份教材/课件原文拆成记忆卡片（聚焦核心概念、定义、结论与易考记忆点）。'
    : '把下面这份自学讲义拆成记忆卡片。'
  const sourceHeader = usedSource === 'origin' ? '原文：' : '讲义：'
  const ask = (strict) => [
    sourceLead,
    `张数：${lo}–${hi} 张${strict ? `（必须落在这个区间，上一轮给的数量不合规）` : ''}。`,
    '每张卡：正面是一个可独立作答的问题，背面是完整答案（结论 + 关键理由）。',
    '要求：',
    '- 只输出 JSON 数组，元素形如 {"front":"问","back":"答","kind":"def|fact|qa|term","difficulty":1|2|3}；',
    '- 化学反应用 $\\ce{...}$，有机结构式用 ```smiles 代码块（块内一行 SMILES）；',
    '- 一卡只考一个点，不要「以上都对」这类题；不要解释、不要围栏。',
    '',
    sourceHeader,
    clip(sourceText, 6000),
  ].join('\n')

  let cards = []
  let answer = ''
  for (const strict of [false, true]) {
    answer = ''
    try {
      for await (const delta of streamText(scope, {
        prompt: ask(strict),
        maxTokens: CARDS_MAX_TOKENS,
        timeoutMs: CARDS_TIMEOUT_MS,
      })) {
        if (delta.type === 'text') answer += delta.text
      }
    } catch (error) {
      return { ok: false, reason: String(error?.message ?? error), code: 'AI_FAILED' }
    }
    cards = normaliseCards(parseCardJson(answer))
    if (cards.length >= lo && cards.length <= hi) break
  }

  if (cards.length === 0) {
    return { ok: false, reason: '模型没有给出可用的卡片', code: 'AI_PARSE_FAILED', raw: answer.slice(0, 600) }
  }
  const inBand = cards.length >= lo && cards.length <= hi
  if (opts?.dryRun === true) {
    return { ok: true, dryRun: true, source: usedSource, band: [lo, hi], inBand, cards, model: `${route.provider}/${route.model}` }
  }

  const written = writeLessonCards(db, lesson, cards)
  return {
    ok: true,
    source: usedSource,
    band: [lo, hi],
    inBand,
    written: written.written,
    duplicates: written.duplicates,
    cards: written.cards,
    model: `${route.provider}/${route.model}`,
  }
}

/** 从模型答复里抠出第一个 JSON 数组（容忍围栏、前置废话与单对象）。 */
export function parseCardJson(text) {
  const source = String(text ?? '')
  const fence = source.match(/```(?:json)?\s*([\s\S]*?)```/i)
  const body = fence ? fence[1] : source
  const start = body.indexOf('[')
  const end = body.lastIndexOf(']')
  if (start >= 0 && end > start) {
    try {
      const parsed = JSON.parse(body.slice(start, end + 1).replace(/,\s*([\]}])/g, '$1'))
      if (Array.isArray(parsed)) return parsed
    } catch { /* 落到单对象分支 */ }
  }
  // 只要一张卡时模型常直接回对象而不套数组。
  const oStart = body.indexOf('{')
  const oEnd = body.lastIndexOf('}')
  if (oStart < 0 || oEnd <= oStart) return null
  try {
    const parsed = JSON.parse(body.slice(oStart, oEnd + 1).replace(/,\s*([\]}])/g, '$1'))
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed.front || parsed.q || parsed.question ? [parsed] : null
    }
  } catch { /* 不是 JSON */ }
  return null
}

const KINDS = new Set(['def', 'fact', 'qa', 'term', 'note'])

/** 归一化：去重、裁长度、修正 kind/difficulty，丢掉空卡。 */
export function normaliseCards(rows) {
  if (!Array.isArray(rows)) return []
  const out = []
  const seen = new Set()
  for (const row of rows) {
    if (row === null || typeof row !== 'object') continue
    const front = String(row.front ?? row.q ?? row.question ?? '').trim().slice(0, 800)
    const back = String(row.back ?? row.a ?? row.answer ?? '').trim().slice(0, 4000)
    if (front === '' || back === '') continue
    const key = front.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    const kind = KINDS.has(String(row.kind ?? '')) ? String(row.kind) : 'qa'
    // 门禁④前移：正面带问号却在 kind 里写了 term/note，这里就抬成 qa，
    // 免得下游还得再校一次。
    const fixed = coerceKind(front, kind)
    const difficulty = ['1', '2', '3'].includes(String(row.difficulty ?? '')) ? String(row.difficulty) : '2'
    out.push({ front, back, kind: fixed, difficulty })
  }
  return out
}

/**
 * 写卡进 `cards`（`audit='pending'`）。同一单元同一正面视为重复，跳过而不是覆盖。
 *
 * @param {any} db
 * @param {any} lesson
 * @param {{ front: string, back: string, kind: string, difficulty: string }[]} cards
 */
export function writeLessonCards(db, lesson, cards) {
  const subject = db.prepare('SELECT id, name FROM subjects WHERE id = ?').get(lesson.subjectId)
  const subjectName = subject?.name ?? lesson.subjectId
  const ts = nowSec()
  return transact(db, () => {
    const resourceId = lesson.unit?.resourceId ?? ''
    // 门禁①：归档资料不再产卡。整批直接不写，由调用方显示原因。
    if (resourceStatus(db, resourceId) === 'archived') {
      return {
        written: 0,
        duplicates: 0,
        rejected: 0,
        blocked: cards.length,
        reason: 'RESOURCE_ARCHIVED',
        cards: [],
      }
    }
    const exists = db.prepare('SELECT id FROM cards WHERE unit_id = ? AND front = ?')
    // 门禁②：完全重复按 `(subject_id, front, back)` 判，跨单元、跨资源都算。
    const sameCard = db.prepare(
      'SELECT id FROM cards WHERE subject_id = ? AND TRIM(front) = ? AND TRIM(back) = ? LIMIT 1',
    )
    const insert = db.prepare(`
      INSERT INTO cards (id, subj, chap, src, kind, front, back, tag, extra,
        s, d, reps, lapses, state, last, due, last_grade,
        subject_id, resource_id, unit_id, difficulty, tags, audit, lesson_id)
      VALUES (?,?,?,?,?,?,?,'','',0,0,0,0,0,0,0,0,?,?,?,?,'',?,?)
    `)
    let written = 0
    let duplicates = 0
    let rejected = 0
    const ids = []
    const rejections = []
    for (const card of cards) {
      if (exists.get(lesson.unitId ?? '', card.front)) { duplicates += 1; continue }
      if (sameCard.get(lesson.subjectId ?? '', normalizeText(card.front), normalizeText(card.back))) {
        duplicates += 1
        continue
      }
      // 门禁③④：噪声正面 / 过短 / 带问号却标成 note·term。命中不丢原文，
      // 但只落 `audit='rejected'`，不进人工待审队列。
      const verdict = checkCard({
        front: card.front, back: card.back, kind: card.kind, enforceLength: true,
      })
      const kind = verdict.kind
      const audit = verdict.ok ? 'pending' : 'rejected'
      if (!verdict.ok) {
        rejected += 1
        rejections.push({ front: card.front, reason: verdict.reason })
      }
      const id = `selfstudy/${lesson.id}#${createHash('sha1').update(`${card.front}|${Date.now()}`).digest('hex').slice(0, 12)}`
      insert.run(
        id, subjectName, lesson.title, lesson.unit?.fileRelPath ?? '', kind,
        card.front, card.back,
        lesson.subjectId, resourceId, lesson.unitId ?? '', card.difficulty,
        // audit 保持 pending 等人工审核；lesson_id 按「单元的课节优先，其次当前课节」回填。
        audit, resolveLessonId(db, lesson.unitId ?? '', lesson.id),
      )
      ids.push(id)
      if (verdict.ok) written += 1
    }
    return { written, duplicates, rejected, rejections, cards: ids }
  })
}

/**
 * 手动出卡通道：任何时候都能用，不依赖模型。
 *
 * @param {any} db
 * @param {{ subjectId: string, unitId?: string, front: string, back: string,
 *   kind?: string, difficulty?: string, chap?: string, tags?: string }} input
 */
export function addManualCard(db, input) {
  const subjectId = String(input?.subjectId ?? '')
  if (!subjectId) throw new Error('subjectId 必填')
  const front = String(input?.front ?? '').trim()
  const back = String(input?.back ?? '').trim()
  if (front === '' || back === '') throw new Error('正面与背面都要填')
  const subject = db.prepare('SELECT id, name FROM subjects WHERE id = ?').get(subjectId)
  if (!subject) throw new Error(`学科不存在：${subjectId}`)

  const unitId = String(input?.unitId ?? '')
  const unit = unitId
    ? db.prepare('SELECT id, title, file_rel_path, resource_id FROM resource_units WHERE id = ?').get(unitId)
    : null
  const resourceId = unit?.resource_id ?? ''
  // 门禁①：手动通道同样不给归档资料加卡——那样复习时会拿旧结论问自己。
  if (resourceStatus(db, resourceId) === 'archived') {
    throw new Error('该单元所属资料已归档，不能再出卡；换用现行版本的单元')
  }
  // 门禁③④：手动卡不卡长度（学生手写「驻波」这种短正面是合理的），
  // 但版式噪声（`存疑`、`导读`…）与 kind 口径照样过闸。
  const verdict = checkCard({
    front, back, kind: input?.kind, enforceLength: false,
  })
  if (!verdict.ok && verdict.reason.startsWith('NOISE_FRONT')) {
    throw new Error(`「${front}」是教材版式词，不是可提问的知识点，请改写成问句`)
  }
  if (!verdict.ok && verdict.reason === 'BACK_TOO_SHORT' && back.length < 2) {
    throw new Error('背面太短')
  }
  const kind = verdict.kind ?? coerceKind(front, input?.kind)
  const dup = db.prepare(
    'SELECT id FROM cards WHERE subject_id = ? AND TRIM(front) = ? AND TRIM(back) = ? LIMIT 1',
  ).get(subjectId, normalizeText(front), normalizeText(back))
  if (dup) throw new Error(`这张卡已存在（同一学科、正面与背面完全相同）：${dup.id}`)
  const difficulty = ['1', '2', '3'].includes(String(input?.difficulty ?? '')) ? String(input.difficulty) : '2'
  const id = `manual/${subjectId}#${createHash('sha1').update(`${front}|${Date.now()}`).digest('hex').slice(0, 12)}`

  db.prepare(`
    INSERT INTO cards (id, subj, chap, src, kind, front, back, tag, extra,
      s, d, reps, lapses, state, last, due, last_grade,
      subject_id, resource_id, unit_id, difficulty, tags, audit, lesson_id)
    VALUES (?,?,?,?,?,?,?,'','',0,0,0,0,0,0,0,0,?,?,?,?,?,'pending',?)
  `).run(
    id, subject.name, String(input?.chap ?? unit?.title ?? ''), unit?.file_rel_path ?? '', kind, front, back,
    subjectId, unit?.resource_id ?? '', unitId, difficulty, String(input?.tags ?? ''),
    resolveLessonId(db, unitId, String(input?.lessonId ?? '')),
  )
  return { ok: true, id }
}

/* ───────────────────────── 费曼检验 ───────────────────────── */

/**
 * 费曼检验：学生复述 → 0–5 级 + 缺口清单。
 *
 * 无模型时退化为**自评**（`mode:'self'`）：学生自己点 0–5，`ai_note` 记下自评理由。
 * 自评也是有效的间隔重复信号——它比一个编造的评分更诚实。
 *
 * @param {any} db
 * @param {any} scope
 * @param {{ lessonId: string, note: string, selfLevel?: number }} opts
 */
export async function gradeFeynman(db, scope, opts) {
  const got = getLesson(db, opts?.lessonId)
  if (got.ok === false) return got
  const lesson = got.lesson
  const note = String(opts?.note ?? '').trim()
  if (note === '') return { ok: false, reason: '先写下你的复述', code: 'BAD_REQUEST' }

  const route = resolveAiRoute(scope)
  if (!route.available) {
    const level = clampWeight(opts?.selfLevel) ?? 0
    const clamped = Math.max(0, Math.min(5, Number(opts?.selfLevel ?? 0) || 0))
    const body = `【自评 ${clamped}/5 · ${FEYNMAN_LABEL[clamped]}】\n${note}`
    db.prepare('UPDATE study_lessons SET feynman_note = ?, mastery_level = ?, updated = ? WHERE id = ?')
      .run(body, clamped, nowSec(), lesson.id)
    return {
      ok: true,
      mode: 'self',
      level: clamped,
      label: FEYNMAN_LABEL[clamped],
      note: body,
      reason: `AI 不可用（${route.reason}），已按自评记录`,
      unused: level,
    }
  }

  const prompt = [
    '学生在用费曼法复述下面这份讲义的内容。请按 0–5 级评分。',
    '0 完全讲不出；1 只记得名词；2 能复述结论；3 能讲清因果；4 能举例与反例；5 能教别人并指出边界。',
    '只输出 JSON：{"level":0-5,"verdict":"一句话评价","gaps":["缺口1","缺口2"],"next":"下一步该补什么"}',
    '不要围栏、不要解释。',
    '',
    '讲义：',
    clip(lesson.content, 4000),
    '',
    '学生复述：',
    note.slice(0, 3000),
  ].join('\n')

  let answer = ''
  try {
    for await (const delta of streamText(scope, {
      prompt,
      maxTokens: 1200,
      timeoutMs: LESSON_TIMEOUT_MS,
    })) {
      if (delta.type === 'text') answer += delta.text
    }
  } catch (error) {
    return { ok: false, reason: String(error?.message ?? error), code: 'AI_FAILED' }
  }

  const parsed = parseFeynmanJson(answer)
  if (parsed === null) {
    return { ok: false, reason: '模型返回的不是评分 JSON，未写入', code: 'AI_PARSE_FAILED', raw: answer.slice(0, 600) }
  }
  const level = Math.max(0, Math.min(5, Number(parsed.level) || 0))
  const body = [
    `【AI 评分 ${level}/5 · ${FEYNMAN_LABEL[level]}】`,
    parsed.verdict ? `评价：${parsed.verdict}` : '',
    Array.isArray(parsed.gaps) && parsed.gaps.length ? `缺口：${parsed.gaps.join('；')}` : '',
    parsed.next ? `下一步：${parsed.next}` : '',
    '',
    note,
  ].filter((line) => line !== '').join('\n')
  db.prepare('UPDATE study_lessons SET feynman_note = ?, mastery_level = ?, updated = ? WHERE id = ?')
    .run(body, level, nowSec(), lesson.id)
  return {
    ok: true,
    mode: 'ai',
    level,
    label: FEYNMAN_LABEL[level],
    verdict: parsed.verdict ?? '',
    gaps: parsed.gaps ?? [],
    next: parsed.next ?? '',
    note: body,
    model: `${route.provider}/${route.model}`,
  }
}

/** 抠出费曼评分 JSON（容忍围栏与前后废话）。 */
export function parseFeynmanJson(text) {
  const source = String(text ?? '')
  const fence = source.match(/```(?:json)?\s*([\s\S]*?)```/i)
  const body = fence ? fence[1] : source
  const start = body.indexOf('{')
  const end = body.lastIndexOf('}')
  if (start < 0 || end <= start) return null
  try {
    const parsed = JSON.parse(body.slice(start, end + 1).replace(/,\s*([\]}])/g, '$1'))
    if (parsed === null || typeof parsed !== 'object') return null
    if (parsed.level === undefined) return null
    return {
      level: Number(parsed.level),
      verdict: String(parsed.verdict ?? ''),
      gaps: Array.isArray(parsed.gaps) ? parsed.gaps.map(String) : [],
      next: String(parsed.next ?? ''),
    }
  } catch {
    return null
  }
}

/** 手动标记课节完成（读完/讲通即算，不依赖模型）。 */
export function completeLesson(db, lessonId) {
  const info = db.prepare("UPDATE study_lessons SET status = 'completed', updated = ? WHERE id = ?")
    .run(nowSec(), String(lessonId ?? ''))
  if (Number(info.changes) === 0) return { ok: false, reason: `课节不存在：${lessonId}`, code: 'NOT_FOUND' }
  return { ok: true, lessonId, status: 'completed' }
}
