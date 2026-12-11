/**
 * 最小 ZIP 读写（M4.3 数据逃生舱用）。
 *
 * 为什么自己写而不装依赖：`.apkg` 就是一个 ZIP 包着 `collection.anki2` 与
 * `media`。Node 24 的 `node:zlib` 已经提供 `crc32` 与 `deflateRawSync` /
 * `inflateRawSync`，缺的只是「按 ZIP 结构把字节拼起来」这一层壳。为了一个
 * 导出功能引入 `archiver` / `jszip` 之类会把插件体积抬上去，也会给宿主
 * 打包带来额外风险，不值得。
 *
 * 只实现**必需**的子集，够用且可验证：
 *   - 写：store（0）与 deflate（8）两种方法，无 ZIP64、无加密、无分卷；
 *     文件名一律按 UTF-8 写入并置通用标志位 11（EFS），这样中文文件名在
 *     Windows 资源管理器与 `unzip` 里都不会乱码。
 *   - 读：只为验收脚本服务（解回来比对内容），支持 store/deflate。
 *
 * 参考：PKWARE APPNOTE.TXT §4.3（local file header）、§4.3.12（central
 * directory）、§4.3.16（EOCD）。
 */

import { crc32, deflateRawSync, inflateRawSync } from 'node:zlib'

const SIG_LOCAL = 0x04034b50
const SIG_CENTRAL = 0x02014b50
const SIG_EOCD = 0x06054b50

/** 通用标志位：bit 11 = 文件名为 UTF-8。 */
const FLAG_UTF8 = 0x0800
/** version needed to extract：2.0（支持 deflate）。 */
const VERSION = 20
/** 外部属性：普通文件 0644。 */
const EXTERNAL_ATTR = 0o100644 << 16

/**
 * JS `Date` → MS-DOS 日期/时间（ZIP 用的本地时间，1980 起算）。
 * @param {Date} d
 */
function dosDateTime(d) {
  const year = Math.max(d.getFullYear(), 1980)
  return {
    time: ((d.getHours() & 31) << 11) | ((d.getMinutes() & 63) << 5) | ((d.getSeconds() >> 1) & 31),
    date: (((year - 1980) & 127) << 9) | (((d.getMonth() + 1) & 15) << 5) | (d.getDate() & 31),
  }
}

/**
 * 打一个 ZIP 包。
 *
 * @param {Array<{ name: string, data: Buffer|string, method?: 0|8, mtime?: Date }>} entries
 *   顺序即包内顺序。`method` 缺省按「压得动就 deflate，压不动就 store」自动选。
 * @returns {Buffer}
 */
export function zipSync(entries) {
  if (!Array.isArray(entries) || entries.length === 0) throw new Error('zipSync: entries 不能为空')
  const now = new Date()
  const locals = []
  const centrals = []
  let offset = 0

  for (const entry of entries) {
    const name = String(entry?.name ?? '')
    if (name === '') throw new Error('zipSync: 条目缺少 name')
    const nameBuf = Buffer.from(name, 'utf8')
    const raw = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(String(entry.data ?? ''), 'utf8')
    const crc = crc32(raw) >>> 0

    let method = entry.method
    let payload = raw
    if (method === undefined) {
      // 小于 64 字节的条目压缩只会变大（deflate 头部就有 5 字节），直接存。
      if (raw.length >= 64) {
        const packed = deflateRawSync(raw, { level: 9 })
        if (packed.length < raw.length) {
          method = 8
          payload = packed
        } else {
          method = 0
        }
      } else {
        method = 0
      }
    } else if (method === 8) {
      payload = deflateRawSync(raw, { level: 9 })
    } else {
      method = 0
    }

    const stamp = dosDateTime(entry.mtime instanceof Date ? entry.mtime : now)

    const local = Buffer.alloc(30)
    local.writeUInt32LE(SIG_LOCAL, 0)
    local.writeUInt16LE(VERSION, 4)
    local.writeUInt16LE(FLAG_UTF8, 6)
    local.writeUInt16LE(method, 8)
    local.writeUInt16LE(stamp.time, 10)
    local.writeUInt16LE(stamp.date, 12)
    local.writeUInt32LE(crc, 14)
    local.writeUInt32LE(payload.length, 18)
    local.writeUInt32LE(raw.length, 22)
    local.writeUInt16LE(nameBuf.length, 26)
    local.writeUInt16LE(0, 28)

    locals.push(local, nameBuf, payload)

    const central = Buffer.alloc(46)
    central.writeUInt32LE(SIG_CENTRAL, 0)
    central.writeUInt16LE(VERSION, 4)
    central.writeUInt16LE(VERSION, 6)
    central.writeUInt16LE(FLAG_UTF8, 8)
    central.writeUInt16LE(method, 10)
    central.writeUInt16LE(stamp.time, 12)
    central.writeUInt16LE(stamp.date, 14)
    central.writeUInt32LE(crc, 16)
    central.writeUInt32LE(payload.length, 20)
    central.writeUInt32LE(raw.length, 24)
    central.writeUInt16LE(nameBuf.length, 28)
    central.writeUInt16LE(0, 30) // extra len
    central.writeUInt16LE(0, 32) // comment len
    central.writeUInt16LE(0, 34) // disk number start
    central.writeUInt16LE(0, 36) // internal attrs
    central.writeUInt32LE(EXTERNAL_ATTR >>> 0, 38)
    central.writeUInt32LE(offset, 42)

    centrals.push(central, nameBuf)
    offset += local.length + nameBuf.length + payload.length
  }

  const centralStart = offset
  const centralBuf = Buffer.concat(centrals)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(SIG_EOCD, 0)
  eocd.writeUInt16LE(0, 4)
  eocd.writeUInt16LE(0, 6)
  eocd.writeUInt16LE(entries.length, 8)
  eocd.writeUInt16LE(entries.length, 10)
  eocd.writeUInt32LE(centralBuf.length, 12)
  eocd.writeUInt32LE(centralStart, 16)
  eocd.writeUInt16LE(0, 20)

  return Buffer.concat([...locals, centralBuf, eocd])
}

