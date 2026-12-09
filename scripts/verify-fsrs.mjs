#!/usr/bin/env node
/**
 * 1.2 差分门禁 —— 916 张真实卡片 × 4 种评分 × 3 轮，逐项比对 `s / d / due`。
 *
 * 基准来自 `scripts/fsrs-ref.py`：它 import 真实的 `study.py` 并调用其 `schedule()`，
 * 因此比较的是"我的 JS 复刻 vs 生产 Python"，而不是"我的 JS vs 我抄的 JS"。
 *
 * 门禁：任一字段 |Δ| >= 1e-12 即 FAIL，退出码 1。计划明写不通过禁止进入 1.3。
 *
 * 用法：
 *   node scripts/verify-fsrs.mjs                 # 默认读 DATA_DIR 的 study.db
 *   node scripts/verify-fsrs.mjs --db <path>     # 指定库
 *   node scripts/verify-fsrs.mjs --keep          # 保留中间 ref.json 便于排查
 */
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  W, DECAY, FACTOR, DAY, RETENTION,
  retrievability, initStability, initDifficulty,
  nextDifficulty, nextStability, intervalDays, schedule,
} from '../lib/fsrs.js'

const HERE = dirname(fileURLToPath(import.meta.url))
const PKG_ROOT = resolve(HERE, '..')
const TOL = 1e-12

const args = process.argv.slice(2)
const argOf = (name, fallback) => {
  const i = args.indexOf(name)
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback
}
const KEEP = args.includes('--keep')

function dataDir() {
  const cfg = process.env.DSH_STUDY_CONFIG
    ?? join(homedir(), '.dsh', 'dsh-study', 'config.json')
  if (existsSync(cfg)) {
    try {
      const j = JSON.parse(readFileSync(cfg, 'utf8'))
      if (typeof j.dataDir === 'string' && j.dataDir) return j.dataDir
    } catch { /* 落到默认 */ }
  }
  return 'D:/dsh/selfstudy/data'
}

const DB = resolve(argOf('--db', join(dataDir(), 'study.db')))

let pass = 0
let fail = 0
const failures = []

function check(label, ok, detail = '') {
  if (ok) {
    pass += 1
  } else {
    fail += 1
    if (failures.length < 20) failures.push(`${label}${detail ? ` — ${detail}` : ''}`)
  }
}

/** 比对一个浮点字段；NaN/Infinity 必须两侧同时出现才算一致。 */
function cmpFloat(label, a, b) {
  if (Number.isNaN(a) && Number.isNaN(b)) return true
  if (a === b) return true
  const delta = Math.abs(a - b)
  if (delta < TOL) return true
  check(label, false, `js=${a} py=${b} Δ=${delta.toExponential(3)}`)
  return false
}

