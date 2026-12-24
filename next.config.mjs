import withPWAInit, { runtimeCaching } from '@ducanh2912/next-pwa'
import { cpSync, mkdirSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'

// Classic workers load the upstream JS and WASM by relative URL, including in the static export.
const require = createRequire(import.meta.url)
const mt = dirname(require.resolve('@browsermt/bergamot-translator'))
const workerDir = 'public/device-mt/0.4.9'
mkdirSync(workerDir, { recursive: true })
cpSync(join(mt, 'worker'), workerDir, { recursive: true })

// Keep the optional local generative preview out of the meeting PWA's precache.
const localRuntime = dirname(require.resolve('@wllama/wllama'))
const compatRuntime = dirname(require.resolve('@wllama/wllama-compat/package.json'))
const runtimeDir = 'public/noprecache/local-runtime/4.1.0'
mkdirSync(runtimeDir, { recursive: true })
cpSync(join(localRuntime, 'index.min.js'), join(runtimeDir, 'index.min.js'))
cpSync(join(localRuntime, 'wasm/wllama.wasm'), join(runtimeDir, 'wllama.wasm'))
cpSync(join(compatRuntime, 'wasm/wllama.wasm'), join(runtimeDir, 'compat.wasm'))
cpSync(join(localRuntime, '../LICENCE'), join(runtimeDir, 'LICENSE.txt'))

const withPWA = withPWAInit({
  dest: 'public',
  publicExcludes: ['!noprecache/**/*', '!guide/local-translation/**/*', '!device-mt/**/*'],
  disable: process.env.NODE_ENV === 'development',
  // GGUF files already live in the model cache. Avoid a second multi-GB copy in Workbox.
  workboxOptions: {
    runtimeCaching: [
      {
        urlPattern: ({ url }) => url.pathname.endsWith('/archive'),
        handler: 'NetworkOnly',
      },
      {
        urlPattern: ({ url }) =>
          url.hostname === 'huggingface.co' && url.pathname.endsWith('.gguf'),
        handler: 'NetworkOnly',
      },
      {
        // 주소에 일회용 인증 코드가 붙어 오므로 캐시에 남기지 않는다
        urlPattern: ({ url }) => url.pathname.endsWith('/notion-callback.html'),
        handler: 'NetworkOnly',
      },
      ...runtimeCaching,
    ],
  },
  cacheOnFrontEndNav: true,
  aggressiveFrontEndNavCaching: true,
  // 온라인으로 돌아올 때 새로고침하면 진행 중인 녹음과 보관해 둔 오디오가 사라진다
  reloadOnOnline: false,
})

/** @type {import('next').NextConfig} */
const nextConfig = {
  reactStrictMode: true,
  output: 'export',
  trailingSlash: true,
  experimental: { esmExternals: 'loose' },
}

export default withPWA(nextConfig)
