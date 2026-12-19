#!/usr/bin/env node
/**
 * T2 acceptance: exercise lib/llm-http.js against a real local HTTP SSE mock.
 * No external network, API key or DSH runtime is needed.
 */
import assert from 'node:assert/strict'
import http from 'node:http'
import { createHttpAiScope } from '../lib/llm-http.js'
import { streamText } from '../lib/ai.js'

let passed = 0
let failed = 0

async function check(name, fn) {
  try {
    await fn()
    passed += 1
    console.log(`  ✔ ${name}`)
  } catch (error) {
    failed += 1
    console.error(`  ✘ ${name}`)
    const detail = String(error?.stack || error?.message || error).split('\n').slice(0, 5)
    for (const line of detail) console.error(`    ${line}`)
  }
}

function sseLine(packet) {
  return `data: ${JSON.stringify(packet)}\r\n\r\n`
}

function sseHeaders() {
  return {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
  }
}

function withTimeout(promise, ms, message) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), ms)
    Promise.resolve(promise).then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      (error) => {
        clearTimeout(timer)
        reject(error)
      },
    )
  })
}

const TEST_SECRET = 'sk-standalone-secret-987654321'
const ENV_KEYS = ['T2_LLM_KEY_TEST', 'SELFSTUDY_LLM_API_KEY']
const savedEnv = new Map(ENV_KEYS.map((key) => [key, process.env[key]]))

function clearTestEnv() {
  for (const key of ENV_KEYS) delete process.env[key]
}

