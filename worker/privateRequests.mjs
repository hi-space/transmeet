// Workbox serializes this function into sw.js. Keep it independent of module-level variables.
export function isPrivateRequest({ request, url }) {
  return (
    request.headers.has('Authorization') ||
    request.cache === 'no-store' ||
    url.pathname.startsWith('/p/') ||
    url.pathname.endsWith('/notion-callback.html') ||
    url.searchParams.has('X-Amz-Signature') ||
    url.searchParams.has('Signature')
  )
}

export async function clearPrivateRequests(storage, apiBase) {
  // Some browsers omit request headers when enumerating cache keys.
  const api = apiBase && new URL(apiBase, self.location.origin)
  const apiPath = api && api.pathname.replace(/\/?$/, '/')
  const runtimeCaches = new Set([
    'apis',
    'cross-origin',
    'pages',
    'pages-rsc',
    'pages-rsc-prefetch',
    'static-audio-assets',
    'static-data-assets',
  ])
  for (const name of await storage.keys()) {
    if (!runtimeCaches.has(name)) continue
    const cache = await storage.open(name)
    for (const request of await cache.keys()) {
      const url = new URL(request.url)
      const apiRequest =
        api &&
        url.origin === api.origin &&
        url.pathname.startsWith(apiPath) &&
        /^(?:meetings|me|archive|tts)(?:\/|$)/.test(url.pathname.slice(apiPath.length))
      if (apiRequest || isPrivateRequest({ request, url })) {
        await cache.delete(request, { ignoreVary: true })
      }
    }
  }
}
