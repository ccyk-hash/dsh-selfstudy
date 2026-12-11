export const API = './api'

export async function api(path, options) {
  const res = await fetch(`${API}/${path}`, {
    headers: { accept: 'application/json', ...(options?.body ? { 'content-type': 'application/json' } : {}) },
    ...options,
    body: options?.body ? JSON.stringify(options.body) : undefined,
  })
  let data = null
  try { data = await res.json() } catch { /* non-JSON error page */ }
  if (!res.ok || data?.ok === false) {
    throw new Error(data?.error ?? data?.reason ?? `HTTP ${res.status}`)
  }
  return data
}
