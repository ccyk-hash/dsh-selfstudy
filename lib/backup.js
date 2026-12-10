/**
 * 每日滚动备份（M3.1）。
 *
 * 计划要求「每日滚动备份 `study.db`（7 份）」。落点选在 `openStudyDb`：宿主、
 * 夹具服务、校验脚本走的都是同一个开库入口，放在这里就不存在「某个入口忘了备份」
 * 的洞。
 *
 * 三条实现约束：
 *
 * 1. **用 `VACUUM INTO`，不用文件拷贝。** 库开着 WAL，直接 `copyFile` 会拿到
 *    半写状态；`VACUUM INTO` 由 SQLite 自己给出一致快照。
 * 2. **一天一次，靠文件名判重。** 今天的文件已存在就跳过——比记 marker 文件可靠，
 *    因为备份文件本身就是那个 marker，不会出现「marker 有、备份没」的错位。
 * 3. **备份失败绝不影响开库。** 磁盘满、目录只读都只记一条 `error`，把 `db` 照常
 *    返回；备份是保险，不是启动前置条件。
 */

import { existsSync, mkdirSync, readdirSync, statSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'

/** 保留份数。 */
export const BACKUP_KEEP = 7

/** 备份目录名（相对 dataDir）。 */
export const BACKUP_DIR = 'backups'

/** `study-YYYYMMDD.db` */
const BACKUP_RE = /^study-(\d{8})\.db$/

/**
 * 本地日期串 `YYYYMMDD`。
 * @param {Date} [now]
 */
export function stampOf(now = new Date()) {
  const y = now.getFullYear()
  const m = String(now.getMonth() + 1).padStart(2, '0')
  const d = String(now.getDate()).padStart(2, '0')
  return `${y}${m}${d}`
}

/**
 * 列出已有备份，按日期升序（旧 → 新）。
 * @param {string} dataDir
 * @returns {{ file: string, stamp: string, size: number }[]}
 */
export function listBackups(dataDir) {
  const dir = join(dataDir, BACKUP_DIR)
  if (!existsSync(dir)) return []
  const out = []
  for (const name of readdirSync(dir)) {
    const m = BACKUP_RE.exec(name)
    if (!m) continue
    const full = join(dir, name)
    let size = 0
    try {
      size = statSync(full).size
    } catch {
      continue
    }
    out.push({ file: full, stamp: m[1], size })
  }
  out.sort((a, b) => a.stamp.localeCompare(b.stamp))
  return out
}

/**
 * 删掉超出 `keep` 的最旧备份。只删匹配 `study-YYYYMMDD.db` 的文件，目录里别的
 * 东西一律不碰——备份目录不该成为第二个清理目标。
 * @param {string} dataDir
 * @param {number} keep
 * @returns {string[]} 被删掉的文件名
 */
export function pruneBackups(dataDir, keep = BACKUP_KEEP) {
  const all = listBackups(dataDir)
  const drop = all.slice(0, Math.max(all.length - keep, 0))
  const removed = []
  for (const item of drop) {
    try {
      unlinkSync(item.file)
      removed.push(item.file)
    } catch {
      /* 删不掉就留着，下次再试；不该因此中断 */
    }
  }
  return removed
}

/**
 * 今天的备份不存在就做一份，然后把总数裁到 `keep`。
 *
 * @param {any} db - 已打开的 study.db 句柄。
 * @param {string} dataDir
 * @param {{ keep?: number, now?: Date }} [opts]
 * @returns {{ created: boolean, file: string, pruned: string[], error: string }}
 */
export function ensureDailyBackup(db, dataDir, opts = {}) {
  const keep = Number(opts.keep ?? BACKUP_KEEP) || BACKUP_KEEP
  const stamp = stampOf(opts.now ?? new Date())
  const dir = join(dataDir, BACKUP_DIR)
  const file = join(dir, `study-${stamp}.db`)

  if (existsSync(file)) {
    return { created: false, file, pruned: [], error: '' }
  }

  try {
    mkdirSync(dir, { recursive: true })
    // 路径里的反斜杠在 SQL 字符串里是转义符，统一成 `/` 再拼。
    const target = file.replace(/\\/g, '/').replace(/'/g, "''")
    db.exec(`VACUUM INTO '${target}'`)
  } catch (error) {
    return { created: false, file, pruned: [], error: String(error?.message ?? error) }
  }

  return { created: true, file, pruned: pruneBackups(dataDir, keep), error: '' }
}
