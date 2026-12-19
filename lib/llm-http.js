/**
 * Lightweight OpenAI-compatible streaming adapter for the standalone server.
 *
 * It deliberately exposes only the small part of the DSH Cordis scope that
 * lib/ai.js reads: `agentDefaultModel.currentSelection()` and `llm.stream()`.
 * No DSH runtime or third-party package is required; Node 24's built-in fetch,
 * TextDecoder and Web Streams are enough.
 */

const DEFAULT_PROVIDER = 'openai-compat'
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1'])
const ERROR_BODY_LIMIT_BYTES = 4096
const ERROR_TEXT_LIMIT = 800

function nonEmptyString(value) {
  return typeof value === 'string' ? value.trim() : ''
}

/** Resolve the credential in the order confirmed by the migration document. */
function resolveApiKey(cfg) {
  const envName = nonEmptyString(cfg.apiKeyEnv)
  if (envName !== '') {
    const fromNamedEnv = nonEmptyString(process.env[envName])
    if (fromNamedEnv !== '') return fromNamedEnv
  }
  const sharedEnv = nonEmptyString(process.env.SELFSTUDY_LLM_API_KEY)
  if (sharedEnv !== '') return sharedEnv
  return nonEmptyString(cfg.apiKey)
}

function isLoopbackHost(hostname) {
  const normalized = String(hostname ?? '')
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
  return LOOPBACK_HOSTS.has(normalized)
}

function abortReason(signal) {
  if (signal.reason !== undefined) return signal.reason
  const error = new Error('This operation was aborted')
  error.name = 'AbortError'
  return error
}

function throwIfAborted(signal) {
  if (signal?.aborted) throw abortReason(signal)
}

function clip(text, maxLength) {
  return text.length > maxLength ? `${text.slice(0, maxLength)}…` : text
}

