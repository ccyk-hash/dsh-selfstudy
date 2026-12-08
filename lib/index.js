/**
 * Host half of dsh-selfstudy.
 *
 * Responsibility split: this module owns the DATA_DIR pointer, the `/selfstudy`
 * HTTP surface and the same-origin fence; every pixel of the study desk lives in
 * `web/index.html` and is served to a same-origin iframe of the main panel.
 *
 * The plugin must not fail the host boot: nothing here throws out of `apply`,
 * and a missing config or an unreachable webServer degrades to "panel shows an
 * explanation page" instead of a stuck loading screen.
 */

import { readFile, stat, mkdir } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { createReadStream } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, extname, join, normalize, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const PKG_ROOT = resolve(HERE, '..')
const WEB_ROOT = join(PKG_ROOT, 'web')
const ASSETS_ROOT = join(PKG_ROOT, 'assets')

/** Mount point of the whole study surface. */
const MOUNT = '/selfstudy'

/** Pointer file the plan pins to the C: drive; it holds one small JSON object. */
const CONFIG_PATH =
  process.env.DSH_STUDY_CONFIG ?? join(homedir(), '.dsh', 'dsh-study', 'config.json')

/** Extension → content type for everything this route can serve. */
const MIME = new Map([
  ['.html', 'text/html; charset=utf-8'],
  ['.js', 'text/javascript; charset=utf-8'],
  ['.mjs', 'text/javascript; charset=utf-8'],
  ['.css', 'text/css; charset=utf-8'],
  ['.json', 'application/json; charset=utf-8'],
  ['.svg', 'image/svg+xml'],
  ['.png', 'image/png'],
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.webp', 'image/webp'],
  ['.gif', 'image/gif'],
  ['.woff', 'font/woff'],
  ['.woff2', 'font/woff2'],
  ['.ttf', 'font/ttf'],
  ['.otf', 'font/otf'],
  ['.map', 'application/json; charset=utf-8'],
])

/**
 * Resolve DATA_DIR from the C: pointer.
 *
 * `mineruPath` is optional: it names the venv entry point the importer shells
 * out to in M2. Absent means "no local MinerU", which stays a supported state
 * until the importer is asked for a parse.
 * @returns {Promise<{ dataDir: string, mineruPath: string, configPath: string, error?: string }>}
 */
export async function resolveDataDir() {
  try {
    const text = await readFile(CONFIG_PATH, 'utf8')
    const parsed = JSON.parse(text)
    const dataDir = typeof parsed?.dataDir === 'string' ? parsed.dataDir.trim() : ''
    const mineruPath = typeof parsed?.mineruPath === 'string' ? parsed.mineruPath.trim() : ''
    if (dataDir === '') {
      return { dataDir: '', mineruPath: '', configPath: CONFIG_PATH, error: 'config.json 缺少 dataDir 字段' }
    }
    return { dataDir: resolve(dataDir), mineruPath, configPath: CONFIG_PATH }
  } catch (error) {
    return {
      dataDir: '',
      mineruPath: '',
      configPath: CONFIG_PATH,
      error: `无法读取 ${CONFIG_PATH}：${error?.message ?? String(error)}`,
    }
  }
}

/** JSON response. Study state is live data, so nothing here is cacheable. */
function sendJson(res, status, payload) {
  const body = JSON.stringify(payload)
  res.statusCode = status
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.setHeader('cache-control', 'no-store')
  res.setHeader('content-length', Buffer.byteLength(body))
  res.end(body)
}

/** Plain-text response for the fence and for 404s. */
function sendText(res, status, text) {
  res.statusCode = status
  res.setHeader('content-type', 'text/plain; charset=utf-8')
  res.setHeader('cache-control', 'no-store')
  res.end(text)
}

/**
 * Send one file from beneath `root`, refusing any path that escapes it.
 * @param {import('node:http').ServerResponse} res
 * @param {string} root - directory the request may never leave.
 * @param {string} relPath - request path relative to `root`.
 */
async function sendFile(res, root, relPath) {
  const cleaned = normalize(decodeURIComponent(relPath)).replace(/^([/\\])+/, '')
  const target = resolve(root, cleaned)
  if (target !== resolve(root) && !target.startsWith(resolve(root) + sep)) {
    sendText(res, 403, 'forbidden')
    return
  }
  let info
  try {
    info = await stat(target)
  } catch {
    sendText(res, 404, 'not found')
    return
  }
  if (!info.isFile()) {
    sendText(res, 404, 'not found')
    return
  }
  res.statusCode = 200
  res.setHeader('content-type', MIME.get(extname(target).toLowerCase()) ?? 'application/octet-stream')
  // The desk is edited in place during development: revalidate every load.
  res.setHeader('cache-control', 'no-cache')
  res.setHeader('content-length', info.size)
  createReadStream(target).pipe(res)
}

