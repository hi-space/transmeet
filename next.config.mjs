import withPWAInit from '@ducanh2912/next-pwa'
import { cpSync, mkdirSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'

// Classic workers load the upstream JS and WASM by relative URL, including in the static export.
const require = createRequire(import.meta.url)
const mt = dirname(require.resolve('@browsermt/bergamot-translator'))
const workerDir = 'public/device-mt/0.4.9'
mkdirSync(workerDir, { recursive: true })
cpSync(join(mt, 'worker'), workerDir, { recursive: true })

const withPWA = withPWAInit({
  dest: 'public',
  publicExcludes: ['!noprecache/**/*', '!device-mt/**/*'],
  disable: process.env.NODE_ENV === 'development',
  cacheOnFrontEndNav: true,
  aggressiveFrontEndNavCaching: true,
  reloadOnOnline: true,
})

/** @type {import('next').NextConfig} */
const nextConfig = {
  reactStrictMode: true,
  output: 'export',
  trailingSlash: true,
  experimental: { esmExternals: 'loose' },
}

export default withPWA(nextConfig)
