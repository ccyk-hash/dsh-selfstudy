#!/usr/bin/env node
/**
 * 独立浏览器模式的生产启动入口。
 *
 * 直接读写 config.json 指向的真实 dataDir，不复制数据库，也不依赖 DSH 宿主。
 * 用法：node scripts/serve-standalone.mjs [--port 4180] [--host 127.0.0.1]
 *                                      [--config <config.json>] [--open]
 */
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { createServer } from 'node:http'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { aiStatus } from '../lib/ai.js'
import { createHttpAiScope } from '../lib/llm-http.js'
import { createStandaloneHandler, resolveStandaloneConfig } from '../lib/standalone-handler.js'

function exitWithError(message) {
  console.error(`[selfstudy] 错误：${message}`)
  process.exit(1)
}

function parseArgs(argv) {
  const cli = { open: false }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--open') {
      cli.open = true
      continue
    }
    if (arg === '--port' || arg === '--host' || arg === '--config') {
      const value = argv[i + 1]
      if (value === undefined || value.startsWith('--')) {
        exitWithError(`${arg} 缺少值，请提供 ${arg} <值>。`)
      }
      cli[arg.slice(2)] = value
      i += 1
      continue
    }
    exitWithError(`未知参数：${arg}。可用参数：--port <N>、--host <addr>、--config <path>、--open。`)
  }
  return cli
}

function nonEmpty(value) {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : ''
}

function resolvePort(cliPort) {
  let raw = '4180'
  let source = '默认值'
  if (cliPort !== undefined) {
    raw = cliPort
    source = '--port'
  } else {
    const fromEnv = nonEmpty(process.env.SELFSTUDY_PORT)
    if (fromEnv !== '') {
      raw = fromEnv
      source = 'SELFSTUDY_PORT'
    }
  }
  const text = String(raw).trim()
  if (!/^\d+$/.test(text)) {
    exitWithError(`端口无效（来源 ${source}）：${JSON.stringify(raw)}。端口必须是 1–65535 的整数。`)
  }
  const port = Number(text)
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535) {
    exitWithError(`端口越界（来源 ${source}）：${text}。端口必须是 1–65535 的整数。`)
  }
  return port
}

function resolveHost(cliHost) {
  let raw = '127.0.0.1'
  let source = '默认值'
  if (cliHost !== undefined) {
    raw = cliHost
    source = '--host'
  } else {
    const fromEnv = nonEmpty(process.env.SELFSTUDY_HOST)
    if (fromEnv !== '') {
      raw = fromEnv
      source = 'SELFSTUDY_HOST'
    }
  }
  const host = String(raw).trim()
  if (host === '') {
    exitWithError(`监听地址为空（来源 ${source}）。请提供有效的 --host <addr>。`)
  }
  // 监听地址还会拼入 --open 的 URL；仅接受常见主机名 / IPv4 / 未加方括号的 IPv6 字符。
  if (host.length > 253 || !/^[A-Za-z0-9._:-]+$/.test(host)) {
    exitWithError(`监听地址无效（来源 ${source}）：${JSON.stringify(host)}。`)
  }
  return host
}

function resolveConfigPath(cliConfig) {
  if (cliConfig !== undefined) {
    const value = cliConfig.trim()
    if (value === '') exitWithError('--config 缺少有效路径。')
    return resolve(value)
  }
  const fromEnv = nonEmpty(process.env.SELFSTUDY_CONFIG)
    || nonEmpty(process.env.DSH_STUDY_CONFIG)
  return fromEnv !== '' ? resolve(fromEnv) : join(homedir(), '.dsh', 'dsh-study', 'config.json')
}

function displayAddress(host, port) {
  const shownHost = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host
  return `http://${shownHost}:${port}/selfstudy/`
}

function openBrowser(url) {
  let command
  let args
  let windowsVerbatimArguments = false
  if (process.platform === 'win32') {
    command = process.env.ComSpec || 'cmd.exe'
    // 对应 cmd 的 `start "" <url>`；空标题占位不能省略，否则带引号的 URL 会被当成窗口标题。
    args = ['/d', '/c', 'start', '""', url]
    windowsVerbatimArguments = true
  } else if (process.platform === 'darwin') {
    command = 'open'
    args = [url]
  } else {
    command = 'xdg-open'
    args = [url]
  }
  try {
    const child = spawn(command, args, {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      windowsVerbatimArguments,
    })
    child.on('error', (error) => {
      console.warn(`[selfstudy] 警告：默认浏览器唤起失败：${error?.message ?? String(error)}`)
    })
    child.unref()
  } catch (error) {
    console.warn(`[selfstudy] 警告：默认浏览器唤起失败：${error?.message ?? String(error)}`)
  }
}

const cli = parseArgs(process.argv.slice(2))
const port = resolvePort(cli.port)
const host = resolveHost(cli.host)
const configPath = resolveConfigPath(cli.config)
const getAiScope = (config) => createHttpAiScope(config?.llm)

const handler = createStandaloneHandler({
  configPath,
  enforceLocalOrigin: true,
  injectPwa: true,
  getAiScope,
})
const server = createServer(handler)

let closing = false
function shutdown() {
  if (closing) return
  closing = true
  const forceExit = setTimeout(() => process.exit(0), 3000)
  forceExit.unref()
  server.close(() => process.exit(0))
  server.closeAllConnections?.()
}

process.on('SIGINT', shutdown)
process.on('SIGTERM', shutdown)

server.on('error', (error) => {
  if (error?.code === 'EADDRINUSE') {
    console.error(`[selfstudy] 端口 ${port} 已被占用（EADDRINUSE）：${displayAddress(host, port)}。请关闭占用进程，或通过 --port / SELFSTUDY_PORT 指定其他端口。`)
  } else if (error?.code === 'EACCES') {
    console.error(`[selfstudy] 没有权限监听 ${host}:${port}（EACCES）。请换一个端口或检查监听地址。`)
  } else {
    console.error(`[selfstudy] 监听 ${host}:${port} 失败：${error?.message ?? String(error)}`)
  }
  process.exit(1)
})

async function main() {
  const config = await resolveStandaloneConfig(configPath)
  const ai = aiStatus(getAiScope(config))
  const mineruAvailable = Boolean(config.mineruPath && existsSync(config.mineruPath))

  server.listen(port, host, () => {
    console.log(`[selfstudy] 独立服务已启动：${displayAddress(host, port)}`)
    console.log(`  配置文件：${config.configPath}`)
    console.log(`  数据目录：${config.dataDir || '（未配置）'}`)
    if (mineruAvailable) console.log(`  MinerU：可用（${config.mineruPath}）`)
    else console.log(`  MinerU：不可用（${config.mineruPath ? `路径不存在：${config.mineruPath}` : '未配置 mineruPath'}）`)
    console.log(`  AI：${ai.available ? `可用（${ai.provider} / ${ai.model}）` : `不可用（${ai.reason}）`}`)

    if (config.error) {
      console.warn(`[selfstudy] 警告：${config.error}。服务保持监听，配置修复后请求即可使用。`)
    } else if (!existsSync(config.dataDir)) {
      console.warn(`[selfstudy] 警告：数据目录不存在：${config.dataDir}。请检查 ${config.configPath}。`)
    }

    if (cli.open) openBrowser(displayAddress(host, port))
  })
}

main().catch((error) => {
  console.error(`[selfstudy] 启动失败：${error?.message ?? String(error)}`)
  process.exit(1)
})
