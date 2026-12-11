/**
 * web/js/urls.js — 前端 URL 收口（纯函数，无 DOM 依赖）。
 *
 * 三处调用方曾经各写一份路径拼接（`app.js` 的 `resolveRel`/`vaultUrl`/
 * `imageUrl`、`render.js` 里对 `imageUrl` 的裸引用），结果 `render.js` 在
 * 遇到贴图时抛 `ReferenceError: imageUrl is not defined`。这里收成唯一实现：
 *
 * - `resolveRel(baseUrl, src)`：相对链接按文档所在目录解析。
 * - `vaultUrl(subjectId, relPath)`：金库静态路由，`<mount>/vault/<学科>/<rel>`。
 * - `assetUrl(src, { subjectId, baseUrl })`：把 `../assets/<sha>.<ext>` 这类
 *   相对图片改写成金库资产目录。切片落在 `vault/<学科>/<角色>/<资源>/<seq>.md`
 *   且 `assets/` 在 `vault/<学科>/assets/`，正文里的 `../assets/x.png` 若按
 *   文档目录解析会 404，所以这一步是「四步管线」的第 3 步。
 */

/** 宿主的挂载前缀：由 `/selfstudy/…` 提供服务时用绝对前缀，否则退回相对。 */
const MOUNT = typeof location !== 'undefined' && location.pathname.startsWith('/selfstudy')
  ? '/selfstudy'
  : '.'

const encodePath = (relPath) =>
  String(relPath ?? '').split('/').map(encodeURIComponent).join('/')

export function resolveRel(baseUrl, src) {
  const s = String(src ?? '')
  if (/^[a-z]+:|^\/|^#/i.test(s)) return s
  const base = String(baseUrl ?? '')
  const dir = base.endsWith('/') ? base : base.slice(0, base.lastIndexOf('/') + 1)
  return dir + s.replace(/^\.\//, '')
}

export function vaultUrl(subjectId, relPath) {
  return `${MOUNT}/vault/${encodeURIComponent(subjectId)}/${encodePath(relPath)}`
}

/** 金库资产目录（`vault/<学科>/assets/<sha>.<ext>`）的 HTTP 地址。 */
export function vaultAssetUrl(subjectId, filename) {
  return `${MOUNT}/vault/${encodeURIComponent(subjectId)}/assets/${encodeURIComponent(filename)}`
}

/**
 * 正文里的图片路径 → 可请求的 URL。
 *
 * 1. `../assets/<file>`（任意层级）→ `vault/<学科>/assets/<file>`；
 * 2. `user_images/<学科>/<file>` → `<mount>/user-images/<学科>/<file>`；
 * 3. 其余相对路径按 `baseUrl` 解析（保持既有讲义图片行为）。
 */
export function imageUrl(src, options = {}) {
  const s = String(src ?? '')
  const { subjectId = '', baseUrl = typeof location !== 'undefined' ? location.pathname : '' } = options

  const asset = /^(?:\.\.\/)+assets\/([^/?#]+)$/.exec(s)
  if (asset) {
    const filename = decodeURIComponent(asset[1])
    return subjectId ? vaultAssetUrl(subjectId, filename) : `${MOUNT}/assets/${encodePath(asset[1])}`
  }

  const legacyAsset = /^assets\/([^/?#]+)$/.exec(s)
  if (legacyAsset && subjectId) return vaultAssetUrl(subjectId, decodeURIComponent(legacyAsset[1]))

  if (/^user_images\//.test(s)) {
    return `${MOUNT}/user-images/${encodePath(s.slice('user_images/'.length))}`
  }

  return resolveRel(baseUrl, s)
}
