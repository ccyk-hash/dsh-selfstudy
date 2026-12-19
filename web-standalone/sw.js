const CACHE_NAME = 'selfstudy-static-v1'
const CACHEABLE_EXTENSION = /\.(css|js|mjs|woff2?|ttf|otf|svg|png|jpg|jpeg|webp)$/i

function isCacheable(request, url) {
  if (request.method !== 'GET') return false
  if (url.origin !== self.location.origin) return false
  if (url.pathname !== '/selfstudy/icon.svg'
    && !url.pathname.startsWith('/selfstudy/assets/')) return false
  return CACHEABLE_EXTENSION.test(url.pathname)
}

self.addEventListener('install', () => {
  self.skipWaiting()
})

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const keys = await caches.keys()
    await Promise.all(keys
      .filter((key) => key !== CACHE_NAME)
      .map((key) => caches.delete(key)))
    await self.clients.claim()
  })())
})

self.addEventListener('fetch', (event) => {
  const request = event.request
  const url = new URL(request.url)
  if (!isCacheable(request, url)) return

  event.respondWith((async () => {
    const cache = await caches.open(CACHE_NAME)
    const cached = await cache.match(request)
    if (cached) return cached

    const response = await fetch(request)
    if (response.ok && response.type === 'basic') {
      try {
        await cache.put(request, response.clone())
      } catch {
        /* 缓存配额或存储错误时仍返回实时响应 */
      }
    }
    return response
  })())
})
