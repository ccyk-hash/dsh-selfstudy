/**
 * Headless smoke test for the Host half and the Client half of dsh-selfstudy.
 *
 * It boots `lib/index.js` against a fake cordis context whose `webServer`
 * records the route, then drives the route handler with real
 * http.IncomingMessage-shaped requests so every branch (fence, 308, ping, asset,
 * traversal) is exercised without touching the running DSH process.
 *
 * Client half: the closure is evaluated against a stub `window` and a stub
 * `__ModuleLoader__`, then `apply` is run on a fake client ctx to prove the
 * registrations and the try/catch behave.
 *
 * Usage: node scripts/smoke.mjs
 * Exit code: 0 all pass / 1 any failure
 */

import { createServer } from 'node:http'
import { pathToFileURL } from 'node:url'
import { join, resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { readFileSync } from 'node:fs'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')

const results = []
const ok = (name, detail = '') => results.push({ pass: true, name, detail })
const bad = (name, detail = '') => results.push({ pass: false, name, detail })

/* ────────────────────────── Host half ────────────────────────── */

const { apply: hostApply } = await import(pathToFileURL(join(ROOT, 'lib/index.js')).href)

/** Fake scope that captures the single prefix route and the disposer. */
function makeHostContext() {
  const captured = { route: null, disposers: [], injected: [] }
  const scope = {
    effects: [],
    webServer: {
      register(route) {
        captured.route = route
        return () => {
          captured.registered = false
        }
      },
    },
    connection: {
      // Mirrors the real connection service: a cross-site request is rejected.
      requestRejection(req) {
        const site = req.headers['sec-fetch-site']
        if (req.headers.origin !== undefined && site === 'cross-site') return 403
        return undefined
      },
    },
    effect(fn, label) {
      captured.disposers.push({ label, fn })
      return () => {}
    },
    logger: { info: () => {}, warn: (...a) => console.log('  [host:warn]', ...a) },
    get(name) {
      return name === 'webServer' ? scope.webServer : undefined
    },
  }
  const ctx = {
    inject(deps, cb) {
      captured.injected.push(deps)
      if (typeof cb === 'function') cb(scope)
    },
    logger: scope.logger,
  }
  return { ctx, scope, captured }
}

/* ────────────────────────── Client half ────────────────────────── */

function makeClientContext() {
  const seen = []
  let effects = 0
  const registeredNamespaces = []
  const ctx = {
    // The label is resolved through the locale service, so the stub must answer
    // `bind(ns)(key)` the way the real service does.
    locale: {
      register(ns, dictionaries) {
        registeredNamespaces.push({ ns, languages: Object.keys(dictionaries ?? {}) })
        seen.push({ kind: 'locale-register', ns })
        return () => {}
      },
      bind(ns) {
        return (key) => (ns === 'dsh-selfstudy' && key === 'panel' ? '自学' : key)
      },
    },
    effect(fn, label) {
      effects += 1
      // Run the effect body: it returns the injected disposer.
      const dispose = fn()
      seen.push({ kind: 'effect', label, hasDispose: typeof dispose === 'function' })
      return () => {}
    },
    slots: {
      inject(slotName, cb) {
        seen.push({ kind: 'inject', slotName })
        return cb()
      },
      register(options, component) {
        seen.push({
          kind: 'register',
          slot: options.name,
          id: options.id,
          key: options.key,
          order: options.order,
          locale: options.locale,
          label: options.label,
          component,
        })
        return () => {}
      },
    },
  }
  return { ctx, seen, effectsRun: () => effects, registeredNamespaces }
}

/* ────────────────────────── HTTP driver ────────────────────────── */

/**
 * Serve one request through the registered prefix handler on a throwaway
 * server, so the route sees a genuine IncomingMessage/ServerResponse pair.
 */
function request(route, { method = 'GET', url = '/selfstudy/api/ping', headers = {} }) {
  return new Promise((resolvePromise, rejectPromise) => {
    const server = createServer((req, res) => {
      // The real webserver matches by prefix before dispatch; the route handler
      // re-parses the pathname itself, so handing it the raw request is faithful.
      Promise.resolve(route.handler(req, res)).catch((error) => {
        if (!res.headersSent) {
          res.statusCode = 500
          res.setHeader('content-type', 'text/plain; charset=utf-8')
        }
        res.end(`handler threw: ${error?.message ?? error}`)
      })
    })
    server.on('error', rejectPromise)
    server.listen(0, '127.0.0.1', async () => {
      const { port } = server.address()
      try {
        // redirect: 'manual' keeps the 308 observable instead of following it.
        const res = await fetch(`http://127.0.0.1:${port}${url}`, {
          method,
          headers,
          redirect: 'manual',
        })
        const text = await res.text()
        server.close()
        resolvePromise({ status: res.status, headers: Object.fromEntries(res.headers), body: text })
      } catch (err) {
        server.close()
        rejectPromise(err)
      }
    })
  })
}

/* ────────────────────────── run ────────────────────────── */

// 1. Host apply registers exactly one prefix route at /selfstudy.
const { ctx: hostCtx, captured } = makeHostContext()
try {
  hostApply(hostCtx)
  // llm is injected first and optionally (plan §1.2 第 5 条); webServer is the
  // one that must always be present. A host without llm must still boot.
  const deps = captured.injected.map((d) => d[0])
  if (deps[0] === 'llm' && deps.includes('webServer')) {
    ok('host apply 以 ctx.inject(["llm"]) + (["webServer"]) 注册', JSON.stringify(captured.injected))
  } else {
    bad('host apply 以 ctx.inject(["llm"]) + (["webServer"]) 注册', JSON.stringify(captured.injected))
  }
  if (captured.route?.kind === 'prefix' && captured.route?.path === '/selfstudy') {
    ok('路由为 prefix /selfstudy', `${captured.route.kind} ${captured.route.path}`)
  } else {
    bad('路由为 prefix /selfstudy', JSON.stringify({ kind: captured.route?.kind, path: captured.route?.path }))
  }
} catch (error) {
  bad('host apply 不抛异常', error.message)
}

const route = captured.route

// 2. Same-origin accepted, cross-site rejected with 403.
try {
  const same = await request(route, {
    headers: { origin: 'http://127.0.0.1:11331', 'sec-fetch-site': 'same-origin' },
  })
  const cross = await request(route, {
    headers: { origin: 'https://evil.example', 'sec-fetch-site': 'cross-site' },
  })
  if (same.status === 200) ok('同源 /selfstudy/api/ping → 200', same.status)
  else bad('同源 /selfstudy/api/ping → 200', `${same.status} ${same.body.slice(0, 120)}`)
  if (cross.status === 403) ok('跨站 /selfstudy/api/ping → 403', cross.status)
  else bad('跨站 /selfstudy/api/ping → 403', `${cross.status} ${cross.body.slice(0, 120)}`)

  const payload = JSON.parse(same.body)
  if (payload.greeting === 'hello selfstudy') ok('ping.greeting === "hello selfstudy"', '')
  else bad('ping.greeting === "hello selfstudy"', JSON.stringify(payload).slice(0, 200))
  const expectDataDir = process.env.DSH_STUDY_EXPECT_DATADIR
  const dirOk = expectDataDir
    ? payload.dataDir === expectDataDir
    : (payload.dataDir === 'D:/dsh/selfstudy/data' || payload.dataDir === 'D:\\dsh\\selfstudy\\data')
  if (dirOk) {
    ok('ping.dataDir 指向 D 盘', payload.dataDir)
  } else {
    bad('ping.dataDir 指向 D 盘', `${payload.dataDir} (err=${payload.dataDirError})`)
  }
  if (payload.dataDirError === null) ok('config.json 可解析', captured ? '' : '')
  else bad('config.json 可解析', payload.dataDirError)
  // T3: the field must always be a string, configured or not — a diagnostic
  // ping that sometimes omits it is worse than one that answers ''.
  if (typeof payload.mineruHome === 'string') {
    ok('ping.mineruHome 是字符串', payload.mineruHome === '' ? '(未配置)' : payload.mineruHome)
  } else {
    bad('ping.mineruHome 是字符串', JSON.stringify(payload.mineruHome))
  }
} catch (error) {
  bad('HTTP 冒烟', error.message)
}

// 3. /selfstudy → 308 to /selfstudy/.
try {
  const res = await request(route, { url: '/selfstudy' })
  if (res.status === 308 && res.headers.location === '/selfstudy/') {
    ok('/selfstudy → 308 /selfstudy/', res.status)
  } else {
    bad('/selfstudy → 308 /selfstudy/', `${res.status} ${res.headers.location ?? ''}`)
  }
} catch (error) {
  bad('/selfstudy → 308', error.message)
}

// 4. Index page is the desk, not the diagnostic page.
try {
  const res = await request(route, { url: '/selfstudy/' })
  // The desk marker has to be something only web/index.html carries: the
  // diagnostic fallback page has no subject switcher and no tab shell.
  const isDesk = res.body.includes('id="subjectSel"') && res.body.includes('data-tab="today"')
  if (res.status === 200 && isDesk) {
    ok('/selfstudy/ 返回 web/index.html', `${res.body.length} B`)
  } else {
    bad('/selfstudy/ 返回 web/index.html', `${res.status} ${res.body.slice(0, 100)}`)
  }
} catch (error) {
  bad('/selfstudy/ 返回 web/index.html', error.message)
}

// 5. Assets resolve: katex css, katex font, smiles drawer.
try {
  const css = await request(route, { url: '/selfstudy/assets/katex/katex.min.css' })
  const font = await request(route, { url: '/selfstudy/assets/katex/fonts/KaTeX_Main-Regular.woff2' })
  const chem = await request(route, { url: '/selfstudy/assets/chem/smiles-drawer.min.js' })
  const mhchem = await request(route, { url: '/selfstudy/assets/katex/mhchem.min.js' })
  const checks = [
    ['katex.min.css', css, 'text/css'],
    ['KaTeX_Main-Regular.woff2', font, 'font/woff2'],
    ['smiles-drawer.min.js', chem, 'text/javascript'],
    ['mhchem.min.js', mhchem, 'text/javascript'],
  ]
  for (const [label, res, mime] of checks) {
    if (res.status === 200 && String(res.headers['content-type'] ?? '').includes(mime)) {
      ok(`asset ${label} → 200 ${mime}`, res.body.length ? '' : 'HEAD/empty')
    } else {
      bad(`asset ${label} → 200 ${mime}`, `${res.status} ${res.headers['content-type'] ?? ''}`)
    }
  }
} catch (error) {
  bad('asset 冒烟', error.message)
}

// 6. Path traversal is refused.
try {
  const res = await request(route, { url: '/selfstudy/../lib/index.js' })
  const res2 = await request(route, { url: '/selfstudy/%2e%2e%2flib%2findex.js' })
  if (res.status === 403 || res.status === 404) ok('路径穿越被拒（明文）', res.status)
  else bad('路径穿越被拒（明文）', res.status)
  if (res2.status === 403 || res2.status === 404 || res2.status === 400) ok('路径穿越被拒（编码）', res2.status)
  else bad('路径穿越被拒（编码）', `${res2.status} ${res2.body.slice(0, 80)}`)
} catch (error) {
  bad('路径穿越', error.message)
}

// 7. Non-GET is 405.
try {
  const res = await request(route, { method: 'POST', url: '/selfstudy/api/ping' })
  if (res.status === 405 && res.headers.allow === 'GET, HEAD') ok('POST /selfstudy/api/ping → 405', res.status)
  else bad('POST /selfstudy/api/ping → 405', `${res.status} ${res.headers.allow ?? ''}`)
} catch (error) {
  bad('POST → 405', error.message)
}

/* ── Client half: evaluate the closure with a stub loader ── */

const clientSrc = readFileSync(join(ROOT, 'lib/client.js'), 'utf8')
const registered = []
const stubWindow = {
  __ModuleLoader__: {
    load({ id, factory }) {
      registered.push({ id, factory })
    },
  },
}
try {
  const fn = new Function('window', 'console', clientSrc)
  fn(stubWindow, console)
  if (registered.length === 1 && registered[0].id === 'dsh-selfstudy') {
    ok('client.js 向 __ModuleLoader__ 注册 id=dsh-selfstudy', registered[0].id)
  } else {
    bad('client.js 向 __ModuleLoader__ 注册 id=dsh-selfstudy', JSON.stringify(registered.map((r) => r.id)))
  }

  const fakeReact = { createElement: (type, props, ...kids) => ({ type, props, kids }) }
  const moduleExports = registered[0].factory((spec) => {
    if (spec === 'react') return fakeReact
    throw new Error(`unexpected require(${spec})`)
  })

  if (typeof moduleExports.apply === 'function') ok('client factory 导出 apply', 'function')
  else bad('client factory 导出 apply', typeof moduleExports.apply)

  const { ctx: clientCtx, seen } = makeClientContext()
  moduleExports.apply(clientCtx)

  const panelEntry = seen.find((s) => s.kind === 'register' && s.slot === 'sidebar.panellist')
  const mainEntry = seen.find((s) => s.kind === 'register' && s.slot === 'main')
  if (panelEntry?.id === 'dsh-selfstudy') ok('注册 sidebar.panellist id=dsh-selfstudy', `order=${panelEntry.order}`)
  else bad('注册 sidebar.panellist id=dsh-selfstudy', JSON.stringify(panelEntry ?? null))
  if (mainEntry?.key === 'dsh-selfstudy') ok('注册 main key=dsh-selfstudy', '')
  else bad('注册 main key=dsh-selfstudy', JSON.stringify(mainEntry ?? null))
  if (panelEntry?.order === 40) ok('侧栏行 order=40', String(panelEntry.order))
  else bad('侧栏行 order=40', String(panelEntry?.order))
  if (typeof panelEntry?.label === 'function' && panelEntry.label() === '自学') {
    ok('侧栏标签经 locale 解析为「自学」', panelEntry.label())
  } else {
    bad('侧栏标签经 locale 解析为「自学」', String(panelEntry?.label?.()))
  }
  if (seen.some((s) => s.kind === 'locale-register' && s.ns === 'dsh-selfstudy')) {
    ok('注册 locale 命名空间 dsh-selfstudy', 'zh, en')
  } else {
    bad('注册 locale 命名空间 dsh-selfstudy', 'missing')
  }
  if (panelEntry?.locale === 'dsh-selfstudy' && mainEntry?.locale === 'dsh-selfstudy') {
    ok('两处注册均绑定 locale 命名空间', '')
  } else {
    bad('两处注册均绑定 locale 命名空间', `${panelEntry?.locale} / ${mainEntry?.locale}`)
  }
  if (seen.filter((s) => s.kind === 'effect').length === 3) ok('字典与两处注册均包在 ctx.effect 内', '3')
  else bad('字典与两处注册均包在 ctx.effect 内', String(seen.filter((s) => s.kind === 'effect').length))

  // The icon must not smuggle its own click handler onto the sidebar row.
  const iconEl = panelEntry.component({ size: 16, active: false })
  const iconProps = iconEl.props ?? {}
  if (iconProps['data-dsh-panel-entry'] === 'dsh-selfstudy') ok('图标带 data-dsh-panel-entry', '')
  else bad('图标带 data-dsh-panel-entry', JSON.stringify(iconProps['data-dsh-panel-entry']))
  if (iconProps.onClick === undefined) ok('图标不自绑 onClick', '')
  else bad('图标不自绑 onClick', 'has handler')
  if (Number(iconProps.width) === 16 && Number(iconProps.height) === 16) ok('图标 16×16', '')
  else bad('图标 16×16', `${iconProps.width}×${iconProps.height}`)

  // The page wrapper must clear the window drag strip and must not be draggable.
  const pageEl = mainEntry.component({})
  const pageStyle = pageEl.props?.style ?? {}
  if (String(pageStyle.paddingTop ?? '').includes('--dsh-frame-top-clearance')) {
    ok('主面板 paddingTop 用 --dsh-frame-top-clearance', pageStyle.paddingTop)
  } else {
    bad('主面板 paddingTop 用 --dsh-frame-top-clearance', String(pageStyle.paddingTop))
  }
  if (pageEl.props?.['data-window-drag'] === undefined) ok('主面板未打 data-window-drag', '')
  else bad('主面板未打 data-window-drag', 'present')
  const iframe = (pageEl.kids ?? [])[0]
  if (iframe?.type === 'iframe' && iframe.props?.src === '/selfstudy/') {
    ok('主面板以 iframe 加载 /selfstudy/', iframe.props.src)
  } else {
    bad('主面板以 iframe 加载 /selfstudy/', JSON.stringify(iframe?.props?.src))
  }

  // A throwing slots service must not escape apply (the host would hang).
  const boomCtx = {
    effect() {
      throw new Error('boom')
    },
    slots: { inject() {}, register() {} },
  }
  let escaped = null
  try {
    moduleExports.apply(boomCtx)
  } catch (error) {
    escaped = error
  }
  if (escaped === null) ok('apply 内部异常不逃逸（try/catch 兜底）', '')
  else bad('apply 内部异常不逃逸（try/catch 兜底）', escaped.message)
} catch (error) {
  bad('client.js 求值', error.message)
}

/* ── report ── */
const failed = results.filter((r) => !r.pass)
console.log('\ndsh-selfstudy · smoke')
console.log('─'.repeat(60))
for (const r of results) console.log(`${r.pass ? '  ✔' : '  ✘'} ${r.name}${r.detail ? `  →  ${r.detail}` : ''}`)
console.log('─'.repeat(60))
console.log(failed.length === 0 ? `全绿：${results.length}/${results.length} 项通过\n` : `失败：${failed.length}/${results.length} 项\n`)
process.exit(failed.length === 0 ? 0 : 1)
