/**
 * FSRS-5 调度器 —— `study.py` 的纯 JS 逐行复刻。
 *
 * 复刻目标：与 `D:/workbuddy/sutdy/tools/study/study.py`（L387-462）在 916 张真实卡片上
 * 任意评分序列的 `s / d / due` 差值全部 `< 1e-12`。因此这里**不做任何"改进"**：
 * 不换公式、不改 clamp 边界、不调整运算顺序 —— IEEE-754 双精度下 `a * (b * c)` 与
 * `(a * b) * c` 都可能差 1 ulp，顺序即语义。
 *
 * 两个必须原样保留的不对称点（读源码时极易漏掉）：
 *   1. `state === 1`（学习中）分支：先 `s = nextStability(d, s, r, g)`（用**旧** d），
 *      再 `d = nextDifficulty(d, g)`；
 *   2. `state === 2`（复习中）分支：先 `d = nextDifficulty(d, g)`，再用**新** d 算
 *      `s = nextStability(d, s, r, g)`。
 * 两个分支看起来只差两行顺序，但 lapse（g=1）时 `d ** -W[12]` 会放大这个差异。
 */

/** FSRS-5 默认权重（open-spaced-repetition/fsrs-rs 的 DEFAULT_PARAMETERS），19 项。 */
export const W = Object.freeze([
  0.40255, 1.18385, 3.173, 15.69105, 7.1949, 0.5345, 1.4604, 0.0046,
  1.54575, 0.1192, 1.01925, 1.9395, 0.11, 0.29605, 2.2698, 0.2315,
  2.9898, 0.51655, 0.6621,
])

export const DECAY = -0.5
export const FACTOR = 19.0 / 81.0 // 使 R(t=S)=0.9
export const DAY = 86400.0
export const RETENTION = 0.9

/** 保留概率：距上次复习 elapsedDays 天后，稳定度为 s 的卡片还能记住的概率。 */
export function retrievability(elapsedDays, s) {
  if (s <= 0) return 0.0
  return (1.0 + (FACTOR * Math.max(0.0, elapsedDays)) / s) ** DECAY
}

/** 首次评分后的初始稳定度：直接取前四个权重，下限 0.1 天。 */
export function initStability(g) {
  return Math.max(0.1, W[Math.max(0, Math.min(3, g - 1))])
}

/** 首次评分后的初始难度：以"记得"(g=3) 为基准，每级偏移 W[5]，夹在 1..10。 */
export function initDifficulty(g) {
  return Math.min(10.0, Math.max(1.0, W[4] - (g - 3) * W[5]))
}

/** 难度更新：先按评分线性调整，再向 initDifficulty(4) 做 W[7] 比例的均值回归。 */
export function nextDifficulty(d, g) {
  let d2 = d - W[6] * (g - 3)
  d2 = W[7] * initDifficulty(4) + (1 - W[7]) * d2
  return Math.min(10.0, Math.max(1.0, d2))
}

/**
 * 稳定度更新。
 * g=1（遗忘）走独立的 lapse 公式，会显著压低 s；其余评分走增长公式，
 * g=2 乘 W[15]（难度惩罚）、g=4 乘 W[16]（简单奖励）。上限 36500 天。
 */
export function nextStability(d, s, r, g) {
  if (g === 1) {
    const s2 =
      W[11] *
      d ** -W[12] *
      ((s + 1) ** W[13] - 1) *
      Math.exp((1 - r) * W[14])
    return Math.max(0.1, Math.min(s2, 36500.0))
  }
  const hard = g === 2 ? W[15] : 1.0
  const easy = g === 4 ? W[16] : 1.0
  const s2 =
    s *
    (1 +
      Math.exp(W[8]) *
        (11 - d) *
        s ** -W[9] *
        (Math.exp((1 - r) * W[10]) - 1) *
        hard *
        easy)
  return Math.max(0.1, Math.min(s2, 36500.0))
}

/** 由稳定度反推间隔天数（默认目标保留率 0.9）。 */
export function intervalDays(s, retention = RETENTION) {
  if (s <= 0) return 0.0
  return Math.max(0.0, (s / FACTOR) * (retention ** (1 / DECAY) - 1))
}

/**
 * 单步调度。`row` 是 cards 表的进度字段子集（s/d/state/reps/lapses/last）。
 * grade: 1=忘了 2=勉强 3=记得 4=很熟
 *
 * 与 study.py 一致地用 `row.x || 0` 取默认值 —— 0 与 null 同样落到 0，
 * 因为旧库把未开始的卡存成 0 而不是 NULL。
 *
 * `retention` 是可选的第 4 个参数（M3.1）：冲刺阶段按 `desired_retention=0.95`
 * 缩短间隔。**默认值仍是 `RETENTION`（0.9）**，所以不传参的调用点——包括
 * `scripts/verify-fsrs.mjs` 里逐例比对 study.py 的门禁——行为一字未变。
 */
export function schedule(row, grade, now, retention = RETENTION) {
  const t = now ?? Date.now() / 1000
  let s = row.s || 0.0
  let d = row.d || 0.0
  let state = row.state || 0
  let reps = row.reps || 0
  let lapses = row.lapses || 0

  if (state === 0) {
    // 新卡：不查保留率，直接按首评落 s/d。
    s = initStability(grade)
    d = initDifficulty(grade)
    state = 1
  } else if (state === 1) {
    // 学习中：先用旧 d 算新 s，再更新 d（顺序不可换）。
    const r = retrievability((t - row.last) / DAY, s)
    s = nextStability(d, s, r, grade)
    d = nextDifficulty(d, grade)
    state = grade >= 3 ? 2 : 1
  } else {
    // 复习中：先更新 d，再用新 d 算 s（顺序与上一分支相反）。
    const r = retrievability((t - row.last) / DAY, s)
    d = nextDifficulty(d, grade)
    s = nextStability(d, s, r, grade)
    if (grade === 1) {
      state = 1
      lapses += 1
    }
  }

  reps += 1
  let interval = intervalDays(s, retention)
  if (grade === 1) interval = Math.min(interval, 1.0) // 忘了当天/次日再见
  const due = t + Math.max(interval, 0.25) * DAY

  return { s, d, state, reps, lapses, last: t, due, interval, last_grade: grade }
}

export const GRADE_NAME = { 1: '忘了', 2: '勉强', 3: '记得', 4: '很熟' }