function restoreEnv() {
  for (const key of ENV_KEYS) {
    const value = savedEnv.get(key)
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
}

const state = {
  requests: [],
  heldResponses: new Set(),
  abortClosed: null,
}

const server = http.createServer(async (req, res) => {
  try {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const raw = Buffer.concat(chunks).toString('utf8')
    let body
    try {
      body = JSON.parse(raw)
    } catch {
      body = undefined
    }
    const record = { method: req.method, url: req.url, headers: req.headers, body }
    state.requests.push(record)

    if (body?.model === 'unauthorized') {
      res.writeHead(401, { 'Content-Type': 'application/json; charset=utf-8' })
      res.end(
        JSON.stringify({
          error: {
            message: `Incorrect API key provided: ${TEST_SECRET}. Authorization: Bearer ${TEST_SECRET}`,
          },
        }),
      )
      return
    }

    if (body?.model === 'finish-length') {
      res.writeHead(200, sseHeaders())
      res.end(
        sseLine({ choices: [{ delta: { content: '截断' }, finish_reason: null }] }) +
          sseLine({ choices: [{ delta: {}, finish_reason: 'length' }] }) +
          sseLine({ choices: [{ delta: { content: '不应出现' }, finish_reason: null }] }) +
          'data: [DONE]\r\n\r\n',
      )
      return
    }

    if (body?.model === 'eof-no-sentinel') {
      res.writeHead(200, sseHeaders())
      res.end(sseLine({ choices: [{ delta: { content: '无终止标记' }, finish_reason: null }] }))
      return
    }

    if (body?.model === 'abort-stream') {
      res.socket?.setNoDelay?.(true)
      res.writeHead(200, sseHeaders())
      res.flushHeaders()
      state.heldResponses.add(res)
      state.abortClosed = new Promise((resolve) => res.once('close', resolve))
      res.once('close', () => state.heldResponses.delete(res))
      res.write(sseLine({ choices: [{ delta: { content: '先到' }, finish_reason: null }] }))
      // Intentionally keep the SSE response open until the client aborts.
      return
    }

    res.writeHead(200, sseHeaders())
    const stream =
      ': keep-alive\r\n\r\n' +
      'event: message\r\n' +
      sseLine({
        choices: [{ delta: { role: 'assistant', reasoning_content: '先分析' }, finish_reason: null }],
      }) +
      sseLine({ choices: [{ delta: { reasoning_content: '' }, finish_reason: null }] }) +
      sseLine({ choices: [{ delta: { content: '答案' }, finish_reason: null }] }) +
      sseLine({ choices: [{ delta: { content: '完成' }, finish_reason: null }] }) +
      sseLine({ choices: [{ delta: { content: null }, finish_reason: null }] }) +
      'data: [DONE]\r\n\r\n'

    // Deliberately split inside CRLF pairs and multibyte UTF-8 characters.
    const bytes = Buffer.from(stream, 'utf8')
    for (let offset = 0; offset < bytes.length; offset += 11) {
      res.write(bytes.subarray(offset, Math.min(offset + 11, bytes.length)))
      await new Promise((resolve) => setImmediate(resolve))
    }
    res.end()
  } catch (error) {
    try {
      if (!res.headersSent) res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' })
      res.end(String(error?.message || error))
    } catch {
      /* Client may already have aborted the connection. */
    }
  }
})

await new Promise((resolve, reject) => {
  server.once('error', reject)
  server.listen(0, '127.0.0.1', resolve)
})
const port = server.address().port
const baseUrl = `http://127.0.0.1:${port}/v1///`

async function collect(stream) {
  const chunks = []
  for await (const chunk of stream) chunks.push(chunk)
  return chunks
}

async function lastAuthFor(cfg) {
  const scope = createHttpAiScope({ baseUrl, model: 'mock-model', ...cfg })
  assert.ok(scope, '测试 scope 应可创建')
  for await (const chunk of scope.get('llm').stream({
    messages: [{ role: 'user', content: [{ type: 'text', text: '连通性检查' }] }],
    maxTokens: 16,
  })) {
    if (chunk.type === 'finish') break
  }
  return state.requests.at(-1)?.headers.authorization
}

try {
  clearTestEnv()
  console.log('T2 · OpenAI-Compatible 流式 LLM 适配器验收')

  await check('缺少配置、非本机无密钥或非法地址时优雅降级为 null', () => {
    assert.equal(createHttpAiScope(), null)
    assert.equal(createHttpAiScope(null), null)
    assert.equal(createHttpAiScope({ model: 'm' }), null)
    assert.equal(createHttpAiScope({ baseUrl: 'http://127.0.0.1:11434/v1' }), null)
    assert.equal(createHttpAiScope({ baseUrl: 'https://api.example.test/v1', model: 'm' }), null)
    assert.equal(createHttpAiScope({ baseUrl: 'https://api.example.test/v1', model: 'm', apiKey: '   ' }), null)
    assert.equal(createHttpAiScope({ baseUrl: 'ftp://127.0.0.1/v1', model: 'm', apiKey: 'k' }), null)
    assert.equal(createHttpAiScope({ baseUrl: 'not a url', model: 'm', apiKey: 'k' }), null)
  })

  await check('127.0.0.1 / localhost / ::1 无密钥可用，外部地址带密钥可用，provider 默认 openai-compat', () => {
    for (const host of ['127.0.0.1:11434', 'localhost:11434', '[::1]:11434']) {
      const local = createHttpAiScope({ baseUrl: `http://${host}/v1`, model: 'local-model' })
      assert.ok(local, `${host} 应允许空密钥`)
      assert.deepEqual(local.get('agentDefaultModel').currentSelection(), {
        provider: 'openai-compat',
        model: 'local-model',
      })
      assert.equal(typeof local.get('llm').stream, 'function')
    }
    const external = createHttpAiScope({
      baseUrl: 'https://api.example.test/v1',
      model: '  remote-model  ',
      provider: '  custom-provider  ',
      apiKey: 'test-key',
    })
    assert.ok(external)
    assert.deepEqual(external.get('agentDefaultModel').currentSelection(), {
      provider: 'custom-provider',
      model: 'remote-model',
    })
    assert.equal(external.get('unknown-service'), undefined)
  })

  await check('密钥优先级：指定 apiKeyEnv → SELFSTUDY_LLM_API_KEY → cfg.apiKey', async () => {
    process.env.T2_LLM_KEY_TEST = '  named-key-123  '
    process.env.SELFSTUDY_LLM_API_KEY = ' shared-key-456 '
    assert.equal(
      await lastAuthFor({ apiKeyEnv: 'T2_LLM_KEY_TEST', apiKey: 'direct-key-789' }),
      'Bearer named-key-123',
    )

    process.env.T2_LLM_KEY_TEST = '   '
    assert.equal(
      await lastAuthFor({ apiKeyEnv: 'T2_LLM_KEY_TEST', apiKey: 'direct-key-789' }),
      'Bearer shared-key-456',
    )

    delete process.env.SELFSTUDY_LLM_API_KEY
    assert.equal(
      await lastAuthFor({ apiKeyEnv: 'T2_LLM_KEY_TEST', apiKey: ' direct-key-789 ' }),
      'Bearer direct-key-789',
    )
  })

  process.env.T2_LLM_KEY_TEST = TEST_SECRET
  let scope
  let controller

  await check('llm.stream 发出正确的 POST 请求并产出一致的事件形状', async () => {
    scope = createHttpAiScope({
      baseUrl,
      model: 'mock-model',
      provider: 'mock-provider',
      apiKeyEnv: 'T2_LLM_KEY_TEST',
    })
    assert.ok(scope)
    controller = new AbortController()
    const messages = [
      { role: 'user', content: [{ type: 'text', text: '第一段' }, { type: 'text', text: '第二段' }] },
      { role: 'assistant', content: [{ type: 'text', text: '历史' }] },
      { role: 'user', content: [{ type: 'text', text: '当前' }] },
    ]
    const snapshot = JSON.stringify(messages)
    const stream = scope.get('llm').stream({
      provider: 'mock-provider',
      model: 'mock-model',
      messages,
      system: '系统规则',
      maxTokens: 321.9,
      signal: controller.signal,
      reasoningEffort: ' low ',
    })
    assert.equal(typeof stream[Symbol.asyncIterator], 'function')
    assert.deepEqual(await collect(stream), [
      { type: 'reasoning-delta', text: '先分析' },
      { type: 'text-delta', text: '答案' },
      { type: 'text-delta', text: '完成' },
      { type: 'finish', reason: 'stop' },
    ])
    assert.equal(JSON.stringify(messages), snapshot, '输入消息不应被原地修改')

    const request = state.requests.at(-1)
    assert.equal(request.method, 'POST')
    assert.equal(request.url, '/v1/chat/completions')
    assert.equal(request.headers['content-type'], 'application/json')
    assert.equal(request.headers.accept, 'text/event-stream')
    assert.equal(request.headers.authorization, `Bearer ${TEST_SECRET}`)
    assert.deepEqual(request.body, {
      model: 'mock-model',
      messages: [
        { role: 'system', content: '系统规则' },
        { role: 'user', content: '第一段第二段' },
        { role: 'assistant', content: '历史' },
        { role: 'user', content: '当前' },
      ],
      stream: true,
      max_tokens: 321,
      reasoning_effort: 'low',
    })
  })

  await check('经现有 lib/ai.js streamText 二次转换后得到 reasoning / text / done', async () => {
    const chunks = []
    for await (const chunk of streamText(scope, {
      prompt: '下游直接问题',
      system: '下游系统提示',
      maxTokens: 777,
    })) {
      chunks.push(chunk)
    }
    assert.deepEqual(chunks, [
      { type: 'reasoning', text: '先分析' },
      { type: 'text', text: '答案' },
      { type: 'text', text: '完成' },
      { type: 'done', finish: 'stop' },
    ])
    const request = state.requests.at(-1)
    assert.deepEqual(request.headers.authorization, `Bearer ${TEST_SECRET}`)
    assert.deepEqual(request.body.messages, [
      { role: 'system', content: '下游系统提示' },
      { role: 'user', content: '下游直接问题' },
    ])
    assert.equal(request.body.max_tokens, 777)
    assert.equal(request.body.reasoning_effort, undefined)
  })

  await check('先收到 finish_reason 时保留原因、只发一次并停止读取后续事件', async () => {
    const lengthScope = createHttpAiScope({ baseUrl, model: 'finish-length', apiKeyEnv: 'T2_LLM_KEY_TEST' })
    assert.ok(lengthScope)
    const chunks = await collect(
      lengthScope.get('llm').stream({
        messages: [{ role: 'user', content: [{ type: 'text', text: '测试截断' }] }],
      }),
    )
    assert.deepEqual(chunks, [
      { type: 'text-delta', text: '截断' },
      { type: 'finish', reason: 'length' },
    ])
  })

  await check('自然 EOF 未收到终止标记时兜底补发一次 finish: stop', async () => {
    const eofScope = createHttpAiScope({ baseUrl, model: 'eof-no-sentinel', apiKeyEnv: 'T2_LLM_KEY_TEST' })
    assert.ok(eofScope)
    const chunks = await collect(
      eofScope.get('llm').stream({
        messages: [{ role: 'user', content: [{ type: 'text', text: '自然结束' }] }],
      }),
    )
    assert.deepEqual(chunks, [
      { type: 'text-delta', text: '无终止标记' },
      { type: 'finish', reason: 'stop' },
    ])
  })

  await check('HTTP 401 抛出可读状态与响应摘要，且不泄露 apiKey', async () => {
    const deniedScope = createHttpAiScope({
      baseUrl,
      model: 'unauthorized',
      apiKeyEnv: 'T2_LLM_KEY_TEST',
    })
    assert.ok(deniedScope)
    let caught
    try {
      await collect(
        deniedScope.get('llm').stream({
          messages: [{ role: 'user', content: [{ type: 'text', text: '应被拒绝' }] }],
        }),
      )
    } catch (error) {
      caught = error
    }
    assert.ok(caught instanceof Error, '应抛出 Error')
    assert.equal(caught.status, 401)
    assert.match(caught.message, /HTTP 401/)
    assert.match(caught.message, /Incorrect API key provided/)
    assert.match(caught.message, /\[REDACTED\]/)
    assert.ok(!caught.message.includes(TEST_SECRET), '错误信息不得包含 apiKey')
    assert.ok(!String(caught.stack).includes(TEST_SECRET), '错误堆栈不得包含 apiKey')
  })

  await check('AbortSignal 取消后迭代以 AbortError 结束，mock 服务观察到连接关闭', async () => {
    const abortScope = createHttpAiScope({ baseUrl, model: 'abort-stream', apiKeyEnv: 'T2_LLM_KEY_TEST' })
    assert.ok(abortScope)
    const abortController = new AbortController()
    let gotFirst = false
    let caught
    try {
      for await (const chunk of abortScope.get('llm').stream({
        messages: [{ role: 'user', content: [{ type: 'text', text: '取消测试' }] }],
        signal: abortController.signal,
      })) {
        if (chunk.type === 'text-delta' && chunk.text === '先到') {
          gotFirst = true
          abortController.abort()
        }
      }
    } catch (error) {
      caught = error
    }
    assert.equal(gotFirst, true, '取消前应收到首段文本')
    assert.ok(caught, '取消后应抛出错误')
    assert.equal(caught.name, 'AbortError')
    assert.ok(state.abortClosed, 'mock 应已建立挂起响应')
    await withTimeout(state.abortClosed, 3000, '取消后连接未及时关闭')
  })

  await check('预取消的 AbortSignal 在发请求前即被尊重', async () => {
    const before = state.requests.length
    const beforeScope = createHttpAiScope({ baseUrl, model: 'mock-model', apiKeyEnv: 'T2_LLM_KEY_TEST' })
    const abortController = new AbortController()
    abortController.abort()
    let caught
    try {
      await collect(
        beforeScope.get('llm').stream({
          messages: [{ role: 'user', content: [{ type: 'text', text: '不应发出' }] }],
          signal: abortController.signal,
        }),
      )
    } catch (error) {
      caught = error
    }
    assert.ok(caught)
    assert.equal(caught.name, 'AbortError')
    assert.equal(state.requests.length, before)
  })
} finally {
  for (const held of state.heldResponses) {
    try {
      held.destroy()
    } catch {
      /* Already closed. */
    }
  }
  await new Promise((resolve) => {
    server.close(() => resolve())
    server.closeAllConnections?.()
  })
  restoreEnv()
}

console.log(`\nverify-llm-http：${passed} 项通过，${failed} 项失败`)
if (failed > 0) process.exitCode = 1
