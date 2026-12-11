/**
 * 贴图落盘（M3.1）：`Ctrl+V` 贴进来的 ChemDraw / 机理截图。
 *
 * 计划要求存到 `user_images/`，卡片正文写相对路径。落点定为
 * `<dataDir>/user_images/<subject>/<yyyymmdd>-<sha1>.<ext>`：
 *
 * - **跟 dataDir 走**，于是「每日备份 / 整体迁移 / 换机器」只搬一个目录；
 * - **`sha1` 做文件名**，同一张图反复贴只落一份，正文里也就能安全去重；
 * - **`yyyymmdd` 前缀**让目录按时间自然排序，人工翻文件夹时看得懂。
 *
 * 只接受 PNG/JPEG/WebP/GIF 四种——浏览器 `paste` 事件给的 `image/*` 基本就这些，
 * 而 SVG 带脚本，写进可公开读取的目录等于给自己开一个 XSS 口子，所以挡掉。
 */

import { createHash } from 'node:crypto'
import { mkdirSync, writeFileSync, existsSync, statSync } from 'node:fs'
import { join } from 'node:path'

import { storeAsset } from './md-normalizer.js'

/** 目录名（相对 dataDir）。 */
export const IMAGE_DIR = 'user_images'

/** 允许的图片类型 → 扩展名。键是 MIME，值是落盘扩展名。 */
export const IMAGE_TYPES = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
}

/** 单张图上限 12 MB：一张机理截图远用不到这么大，超了基本是贴错了东西。 */
export const IMAGE_MAX_BYTES = 12 * 1024 * 1024

/**
 * 从 data URL 或裸 base64 里取出 MIME 与字节。
 *
 * 浏览器 `FileReader.readAsDataURL` 给的是 `data:image/png;base64,....`；
 * 也允许客户端直接发裸 base64，此时按 `declared` 兜底。
 *
 * @param {string} data
 * @param {string} [declared]
 * @returns {{ mime: string, bytes: Buffer }}
 */
export function decodeImagePayload(data, declared = '') {
  const raw = String(data ?? '').trim()
  if (raw === '') throw new Error('图片内容为空')
  const m = /^data:([^;,]+)(;base64)?,([\s\S]*)$/.exec(raw)
  if (m) {
    const mime = m[1].toLowerCase()
    const body = m[2] ? m[3] : Buffer.from(decodeURIComponent(m[3]), 'binary').toString('base64')
    return { mime, bytes: Buffer.from(body, 'base64') }
  }
  const mime = String(declared ?? '').toLowerCase()
  if (!mime) throw new Error('缺少图片类型（data URL 或 mime 字段）')
  return { mime, bytes: Buffer.from(raw, 'base64') }
}

/**
 * 存一张图，返回相对 `dataDir` 的 POSIX 路径（正文里就写这个）。
 *
 * 传入 `db` 时**同时**把这张图登记进学科资产池（`vault/<subject>/assets/<sha256>.<ext>`
 * + `media_assets(source_type='user_paste')`）。两处落盘看起来重复，但职责不同：
 * `user_images/` 是「粘贴即用」的稳定 URL 约定，资产池是「被切片正文引用、
 * 参与引用计数与去重」的唯一来源；不登记的话课件导出与迁移都会把贴图当成孤儿。
 *
 * @param {string} dataDir
 * @param {{ subjectId: string, data: string, mime?: string, now?: Date,
 *           db?: import('node:sqlite').DatabaseSync }} input
 * @returns {{ relPath: string, bytes: number, deduped: boolean, mime: string,
 *            sha256: string | null, assetRelPath: string | null }}
 */
export function saveUserImage(dataDir, input) {
  const subjectId = String(input?.subjectId ?? '').trim()
  if (subjectId === '') throw new Error('subjectId 必填')
  // 学科 id 会变成目录名，挡掉路径分隔符与 `..`。
  if (!/^[A-Za-z0-9_.-]+$/.test(subjectId) || subjectId === '.' || subjectId === '..') {
    throw new Error(`subjectId 不能用作目录名：${subjectId}`)
  }

  const { mime, bytes } = decodeImagePayload(input?.data, input?.mime)
  const ext = IMAGE_TYPES[mime]
  if (!ext) {
    throw new Error(`不支持的图片类型：${mime || '(空)'}；只接受 ${Object.keys(IMAGE_TYPES).join(' / ')}`)
  }
  if (bytes.length === 0) throw new Error('图片内容为空')
  if (bytes.length > IMAGE_MAX_BYTES) {
    throw new Error(`图片超过 ${Math.round(IMAGE_MAX_BYTES / 1024 / 1024)} MB`)
  }

  const now = input?.now instanceof Date ? input.now : new Date()
  const stamp = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, '0')}${String(now.getDate()).padStart(2, '0')}`
  const digest = createHash('sha1').update(bytes).digest('hex')
  const name = `${stamp}-${digest}.${ext}`
  const dir = join(dataDir, IMAGE_DIR, subjectId)
  const full = join(dir, name)

  let deduped = false
  if (existsSync(full)) {
    deduped = true
  } else {
    mkdirSync(dir, { recursive: true })
    writeFileSync(full, bytes)
  }

  let sha256 = null
  let assetRelPath = null
  if (input?.db) {
    const stored = storeAsset(input.db, {
      dataDir,
      subjectId,
      buffer: bytes,
      ext,
      mime,
      sourceType: 'user_paste',
    })
    sha256 = stored.filename.slice(0, 64)
    assetRelPath = stored.relPath
  }

  return {
    relPath: `${IMAGE_DIR}/${subjectId}/${name}`,
    bytes: statSync(full).size,
    deduped,
    mime,
    sha256,
    assetRelPath,
  }
}

/**
 * 把用户贴图的相对路径解析成绝对路径，供静态路由使用。
 *
 * 只认 `user_images/<subject>/<file>` 这一种形状：越界、缺段、非法扩展名一律
 * 返回 `''`，让调用方走 404。`sendFile` 还有一层前缀校验，这里是第一道。
 *
 * @param {string} dataDir
 * @param {string} relPath
 * @returns {string}
 */
export function resolveUserImage(dataDir, relPath) {
  const cleaned = String(relPath ?? '').replace(/\\/g, '/').replace(/^\/+/, '')
  const parts = cleaned.split('/')
  if (parts.length !== 3) return ''
  if (parts[0] !== IMAGE_DIR) return ''
  const [dir, subjectId, file] = parts
  if (!/^[A-Za-z0-9_.-]+$/.test(subjectId) || subjectId === '.' || subjectId === '..') return ''
  if (!/^[0-9]{8}-[0-9a-f]{40}\.(png|jpg|webp|gif)$/.test(file)) return ''
  return join(dataDir, dir, subjectId, file)
}

/**
 * 卡片正文里的贴图引用写成 `![](user_images/<subject>/<file>)`；前端按
 * `/selfstudy/user-images/...` 取。这里给前端一个稳定的 URL 前缀常量。
 */
export const IMAGE_URL_PREFIX = 'user-images'

/** 供静态路由判断扩展名是否属于贴图。 */
export const IMAGE_EXTS = new Set(Object.values(IMAGE_TYPES).map((e) => `.${e}`))