function main() {
  console.log('dsh-selfstudy · verify-fsrs (1.2 门禁)')
  console.log('─'.repeat(64))
  console.log(`  DB: ${DB}`)
  if (!existsSync(DB)) {
    console.error(`  ✗ 找不到数据库：${DB}`)
    process.exit(1)
  }

  // ── ① 权重与常量逐项对齐
  const refPath = join(tmpdir(), `fsrs-ref-${process.pid}.json`)
  const pyScript = join(PKG_ROOT, 'scripts', 'fsrs-ref.py')
  const pyOut = execFileSync(
    process.env.PYTHON ?? 'python',
    [pyScript, '--db', DB, '--out', refPath],
    { encoding: 'utf8', env: { ...process.env, PYTHONIOENCODING: 'utf-8' } },
  ).trim()
  console.log(`  ${pyOut}`)
  const ref = JSON.parse(readFileSync(refPath, 'utf8'))

  let weightsOk = ref.weights.length === W.length
  for (let i = 0; i < Math.min(ref.weights.length, W.length); i += 1) {
    if (ref.weights[i] !== W[i]) weightsOk = false
  }
  check('① 19 个 FSRS 权重与 study.py 逐位相同', weightsOk,
    weightsOk ? '' : `len js=${W.length} py=${ref.weights.length}`)
  check('② DECAY === -0.5', DECAY === ref.decay, `js=${DECAY} py=${ref.decay}`)
  check('③ FACTOR === 19/81', FACTOR === ref.factor,
    `js=${FACTOR} py=${ref.factor}`)
  check('④ DAY === 86400', DAY === ref.day, `js=${DAY} py=${ref.day}`)
  check('⑤ RETENTION === 0.9', RETENTION === ref.retention,
    `js=${RETENTION} py=${ref.retention}`)

  // ── ② 纯函数抽查（边界 + 随机点），确保不只在卡片路径上碰巧相等
  let pureOk = true
  const sProbe = [0, 0.1, 1, 3.173, 21, 100, 365, 3650, 36500]
  const rProbe = [0, 0.05, 0.5, 0.9, 0.99]
  const dProbe = [1, 1.5, 5, 7.1949, 9.9, 10]
  for (const s of sProbe) {
    for (const el of [0, 0.5, 1, 5, 30, 365]) {
      const js = retrievability(el, s)
      // 用与 Python 完全相同的表达式复算一遍作为交叉验证
      const py = s <= 0 ? 0.0 : (1.0 + FACTOR * Math.max(0.0, el) / s) ** DECAY
      if (!cmpFloat(`retrievability(${el},${s})`, js, py)) pureOk = false
    }
    for (const g of [1, 2, 3, 4]) {
      cmpFloat(`initStability(${g})`, initStability(g), W[Math.max(0, Math.min(3, g - 1))])
    }
  }
  for (const g of [1, 2, 3, 4]) {
    const py = Math.min(10.0, Math.max(1.0, W[4] - (g - 3) * W[5]))
    if (!cmpFloat(`initDifficulty(${g})`, initDifficulty(g), py)) pureOk = false
  }
  for (const d of dProbe) {
    for (const g of [1, 2, 3, 4]) {
      const pyD = Math.min(10.0, Math.max(1.0,
        W[7] * Math.min(10.0, Math.max(1.0, W[4] - (4 - 3) * W[5]))
        + (1 - W[7]) * (d - W[6] * (g - 3))))
      if (!cmpFloat(`nextDifficulty(${d},${g})`, nextDifficulty(d, g), pyD)) pureOk = false
    }
  }
  for (const s of [0.1, 1, 3.173, 21, 100, 1000]) {
    for (const r of rProbe) {
      for (const d of [1, 5, 10]) {
        for (const g of [1, 2, 3, 4]) {
          const js = nextStability(d, s, r, g)
          let py
          if (g === 1) {
            py = Math.max(0.1, Math.min(
              W[11] * d ** -W[12] * ((s + 1) ** W[13] - 1) * Math.exp((1 - r) * W[14]),
              36500.0))
          } else {
            const hard = g === 2 ? W[15] : 1.0
            const easy = g === 4 ? W[16] : 1.0
            py = Math.max(0.1, Math.min(
              s * (1 + Math.exp(W[8]) * (11 - d) * s ** -W[9]
                * (Math.exp((1 - r) * W[10]) - 1) * hard * easy), 36500.0))
          }
          if (!cmpFloat(`nextStability(${d},${s},${r},${g})`, js, py)) pureOk = false
        }
      }
    }
  }
  for (const s of sProbe) {
    for (const ret of [0.7, 0.8, 0.9, 0.95]) {
      const py = s <= 0 ? 0.0 : Math.max(0.0, (s / FACTOR) * (ret ** (1 / DECAY) - 1))
      if (!cmpFloat(`intervalDays(${s},${ret})`, intervalDays(s, ret), py)) pureOk = false
    }
  }
  // 上限截断专项：s 取到 1e6 量级时 nextStability 必然撞 36500 上限，
  // 这样才能验证「上限常量本身」没被改（真实卡片 3 轮内到不了这个量级）。
  let capOk = true
  for (const s of [1e4, 1e5, 1e6, 1e7]) {
    for (const d of [1, 5, 10]) {
      for (const r of [0.05, 0.5, 0.9]) {
        for (const g of [1, 2, 3, 4]) {
          const js = nextStability(d, s, r, g)
          if (!(js <= 36500.0 && js >= 0.1)) {
            capOk = false
            check(`nextStability 上限 [${d},${s},${r},${g}]`, false, `js=${js}`)
          }
        }
      }
    }
  }
  // 与 Python 常量对照：ref 里没有导出上限，改由"极端输入必被截到同一值"来验证
  const capProbe = nextStability(1, 1e6, 0.05, 4)
  check('⑥b nextStability 增长分支上限截断到 36500', capProbe === 36500.0 && capOk,
    `js=${capProbe}`)

  // lapse 分支（g=1）是**另一行**同常量代码，必须单独探。要撞到上限需要极大的 s：
  // ((s+1)^W13 - 1) * W11 只有在 s ≈ 1e28 以上才会超过 36500。
  let lapseCapOk = true
  for (const s of [1e28, 1e29, 1e30, 1e31]) {
    for (const d of [1, 5, 10]) {
      for (const r of [0.05, 0.5, 0.9]) {
        const js = nextStability(d, s, r, 1)
        if (js !== 36500.0) {
          lapseCapOk = false
          check(`nextStability lapse 上限 [${d},${s},${r}]`, false, `js=${js}`)
        }
      }
    }
  }
  check('⑥c nextStability lapse 分支上限截断到 36500', lapseCapOk,
    lapseCapOk ? '' : '见上方明细')

  check('⑥ 纯函数边界抽查全部一致（retrievability/init/next/interval）', pureOk)

  // ── ③ 主门禁：逐卡逐评分逐轮
  let stepCount = 0
  let sOk = 0, dOk = 0, dueOk = 0, metaOk = 0
  let worst = { s: 0, d: 0, due: 0 }

  for (const c of ref.cases) {
    const card = c.id
    // 用与 Python 侧相同的初始 row（Python 从库里读，这里从 ref 反推需要库，
    // 所以改用 ref 的 case 顺序与库对齐：直接再查一次库代价高，改为把初始值
    // 内联进 payload 更稳 —— 见下方 ref.cards 补丁）
    const base = ref.cards[card]
    let row = { ...base }
    for (const step of c.steps) {
      const now = ref.base_ts + step.round * ref.round_stride_days * DAY
      const js = schedule(row, c.grade, now)
      stepCount += 1
      if (cmpFloat(`[${card} g${c.grade} r${step.round}] s`, js.s, step.s)) sOk += 1
      else worst.s = Math.max(worst.s, Math.abs(js.s - step.s))
      if (cmpFloat(`[${card} g${c.grade} r${step.round}] d`, js.d, step.d)) dOk += 1
      else worst.d = Math.max(worst.d, Math.abs(js.d - step.d))
      if (cmpFloat(`[${card} g${c.grade} r${step.round}] due`, js.due, step.due)) dueOk += 1
      else worst.due = Math.max(worst.due, Math.abs(js.due - step.due))
      if (js.state === step.state && js.reps === step.reps && js.lapses === step.lapses) {
        metaOk += 1
      } else {
        check(`[${card} g${c.grade} r${step.round}] state/reps/lapses`,
          false,
          `js=${js.state}/${js.reps}/${js.lapses} py=${step.state}/${step.reps}/${step.lapses}`)
      }
      row = {
        s: js.s, d: js.d, state: js.state,
        reps: js.reps, lapses: js.lapses, last: js.last,
      }
    }
  }

  console.log(`  卡片 ${ref.card_count} × 评分 4 × 轮次 ${ref.round_stride_days ? '3' : '?'} = ${stepCount} 步`)
  console.log(`  s  一致 ${sOk}/${stepCount}   最大 Δ=${worst.s.toExponential(3)}`)
  console.log(`  d  一致 ${dOk}/${stepCount}   最大 Δ=${worst.d.toExponential(3)}`)
  console.log(`  due 一致 ${dueOk}/${stepCount}   最大 Δ=${worst.due.toExponential(3)}`)
  console.log(`  状态机一致 ${metaOk}/${stepCount}`)

  check(`⑦ s 全部 < ${TOL}`, sOk === stepCount, `${sOk}/${stepCount}`)
  check(`⑧ d 全部 < ${TOL}`, dOk === stepCount, `${dOk}/${stepCount}`)
  check(`⑨ due 全部 < ${TOL}`, dueOk === stepCount, `${dueOk}/${stepCount}`)
  check('⑩ state/reps/lapses 全等', metaOk === stepCount, `${metaOk}/${stepCount}`)

  if (!KEEP) rmSync(refPath, { force: true })
  else console.log(`  (保留中间文件 ${refPath})`)

  console.log('─'.repeat(64))
  if (fail === 0) {
    console.log(`全绿：${pass}/${pass} 项通过`)
    console.log('1.2 门禁通过 → 可进入 1.3')
    return 0
  }
  console.log(`失败：${fail} 项`)
  for (const f of failures) console.log(`  ✗ ${f}`)
  console.log('1.2 门禁未通过 → 禁止进入 1.3')
  return 1
}

process.exit(main())
