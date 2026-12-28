import { resolve } from 'node:path'

export type BlobUrlMode = 'relative' | 'absolute'
export type BlobAuthMode = 'signed' | 'bearer'

export type ServerConfig = {
  host: string
  port: number
  dataDir: string
  webDir: string
  browserDir: string
  username: string
  password: string
  jwtSecret: string
  tokenHours: number
  signedUrlTtlMinutes: number
  corsOrigins: string[]
  publicBaseUrl?: string
  publicBlobBaseUrl?: string
  blobUrlMode: BlobUrlMode
  blobAuthMode: BlobAuthMode
  trustProxy: boolean
  maxJsonBytes: number
  maxBlobBytes: number
  loginMaxAttempts: number
  loginBlockMinutes: number
}

function parseBool(raw: string | undefined, fallback: boolean) {
  if (!raw?.trim()) return fallback
  const normalized = raw.trim().toLowerCase()
  if (normalized === '1' || normalized === 'true' || normalized === 'yes') return true
  if (normalized === '0' || normalized === 'false' || normalized === 'no') return false
  return fallback
}

function parseIntClamped(raw: string | undefined, fallback: number, min: number, max: number) {
  if (!raw?.trim()) return fallback
  const parsed = Number(raw)
  if (!Number.isFinite(parsed)) return fallback
  return Math.max(min, Math.min(max, Math.floor(parsed)))
}

function cleanBaseUrl(raw: string | undefined): string | undefined {
  const value = raw?.trim()
  if (!value) return undefined
  const parsed = new URL(value)
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Invalid base URL protocol: ${value}`)
  }
  return value.replace(/\/+$/, '')
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env, rootDir = resolve(import.meta.dirname, '..')): ServerConfig {
  const username = env.SYNC_USERNAME?.trim() || ''
  const password = env.SYNC_PASSWORD?.trim() || ''
  const jwtSecret = env.SYNC_JWT_SECRET?.trim() || ''

  if (!username) throw new Error('Missing required env var: SYNC_USERNAME')
  if (password.length < 16) throw new Error('SYNC_PASSWORD must contain at least 16 characters')
  if (Buffer.byteLength(jwtSecret) < 32) throw new Error('SYNC_JWT_SECRET must contain at least 32 bytes')

  const publicBaseUrl = cleanBaseUrl(env.PUBLIC_BASE_URL)
  const publicBlobBaseUrl = cleanBaseUrl(env.PUBLIC_BLOB_BASE_URL)
  const rawUrlMode = env.BLOB_URL_MODE?.trim().toLowerCase()
  const blobUrlMode: BlobUrlMode = rawUrlMode === 'absolute'
    ? 'absolute'
    : rawUrlMode === 'relative'
      ? 'relative'
      : (publicBaseUrl || publicBlobBaseUrl ? 'absolute' : 'relative')

  const rawAuthMode = env.BLOB_AUTH_MODE?.trim().toLowerCase()
  const blobAuthMode: BlobAuthMode = rawAuthMode === 'bearer' ? 'bearer' : 'signed'

  const corsOrigins = (env.CORS_ORIGINS ?? '*')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean)

  return {
    host: env.HOST?.trim() || '0.0.0.0',
    port: parseIntClamped(env.PORT, 8787, 1, 65535),
    dataDir: resolve(env.DATA_DIR?.trim() || resolve(rootDir, 'data')),
    webDir: resolve(env.WEB_DIR?.trim() || resolve(rootDir, 'web')),
    browserDir: resolve(env.BROWSER_DIR?.trim() || resolve(rootDir, 'browser')),
    username,
    password,
    jwtSecret,
    tokenHours: parseIntClamped(env.SYNC_TOKEN_HOURS, 12, 1, 24 * 30),
    signedUrlTtlMinutes: parseIntClamped(env.SIGNED_URL_TTL_MINUTES, 60, 5, 24 * 60),
    corsOrigins: corsOrigins.length ? corsOrigins : ['*'],
    publicBaseUrl,
    publicBlobBaseUrl,
    blobUrlMode,
    blobAuthMode,
    trustProxy: parseBool(env.TRUST_PROXY, true),
    maxJsonBytes: parseIntClamped(env.MAX_JSON_BYTES, 2 * 1024 * 1024, 64 * 1024, 32 * 1024 * 1024),
    maxBlobBytes: parseIntClamped(env.MAX_BLOB_BYTES, 256 * 1024 * 1024, 1024 * 1024, 2 * 1024 * 1024 * 1024),
    loginMaxAttempts: parseIntClamped(env.LOGIN_MAX_ATTEMPTS, 8, 3, 100),
    loginBlockMinutes: parseIntClamped(env.LOGIN_BLOCK_MINUTES, 5, 1, 1440),
  }
}