/** Remove the configured credential and common bearer-token forms from errors. */
function redactSecrets(value, apiKey) {
  let text = String(value ?? '')
  const secrets = []
  if (apiKey) {
    secrets.push(apiKey)
    const encoded = encodeURIComponent(apiKey)
    if (encoded !== apiKey) secrets.push(encoded)
  }
  for (const secret of secrets.sort((a, b) => b.length - a.length)) {
    text = text.split(secret).join('[REDACTED]')
  }
  return text
    .replace(/\bBearer\s+[^\s"',}]+/gi, 'Bearer [REDACTED]')
    .replace(/\bsk-[A-Za-z0-9._-]{6,}/g, '[REDACTED]')
}

function safeErrorDetail(error, apiKey) {
  const cause = error && typeof error === 'object' ? error.cause : undefined
  const detail =
    (cause && typeof cause === 'object' && (cause.code || cause.message)) ||
    error?.message ||
    String(error)
  return clip(
    redactSecrets(String(detail), apiKey).replace(/\s+/g, ' ').trim(),
    ERROR_TEXT_LIMIT,
  )
}

/** Flatten AI SDK-style content blocks into the plain text OpenAI expects. */
function flattenContent(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .map((part) => {
      if (typeof part === 'string') return part
      if (part && part.type === 'text' && typeof part.text === 'string') return part.text
      return ''
    })
    .join('')
}

function buildMessages(messages, system) {
  const normalized = []
  if (typeof system === 'string' && system.length > 0) {
    normalized.push({ role: 'system', content: system })
  }
  if (Array.isArray(messages)) {
    for (const message of messages) {
      if (!message || typeof message !== 'object') continue
      normalized.push({
        role: typeof message.role === 'string' ? message.role : 'user',
        content: flattenContent(message.content),
      })
    }
  }
  return normalized
}

/** Translate one `data:` payload into the upstream chunks consumed by ai.js. */
function eventsFromData(data) {
  const payload = data.trim()
  if (payload === '') return []
  if (payload === '[DONE]') return [{ type: 'finish', reason: 'stop' }]

  let packet
  try {
    packet = JSON.parse(payload)
  } catch {
    throw new Error('LLM 流式响应包含无法解析的 JSON 数据')
  }

  const events = []
  const choice = Array.isArray(packet?.choices) ? packet.choices[0] : undefined
  const delta = choice?.delta

  if (delta && typeof delta.reasoning_content === 'string' && delta.reasoning_content.length > 0) {
    events.push({ type: 'reasoning-delta', text: delta.reasoning_content })
  }
  if (delta && typeof delta.content === 'string' && delta.content.length > 0) {
    events.push({ type: 'text-delta', text: delta.content })
  }

  const rawFinish = choice?.finish_reason
  if (rawFinish !== undefined && rawFinish !== null && String(rawFinish).trim() !== '') {
    events.push({ type: 'finish', reason: String(rawFinish).trim() || 'stop' })
  }
  return events
}

function eventsFromLine(line) {
  if (line === '' || line.startsWith(':')) return []
  if (!line.startsWith('data:')) return []
  // SSE removes at most one optional space after the colon; JSON whitespace is
  // insignificant, so trimming the payload also tolerates extra spaces.
  return eventsFromData(line.slice(5))
}

/**
 * Incrementally decode UTF-8 and parse `data:` lines.
 *
 * The generator owns the reader and always cancels/releases it, including when
 * a consumer stops early or an AbortSignal cancels the network stream.
 */
async function* readSse(body, signal) {
  let finished = false

  if (!body) {
    finished = true
    yield { type: 'finish', reason: 'stop' }
    return
  }

  const reader = body.getReader()
  const decoder = new TextDecoder('utf-8')
  let buffer = ''

  try {
    while (true) {
      throwIfAborted(signal)
      const { done, value } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })

      let newline = buffer.indexOf('\n')
      while (newline !== -1) {
        let line = buffer.slice(0, newline)
        buffer = buffer.slice(newline + 1)
        if (line.endsWith('\r')) line = line.slice(0, -1)

        for (const event of eventsFromLine(line)) {
          if (event.type === 'finish') {
            finished = true
            yield event
            return
          }
          yield event
        }
        newline = buffer.indexOf('\n')
      }
    }

    buffer += decoder.decode()
    if (buffer.length > 0) {
      let lastLine = buffer
      if (lastLine.endsWith('\r')) lastLine = lastLine.slice(0, -1)
      for (const event of eventsFromLine(lastLine)) {
        if (event.type === 'finish') {
          finished = true
          yield event
          return
        }
        yield event
      }
    }

    // A compatible server may close the response without either a final
    // finish_reason or [DONE]. Confirm the completed stream with a fallback.
    if (!finished) {
      finished = true
      yield { type: 'finish', reason: 'stop' }
    }
  } finally {
    try {
      await reader.cancel()
    } catch {
      /* The stream may already be errored/aborted; nothing else to release. */
    }
    try {
      reader.releaseLock()
    } catch {
      /* Lock release is best-effort on cancellation. */
    }
  }
}

/** Read only a bounded prefix of an error response, never the whole upload. */
async function readErrorSnippet(response) {
  if (!response.body) return ''
  const reader = response.body.getReader()
  const decoder = new TextDecoder('utf-8')
  let text = ''
  let readBytes = 0

  try {
    while (readBytes < ERROR_BODY_LIMIT_BYTES) {
      const { done, value } = await reader.read()
      if (done) break
      const remaining = ERROR_BODY_LIMIT_BYTES - readBytes
      const slice = value.byteLength > remaining ? value.subarray(0, remaining) : value
      text += decoder.decode(slice, { stream: true })
      readBytes += slice.byteLength
      if (slice.byteLength < value.byteLength) break
    }
    return text + decoder.decode()
  } finally {
    try {
      await reader.cancel()
    } catch {
      /* Already closed or aborted. */
    }
    try {
      reader.releaseLock()
    } catch {
      /* Already unlocked. */
    }
  }
}

