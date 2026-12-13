export const API = './api'

/**
 * 一次 HTTP 调用的薄封装。
 *
 * 只有一处非显然的处理：`fetch` **本身**抛错时（DNS 没起来、服务被 Ctrl-C、
 * 连接被宿主掐断），浏览器给的是 `TypeError: Failed to fetch`。这句话对用户
 * 等于「坏掉了」，既没说是哪一层坏的，也没给出下一步。这里把它翻成可操作的
 * 提示，并保留原消息供排查。HTTP 层的错误（4xx/5xx）仍然透传后端 `error`。
 */
export async function api(path, options) {
  let res
  try {
    res = await fetch(`${API}/${path}`, {
      headers: { accept: 'application/json', ...(options?.body ? { 'content-type': 'application/json' } : {}) },
      ...options,
      body: options?.body ? JSON.stringify(options.body) : undefined,
    })
  } catch (err) {
    // AbortError 是调用方主动取消，不该被翻译成「后端挂了」。
    if (err?.name === 'AbortError') throw err
    if (err instanceof TypeError) {
      throw new Error(`后端连接中断（${err.message}），请确认服务正在运行或刷新重试`)
    }
    throw err
  }
  let data = null
  try { data = await res.json() } catch { /* non-JSON error page */ }
  if (!res.ok || data?.ok === false) {
    throw new Error(data?.error ?? data?.reason ?? `HTTP ${res.status}`)
  }
  return data
}