/**
 * 解 ZIP（验收用）。
 *
 * 走中央目录而不是顺序扫 local header：中央目录才是权威索引，顺序扫描遇到
 * 数据描述符（flag bit 3）就会读错长度。
 *
 * @param {Buffer} buffer
 * @returns {Map<string, Buffer>} 条目名 → 原始（解压后）字节
 */
export function unzipSync(buffer) {
  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer)
  // EOCD 在文件尾部，最多带 64 KiB 注释，从后往前找签名。
  let eocdAt = -1
  const floor = Math.max(0, buf.length - 22 - 0xffff)
  for (let i = buf.length - 22; i >= floor; i -= 1) {
    if (buf.readUInt32LE(i) === SIG_EOCD) {
      eocdAt = i
      break
    }
  }
  if (eocdAt < 0) throw new Error('unzipSync: 找不到 EOCD（不是 ZIP）')

  const count = buf.readUInt16LE(eocdAt + 10)
  let cursor = buf.readUInt32LE(eocdAt + 16)
  const out = new Map()

  for (let i = 0; i < count; i += 1) {
    if (buf.readUInt32LE(cursor) !== SIG_CENTRAL) throw new Error(`unzipSync: 中央目录条目 ${i} 签名不符`)
    const method = buf.readUInt16LE(cursor + 10)
    const crcWant = buf.readUInt32LE(cursor + 16)
    const csize = buf.readUInt32LE(cursor + 20)
    const usize = buf.readUInt32LE(cursor + 24)
    const nameLen = buf.readUInt16LE(cursor + 28)
    const extraLen = buf.readUInt16LE(cursor + 30)
    const commentLen = buf.readUInt16LE(cursor + 32)
    const localAt = buf.readUInt32LE(cursor + 42)
    const name = buf.toString('utf8', cursor + 46, cursor + 46 + nameLen)

    const localNameLen = buf.readUInt16LE(localAt + 26)
    const localExtraLen = buf.readUInt16LE(localAt + 28)
    const dataAt = localAt + 30 + localNameLen + localExtraLen
    const payload = buf.subarray(dataAt, dataAt + csize)

    let data
    if (method === 0) data = Buffer.from(payload)
    else if (method === 8) data = inflateRawSync(payload)
    else throw new Error(`unzipSync: 不支持的压缩方法 ${method}`)

    if (data.length !== usize) throw new Error(`unzipSync: ${name} 长度不符（${data.length} ≠ ${usize}）`)
    if ((crc32(data) >>> 0) !== crcWant) throw new Error(`unzipSync: ${name} CRC 校验失败`)
    out.set(name, data)
    cursor += 46 + nameLen + extraLen + commentLen
  }

  return out
}