/**
 * Build a duck-typed DSH scope backed by an OpenAI-compatible endpoint.
 *
 * @param {{ baseUrl?: string, apiKey?: string, apiKeyEnv?: string, model?: string, provider?: string } | null | undefined} cfg
 * @returns {{ get(name: string): any } | null}
 */
export function createHttpAiScope(cfg) {
  const source = cfg && typeof cfg === 'object' ? cfg : {}
  const rawBaseUrl = nonEmptyString(source.baseUrl)
  const model = nonEmptyString(source.model)
  if (rawBaseUrl === '' || model === '') return null

  let parsedBaseUrl
  try {
    parsedBaseUrl = new URL(rawBaseUrl)
  } catch {
    return null
  }
  if (parsedBaseUrl.protocol !== 'http:' && parsedBaseUrl.protocol !== 'https:') return null

  const apiKey = resolveApiKey(source)
  if (!isLoopbackHost(parsedBaseUrl.hostname) && apiKey === '') return null

  const provider = nonEmptyString(source.provider) || DEFAULT_PROVIDER
  const endpoint = `${rawBaseUrl.replace(/\/+$/, '')}/chat/completions`
  const selection = Object.freeze({ provider, model })
  const agentDefaultModel = Object.freeze({ currentSelection: () => selection })

  /**
   * @param {{ provider?: string, model?: string, messages?: any[], system?: string,
   *   maxTokens?: number, signal?: AbortSignal, reasoningEffort?: string }} [options]
   */
  async function* stream(options = {}) {
    const opts = options && typeof options === 'object' ? options : {}
    const signal = opts.signal
    throwIfAborted(signal)

    const requestedModel = nonEmptyString(opts.model) || model
    const payload = {
      model: requestedModel,
      messages: buildMessages(opts.messages, opts.system),
      stream: true,
    }
    if (Number.isFinite(opts.maxTokens) && opts.maxTokens > 0) {
      payload.max_tokens = Math.floor(opts.maxTokens)
    }
    const reasoningEffort = nonEmptyString(opts.reasoningEffort)
    if (reasoningEffort !== '') payload.reasoning_effort = reasoningEffort

    const headers = {
      'Content-Type': 'application/json',
      Accept: 'text/event-stream',
    }
    if (apiKey !== '') headers.Authorization = `Bearer ${apiKey}`

    let response
    try {
      response = await fetch(endpoint, {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
        signal,
      })
    } catch (error) {
      if (signal?.aborted) throw abortReason(signal)
      if (error?.name === 'AbortError') throw error
      throw new Error(`LLM 请求失败：${safeErrorDetail(error, apiKey)}`)
    }

    if (!response.ok) {
      let rawSnippet = ''
      try {
        rawSnippet = await readErrorSnippet(response)
      } catch (error) {
        if (signal?.aborted) throw abortReason(signal)
        if (error?.name === 'AbortError') throw error
      }
      const statusText = redactSecrets(response.statusText || '', apiKey)
      const summary = clip(
        redactSecrets(rawSnippet, apiKey).replace(/\s+/g, ' ').trim() || statusText || '空响应',
        ERROR_TEXT_LIMIT,
      )
      const error = new Error(`LLM 请求失败（HTTP ${response.status}）：${summary}`)
      error.status = response.status
      throw error
    }

    try {
      yield* readSse(response.body, signal)
    } catch (error) {
      if (signal?.aborted) throw abortReason(signal)
      if (error?.name === 'AbortError') throw error
      // Parsing errors already use this module's readable, secret-free text.
      // Transport failures are sanitized here before reaching the caller.
      if (String(error?.message || '').includes('LLM 流式响应包含')) throw error
      throw new Error(`LLM 流式读取失败：${safeErrorDetail(error, apiKey)}`)
    }
  }

  const llm = Object.freeze({ stream })
  return {
    get(name) {
      if (name === 'agentDefaultModel') return agentDefaultModel
      if (name === 'llm') return llm
      return undefined
    },
  }
}