/** Fallback page rendered when the desk cannot start; keeps the panel readable. */
function diagnosticHtml(message, configPath, dataDir) {
  const escape = (s) =>
    String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c])
  return `<!doctype html><html lang="zh"><head><meta charset="utf-8"><title>自学</title>
<style>body{margin:0;padding:32px;font:14px/1.7 system-ui,-apple-system,"Segoe UI",sans-serif;color:#e6e8eb;background:#16181d}
code{background:#22252c;padding:2px 6px;border-radius:4px}h1{font-size:18px;margin:0 0 16px}p{margin:0 0 8px}</style>
</head><body><h1>自学 · 未就绪</h1>
<p>${escape(message)}</p>
<p>指针文件：<code>${escape(configPath)}</code></p>
<p>数据目录：<code>${escape(dataDir || '(未解析)')}</code></p>
</body></html>`
}

/**
 * Read a service without letting cordis' property accessor throw.
 *
 * `ctx.inject([...])` only guarantees the listed services, and a plain property
 * read of anything else can raise instead of answering `undefined`. The trust
 * fence would then turn every request into a 400, so the lookup stays defensive.
 * @param {any} scope - the context the `webServer` was injected into.
 * @param {string} name - service name.
 */
function serviceOrUndefined(scope, name) {
  try {
    if (typeof scope?.get === 'function') {
      const viaGet = scope.get(name)
      if (viaGet !== undefined) return viaGet
    }
  } catch {
    /* fall through to the property read */
  }
  try {
    return Reflect.get(scope, name)
  } catch {
    return undefined
  }
}

/**
 * Register the `/selfstudy` surface behind the connection trust fence.
 * @param {any} ctx - the Host cordis context.
 */
export function apply(ctx) {
  ctx.inject(['webServer'], (scope) => {
    try {
      const dispose = scope.webServer.register({
        kind: 'prefix',
        path: MOUNT,
        handler: async (req, res) => {
          // A throw would become an opaque 400 from the web server, so every
          // failure is answered here where the reason is still readable.
          try {
            await serve(req, res, scope)
          } catch (error) {
            ctx.logger?.warn?.(
              '[dsh-selfstudy] request failed: %s',
              error?.stack ?? error?.message ?? error
            )
            if (!res.headersSent) {
              sendJson(res, 500, { ok: false, error: String(error?.message ?? error) })
            } else {
              res.destroy()
            }
          }
        },
      })

      scope.effect(() => dispose, 'dsh-selfstudy: web route')
    } catch (error) {
      ctx.logger?.warn?.('[dsh-selfstudy] web route registration failed: %s', error?.message ?? error)
    }
  })
}

/**
 * The request pipeline behind the fence.
 * @param {import('node:http').IncomingMessage} req
 * @param {import('node:http').ServerResponse} res
 * @param {any} scope
 */
async function serve(req, res, scope) {
  // Same-origin fence first: a cross-site request never reaches the desk, not
  // even the static bundle, so no read is a CSRF pivot.
  const connection = serviceOrUndefined(scope, 'connection')
  if (typeof connection?.requestRejection === 'function') {
    const rejection = connection.requestRejection(req)
    if (rejection !== undefined) {
      res.statusCode = rejection
      res.end()
      return
    }
  } else {
    // No connection service means we cannot tell one origin from another;
    // refusing is the only safe read of that state.
    sendText(res, 403, 'forbidden: no connection trust surface')
    return
  }

  const url = new URL(String(req.url), 'http://localhost')
  const pathname = url.pathname

  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.statusCode = 405
    res.setHeader('allow', 'GET, HEAD')
    res.end()
    return
  }

  // /selfstudy → /selfstudy/ so relative URLs inside the desk resolve.
  if (pathname === MOUNT) {
    res.statusCode = 308
    res.setHeader('location', MOUNT + '/')
    res.end()
    return
  }

  const rest = pathname.slice(MOUNT.length).replace(/^\/+/, '')


  if (rest === 'api/ping') {
    const data = await resolveDataDir()
    sendJson(res, 200, {
      ok: true,
      plugin: 'dsh-selfstudy',
      version: '0.1.0',
      greeting: 'hello selfstudy',
      dataDir: data.dataDir,
      mineruPath: data.mineruPath,
      configPath: data.configPath,
      dataDirError: data.error ?? null,
      node: process.version,
      now: Date.now(),
    })
    return
  }

  if (rest === 'api/status') {
    const data = await resolveDataDir()
    const ready = data.dataDir !== '' && existsSync(data.dataDir)
    sendJson(res, 200, { ok: ready, dataDir: data.dataDir, error: data.error ?? null })
    return
  }

  if (rest === '' || rest === 'index.html') {
    const data = await resolveDataDir()
    if (data.dataDir !== '') {
      // Best effort: the desk may be the first thing that ever touches it.
      await mkdir(data.dataDir, { recursive: true }).catch(() => {})
    }
    try {
      await stat(join(WEB_ROOT, 'index.html'))
      await sendFile(res, WEB_ROOT, 'index.html')
    } catch {
      const html = diagnosticHtml(
        data.error ?? 'web/index.html 缺失',
        data.configPath,
        data.dataDir
      )
      res.statusCode = 200
      res.setHeader('content-type', 'text/html; charset=utf-8')
      res.setHeader('cache-control', 'no-store')
      res.end(html)
    }
    return
  }

  if (rest === 'assets' || rest.startsWith('assets/')) {
    await sendFile(res, ASSETS_ROOT, rest.slice('assets'.length).replace(/^\/+/, ''))
    return
  }

  await sendFile(res, WEB_ROOT, rest)
}
