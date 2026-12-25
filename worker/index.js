import { clearPrivateRequests } from './privateRequests.mjs'

self.addEventListener('activate', (event) => {
  event.waitUntil(clearPrivateRequests(caches, process.env.NEXT_PUBLIC_API_ENDPOINT))
})
