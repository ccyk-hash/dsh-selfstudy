/**
 * lib/vault-assets.js — 金库资产路由的白名单（Host 与 `serve-desk.mjs` 共用）。
 *
 * `.md` 正文里的插图统一写成 `../assets/<sha256>.<ext>`，浏览器请求的形状是
 * `<学科>/assets/<文件名>`。切片本身允许任意路径（`<角色>/<资源>/<seq>.md`），
 * 但 `/assets/` 这一层只可能是归一化器落盘的哈希图，所以这里做严格白名单：
 *
 * - 文件名必须 `^[a-f0-9]{16,64}\.(png|jpg|jpeg|webp|svg)$`（16–64 位 hex）；
 * - 不允许 `..`、绝对路径、编码后的斜杠。
 *
 * 命中白名单 → `{ subjectId, filename }`；形状对但文件名非法 → `null`（调用方
 * 必须回 404，不能落到通用 `sendFile` 上，否则 `assets/../../secret` 会被
 * 前缀校验之外的路径拼装碰到）。
 */

export const ASSET_FILE_RE = /^[a-f0-9]{16,64}\.(?:png|jpe?g|webp|svg)$/i

/**
 * @param {string} relPath 去掉 `vault/` 前缀后的相对路径（已 decode）
 * @returns {{ subjectId: string, filename: string } | null}
 */
export function parseVaultAssetPath(relPath) {
  const rel = String(relPath ?? '').replace(/^\/+/, '')
  if (rel === '' || rel.includes('..') || rel.includes('%2f') || rel.includes('%2F')) return null
  const parts = rel.split('/')
  if (parts.length !== 3 || parts[1] !== 'assets') return null
  const [subjectId, , filename] = parts
  if (!ASSET_FILE_RE.test(filename)) return null
  return { subjectId, filename }
}

/** 路径是否「看起来是」资产请求（用于把非法资产和普通 `.md` 请求区分开）。 */
export function looksLikeAssetPath(relPath) {
  const rel = String(relPath ?? '').replace(/^\/+/, '')
  return /(^|\/)assets\//.test(rel)
}
