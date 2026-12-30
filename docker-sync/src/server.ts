import { createHmac, scryptSync, timingSafeEqual } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { readFile, stat } from 'node:fs/promises'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { join } from 'node:path'
import type { ServerConfig } from './config.js'
import { parseRecordQuery } from './recordQuery.js'
import {
  ASSET_ID_PATTERN,
  DataStore,
  DigestMismatchError,
  ENTITY_BLOB_PATTERN,
  isValidChange,
  KEY_PATTERN,
  MAX_BATCH_DOWNLOAD_ASSETS,
  MAX_BATCH_UPLOAD_ASSETS,
  MAX_PUSH_BATCH,
  MAX_SHARE_DAYS,
  MAX_SHARE_LABEL_LENGTH,
  MIME_TYPE_PATTERN,
  MIN_SHARE_DAYS,
  SERVER_CAPABILITIES,
  SHA256_PATTERN,
  SHARE_ID_PATTERN,
  SNAPSHOT_CURSOR_PATTERN,
  SYNC_KINDS,
  type EntityReadDescriptor,
} from './store.js'

const webAssets = new Map([
  ['records', ['records.html', 'text/html; charset=utf-8']],
  ['records.css', ['records.css', 'text/css; charset=utf-8']],
  ['records.js', ['records.js', 'text/javascript; charset=utf-8']],
  ['openapi.yaml', ['openapi.yaml', 'application/yaml; charset=utf-8']],
  ['docs', ['docs.html', 'text/html; charset=utf-8']],
])

const browserMimeTypes = new Map([
  ['html', 'text/html; charset=utf-8'],
  ['css', 'text/css; charset=utf-8'],
  ['js', 'text/javascript; charset=utf-8'],
  ['mjs', 'text/javascript; charset=utf-8'],
  ['json', 'application/json'],
  ['wasm', 'application/wasm'],
  ['svg', 'image/svg+xml'],
  ['png', 'image/png'],
  ['jpg', 'image/jpeg'],
  ['webp', 'image/webp'],
  ['ico', 'image/x-icon'],
  ['woff', 'font/woff'],
  ['woff2', 'font/woff2'],
  ['ttf', 'font/ttf'],
])

type TransferUrlOptions = {
  method: 'GET' | 'PUT'
  path: string
  request: IncomingMessage
}

export function createSyncServer(config: ServerConfig, store: DataStore): Server {
  const expectedPasswordHash = scryptSync(config.password, config.username, 32)
  const failedLogins = new Map<string, { count: number; blockedUntil: number }>()

  function corsHeaders(request: IncomingMessage): Record<string, string> {
    const origin = typeof request.headers.origin === 'string' ? request.headers.origin : ''
    const headers: Record<string, string> = {
      'access-control-allow-methods': 'GET,POST,PUT,OPTIONS',
      'access-control-allow-headers': 'authorization,content-type,range',
      'access-control-expose-headers': 'content-length,content-range,etag,content-type',
      'access-control-max-age': '600',
      vary: 'Origin',
    }
    if (config.corsOrigins.includes('*')) {
      headers['access-control-allow-origin'] = origin || '*'
    } else if (origin && config.corsOrigins.includes(origin)) {
      headers['access-control-allow-origin'] = origin
    }
    return headers
  }

  function sendJson(request: IncomingMessage, response: ServerResponse, status: number, payload: unknown) {
    const body = Buffer.from(JSON.stringify(payload), 'utf8')
    response.writeHead(status, {
      ...corsHeaders(request),
      'content-type': 'application/json; charset=utf-8',
      'content-length': String(body.byteLength),
      'cache-control': 'no-store',
    })
    response.end(body)
  }

  function clientIp(request: IncomingMessage): string {
    if (config.trustProxy) {
      const forwarded = request.headers['x-forwarded-for']
      const first = (Array.isArray(forwarded) ? forwarded[0] : forwarded)?.split(',')[0]?.trim()
      if (first) return first
    }
    return request.socket.remoteAddress || 'unknown'
  }

  function requestOrigin(request: IncomingMessage): string {
    if (config.publicBaseUrl) return config.publicBaseUrl
    const rawHost = (config.trustProxy ? request.headers['x-forwarded-host'] : undefined) ?? request.headers.host
    const host = (Array.isArray(rawHost) ? rawHost[0] : rawHost)?.split(',')[0]?.trim() || `127.0.0.1:${config.port}`
    const rawProto = config.trustProxy ? request.headers['x-forwarded-proto'] : undefined
    const proto = (Array.isArray(rawProto) ? rawProto[0] : rawProto)?.split(',')[0]?.trim() || 'http'
    return `${proto}://${host}`
  }

  function passwordMatches(password: string): boolean {
    const actualHash = scryptSync(password, config.username, 32)
    return timingSafeEqual(actualHash, expectedPasswordHash)
  }

  function signToken(payload: { sub: string; exp: number; role?: 'owner' | 'share'; sid?: string }): string {
    const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')
    const signature = createHmac('sha256', config.jwtSecret).update(encoded).digest('base64url')
    return `${encoded}.${signature}`
  }

  function authenticateBearer(request: IncomingMessage): { role: 'owner' } | { role: 'share'; shareId: string } | null {
    const authorization = request.headers.authorization ?? ''
    if (!authorization.startsWith('Bearer ')) return null
    const [encoded, suppliedSignature] = authorization.slice(7).split('.')
    if (!encoded || !suppliedSignature) return null
    const expected = createHmac('sha256', config.jwtSecret).update(encoded).digest()
    let actual: Buffer
    try {
      actual = Buffer.from(suppliedSignature, 'base64url')
    } catch {
      return null
    }
    if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) return null
    try {
      const payload = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as {
        sub?: string
        exp?: number
        role?: string
        sid?: string
      }
      if (payload.sub !== config.username || Number(payload.exp) <= Date.now() / 1000) return null
      if (payload.role === 'share') {
        if (typeof payload.sid !== 'string' || !SHARE_ID_PATTERN.test(payload.sid)) return null
        if (!store.isShareActive(payload.sid)) return null
        return { role: 'share', shareId: payload.sid }
      }
      if (payload.role === undefined || payload.role === 'owner') {
        return { role: 'owner' }
      }
      return null
    } catch {
      return null
    }
  }

  function signPathQuery(method: 'GET' | 'PUT', path: string, expUnixSec: number): string {
    return createHmac('sha256', config.jwtSecret)
      .update(`blob-url:v1:${method}:${path}:${expUnixSec}`)
      .digest('base64url')
  }

  function verifySignedPath(method: 'GET' | 'PUT', path: string, searchParams: URLSearchParams): boolean {
    const expRaw = searchParams.get('exp')
    const sig = searchParams.get('sig')
    if (!expRaw || !sig) return false
    const exp = Number(expRaw)
    if (!Number.isSafeInteger(exp) || exp <= Math.floor(Date.now() / 1000)) return false
    const expected = createHmac('sha256', config.jwtSecret)
      .update(`blob-url:v1:${method}:${path}:${exp}`)
      .digest()
    let actual: Buffer
    try {
      actual = Buffer.from(sig, 'base64url')
    } catch {
      return false
    }
    return actual.length === expected.length && timingSafeEqual(actual, expected)
  }

  function isAuthorizedForRawTransfer(request: IncomingMessage, method: 'GET' | 'PUT', pathname: string, searchParams: URLSearchParams) {
    const auth = authenticateBearer(request)
    if (method === 'PUT') {
      return auth?.role === 'owner' || verifySignedPath(method, pathname, searchParams)
    }
    return auth !== null || verifySignedPath(method, pathname, searchParams)
  }

  function buildTransferUrl({ method, path, request }: TransferUrlOptions): {
    url: string
    auth: 'none' | 'bearer'
    expiresAt?: string
  } {
    const basePrefix = config.publicBlobBaseUrl
      ? config.publicBlobBaseUrl
      : config.blobUrlMode === 'absolute'
        ? requestOrigin(request)
        : ''

    // Cross-origin publicBlobBaseUrl must use signed query URLs because the client never sends Bearer tokens cross-origin.
    const useBearer = config.blobAuthMode === 'bearer' && !config.publicBlobBaseUrl
    if (useBearer) {
      return {
        url: `${basePrefix}${path}`,
        auth: 'bearer',
      }
    }

    const expUnixSec = Math.floor(Date.now() / 1000) + config.signedUrlTtlMinutes * 60
    const sig = signPathQuery(method, path, expUnixSec)
    const separator = path.includes('?') ? '&' : '?'
    return {
      url: `${basePrefix}${path}${separator}exp=${expUnixSec}&sig=${encodeURIComponent(sig)}`,
      auth: 'none',
      expiresAt: new Date(expUnixSec * 1000).toISOString(),
    }
  }

  function buildEntityReadTarget(request: IncomingMessage, blobName: string): EntityReadDescriptor {
    const target = buildTransferUrl({
      method: 'GET',
      path: `/api/v1/entities/raw/${blobName}`,
      request,
    })
    return { url: target.url, auth: target.auth }
  }

  async function readJsonBody<T>(request: IncomingMessage): Promise<T> {
    const headerLength = Number(request.headers['content-length'] ?? 0)
    if (headerLength > config.maxJsonBytes) throw new RangeError('Request body is too large')
    const chunks: Buffer[] = []
    let total = 0
    for await (const chunk of request) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      total += buf.byteLength
      if (total > config.maxJsonBytes) throw new RangeError('Request body is too large')
      chunks.push(buf)
    }
    const text = Buffer.concat(chunks).toString('utf8')
    return JSON.parse(text) as T
  }

  function queryBool(searchParams: URLSearchParams, name: string, fallback: boolean): boolean {
    const raw = searchParams.get(name)
    if (raw === null || raw === '') return fallback
    return raw === '1' || raw.toLowerCase() === 'true'
  }

  async function handleWebAsset(request: IncomingMessage, response: ServerResponse, routePath: string): Promise<boolean> {
    const entry = webAssets.get(routePath)
    if (!entry) return false
    const [fileName, contentType] = entry
    let body: string
    try {
      body = await readFile(join(config.webDir, fileName), 'utf8')
    } catch (error) {
      if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') {
        sendJson(request, response, 404, { error: '未找到网页资源' })
        return true
      }
      throw error
    }
    const isDocs = fileName === 'docs.html'
    const isSpec = fileName === 'openapi.yaml'
    const payload = Buffer.from(body, 'utf8')
    response.writeHead(200, {
      ...(isSpec ? { 'access-control-allow-origin': '*' } : {}),
      'content-type': contentType,
      'content-length': String(payload.byteLength),
      'cache-control': 'no-store',
      'content-security-policy': isDocs
        ? "default-src 'self'; script-src 'self' 'unsafe-inline' https://unpkg.com https://cdn.jsdelivr.net; style-src 'self' 'unsafe-inline' https://unpkg.com https://cdn.jsdelivr.net; img-src 'self' data: https://unpkg.com https://cdn.jsdelivr.net; connect-src 'self' https: http:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"
        : "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
      'referrer-policy': 'no-referrer',
      'x-content-type-options': 'nosniff',
      'x-robots-tag': 'noindex, nofollow',
    })
    response.end(payload)
    return true
  }

  async function handleBrowserAsset(request: IncomingMessage, response: ServerResponse, url: URL, routePath: string) {
    if (routePath === 'app' && !url.pathname.endsWith('/')) {
      response.writeHead(308, {
        location: `${url.pathname}/${url.search}`,
        'cache-control': 'no-store',
      })
      response.end()
      return
    }
    const file = routePath === 'app' ? 'index.html' : routePath.slice(4) || 'index.html'
    if (!file.split('/').every((part) => /^[\w@~+-][\w.@~+-]*$/.test(part))) {
      sendJson(request, response, 404, { error: '未找到网页文件' })
      return
    }
    const targetPath = join(config.browserDir, ...file.split('/'))
    let fileStat
    try {
      fileStat = await stat(targetPath)
      if (!fileStat.isFile()) {
        sendJson(request, response, 404, { error: '未找到网页文件' })
        return
      }
    } catch (error) {
      if (error && typeof error === 'object' && 'code' in error && ['ENOENT', 'EISDIR', 'ENOTDIR'].includes(String(error.code))) {
        sendJson(request, response, 404, { error: '未找到网页文件（容器未打包或未生成前端静态产物）' })
        return
      }
      throw error
    }

    const ext = file.split('.').at(-1) ?? ''
    const contentType = browserMimeTypes.get(ext) ?? 'application/octet-stream'
    response.writeHead(200, {
      'content-type': contentType,
      'content-length': String(fileStat.size),
      'cache-control': file === 'index.html' || file === 'sw.js'
        ? 'no-cache'
        : file.startsWith('assets/')
          ? 'public, max-age=31536000, immutable'
          : 'public, max-age=3600',
      'referrer-policy': 'no-referrer',
      'x-content-type-options': 'nosniff',
      'x-robots-tag': 'noindex, nofollow',
      ...(file === 'index.html'
        ? {
          'content-security-policy': "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; connect-src 'self' https: http:; img-src 'self' blob: data:; worker-src 'self' blob:; frame-src 'self' blob:; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
        }
        : {}),
    })
    createReadStream(targetPath).pipe(response)
  }

  async function handleRawBlobUpload(request: IncomingMessage, response: ServerResponse, sha256: string, url: URL) {
    if (!isAuthorizedForRawTransfer(request, 'PUT', url.pathname, url.searchParams)) {
      sendJson(request, response, 401, { error: '缺少上传授权或签名已过期' })
      return
    }
    const contentLength = Number(request.headers['content-length'] ?? 0)
    if (contentLength > config.maxBlobBytes) {
      sendJson(request, response, 413, { error: `附件体积超过限制（最大 ${config.maxBlobBytes} 字节）` })
      return
    }
    const rawContentType = (request.headers['content-type'] ?? 'application/octet-stream').split(';')[0].trim()
    const mimeType = MIME_TYPE_PATTERN.test(rawContentType) ? rawContentType : 'application/octet-stream'

    const meta = await store.writeBlobFromStream(sha256, mimeType, request, config.maxBlobBytes)
    sendJson(request, response, 201, {
      assetId: `sha256:${meta.sha256}`,
      size: meta.size,
      mimeType: meta.mimeType,
    })
  }

  async function handleRawBlobDownload(request: IncomingMessage, response: ServerResponse, sha256: string, url: URL) {
    if (!isAuthorizedForRawTransfer(request, 'GET', url.pathname, url.searchParams)) {
      sendJson(request, response, 401, { error: '缺少下载授权或签名已过期' })
      return
    }
    const meta = store.getBlobMeta(sha256)
    if (!meta) {
      sendJson(request, response, 404, { error: '云端素材不存在' })
      return
    }
    const filePath = store.blobFilePath(sha256)
    let fileStat
    try {
      fileStat = await stat(filePath)
    } catch {
      sendJson(request, response, 404, { error: '云端素材文件缺失' })
      return
    }

    const totalSize = fileStat.size
    const commonHeaders: Record<string, string> = {
      ...corsHeaders(request),
      'content-type': meta.mimeType || 'application/octet-stream',
      'accept-ranges': 'bytes',
      etag: `"${sha256}"`,
      'cache-control': 'private, max-age=31536000, immutable',
      'x-content-type-options': 'nosniff',
    }

    const rangeHeader = request.headers.range
    if (typeof rangeHeader === 'string' && rangeHeader.startsWith('bytes=')) {
      const match = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader.trim())
      if (!match || (!match[1] && !match[2])) {
        response.writeHead(416, { ...commonHeaders, 'content-range': `bytes */${totalSize}` })
        response.end()
        return
      }
      let start = match[1] ? Number(match[1]) : Math.max(0, totalSize - Number(match[2]))
      let end = match[2] && match[1] ? Number(match[2]) : totalSize - 1
      if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || start >= totalSize || end < start) {
        response.writeHead(416, { ...commonHeaders, 'content-range': `bytes */${totalSize}` })
        response.end()
        return
      }
      end = Math.min(end, totalSize - 1)
      response.writeHead(206, {
        ...commonHeaders,
        'content-range': `bytes ${start}-${end}/${totalSize}`,
        'content-length': String(end - start + 1),
      })
      createReadStream(filePath, { start, end }).pipe(response)
      return
    }

    response.writeHead(200, {
      ...commonHeaders,
      'content-length': String(totalSize),
    })
    createReadStream(filePath).pipe(response)
  }

  async function handleRawEntityDownload(request: IncomingMessage, response: ServerResponse, blobKey: string, url: URL) {
    if (!isAuthorizedForRawTransfer(request, 'GET', url.pathname, url.searchParams)) {
      sendJson(request, response, 401, { error: '缺少下载授权或签名已过期' })
      return
    }
    if (!ENTITY_BLOB_PATTERN.test(blobKey)) {
      sendJson(request, response, 400, { error: '无效的实体存储路径' })
      return
    }
    const payload = await store.readEntityPayload(blobKey)
    if (!payload) {
      sendJson(request, response, 404, { error: '云端实体不存在' })
      return
    }
    const body = Buffer.from(payload.text, 'utf8')
    response.writeHead(200, {
      ...corsHeaders(request),
      'content-type': 'application/json; charset=utf-8',
      'content-length': String(body.byteLength),
      'cache-control': 'private, max-age=31536000, immutable',
    })
    response.end(body)
  }

  async function handleLogin(request: IncomingMessage, response: ServerResponse) {
    const remote = clientIp(request)
    const now = Date.now()
    const state = failedLogins.get(remote)
    if (state && state.blockedUntil > now) {
      sendJson(request, response, 429, { error: '登录尝试过多，请稍后再试' })
      return
    }
    const credentials = await readJsonBody<{ username?: unknown; password?: unknown }>(request)
    const username = typeof credentials.username === 'string' ? credentials.username : ''
    const password = typeof credentials.password === 'string' ? credentials.password : ''
    if (username !== config.username || !passwordMatches(password)) {
      const next = { count: (state?.count ?? 0) + 1, blockedUntil: state?.blockedUntil ?? 0 }
      if (next.count >= config.loginMaxAttempts) {
        next.count = 0
        next.blockedUntil = now + config.loginBlockMinutes * 60 * 1000
      }
      failedLogins.set(remote, next)
      sendJson(request, response, 401, { error: '用户名或密码不正确' })
      return
    }
    failedLogins.delete(remote)
    const expiresIn = config.tokenHours * 3600
    const exp = Math.floor(now / 1000) + expiresIn
    sendJson(request, response, 200, {
      token: signToken({ sub: username, exp }),
      expiresIn,
      expiresAt: new Date(exp * 1000).toISOString(),
      capabilities: SERVER_CAPABILITIES,
    })
  }

  async function handleShareRedeem(request: IncomingMessage, response: ServerResponse) {
    const remote = clientIp(request)
    const now = Date.now()
    const state = failedLogins.get(remote)
    if (state && state.blockedUntil > now) {
      sendJson(request, response, 429, { error: '访问尝试过多，请稍后再试' })
      return
    }
    const body = await readJsonBody<{ shareCode?: unknown; code?: unknown }>(request)
    const rawCode = typeof body.shareCode === 'string'
      ? body.shareCode
      : typeof body.code === 'string'
        ? body.code
        : ''
    const verified = store.verifyShareCode(rawCode)
    if (verified.status === 'invalid') {
      const next = { count: (state?.count ?? 0) + 1, blockedUntil: state?.blockedUntil ?? 0 }
      if (next.count >= config.loginMaxAttempts) {
        next.count = 0
        next.blockedUntil = now + config.loginBlockMinutes * 60 * 1000
      }
      failedLogins.set(remote, next)
      sendJson(request, response, 401, { error: '分享链接无效' })
      return
    }
    if (verified.status === 'revoked') {
      sendJson(request, response, 410, { error: '此分享链接已被分享者撤销' })
      return
    }
    if (verified.status === 'expired') {
      sendJson(request, response, 410, { error: '此分享链接已过期' })
      return
    }
    failedLogins.delete(remote)
    const nowSec = Math.floor(now / 1000)
    const shareExpSec = Math.floor(Date.parse(verified.share.expiresAt) / 1000)
    const exp = Math.min(shareExpSec, nowSec + config.tokenHours * 3600)
    const expiresIn = Math.max(1, exp - nowSec)
    sendJson(request, response, 200, {
      token: signToken({ sub: config.username, role: 'share', sid: verified.share.id, exp }),
      expiresIn,
      expiresAt: new Date(exp * 1000).toISOString(),
      shareId: verified.share.id,
      shareExpiresAt: verified.share.expiresAt,
      label: verified.share.label,
      readonly: true,
      username: config.username,
      capabilities: SERVER_CAPABILITIES,
    })
  }

  async function handleRequest(request: IncomingMessage, response: ServerResponse) {
    const method = (request.method || 'GET').toUpperCase()
    if (method === 'OPTIONS') {
      response.writeHead(204, corsHeaders(request))
      response.end()
      return
    }

    const url = new URL(request.url || '/', `http://${request.headers.host || 'localhost'}`)
    const pathname = url.pathname

    if (method === 'GET' && (pathname === '/' || pathname === '')) {
      response.writeHead(302, { location: '/api/v1/app/', 'cache-control': 'no-store' })
      response.end()
      return
    }
    if (method === 'GET' && pathname === '/health') {
      sendJson(request, response, 200, {
        status: 'ok',
        protocol: 1,
        serverTime: new Date().toISOString(),
        capabilities: SERVER_CAPABILITIES,
      })
      return
    }

    if (!pathname.startsWith('/api/v1/')) {
      sendJson(request, response, 404, { error: '未找到 API 路由' })
      return
    }

    const subPath = pathname.slice('/api/v1/'.length).replace(/\/+$/, '')

    if (method === 'GET' && (subPath === 'app' || subPath.startsWith('app/'))) {
      await handleBrowserAsset(request, response, url, subPath)
      return
    }
    if (method === 'GET' && await handleWebAsset(request, response, subPath)) {
      return
    }
    if (method === 'GET' && subPath === 'health') {
      sendJson(request, response, 200, {
        status: 'ok',
        protocol: 1,
        serverTime: new Date().toISOString(),
        capabilities: SERVER_CAPABILITIES,
      })
      return
    }
    if (method === 'POST' && subPath === 'login') {
      await handleLogin(request, response)
      return
    }
    if (method === 'POST' && subPath === 'shares/redeem') {
      await handleShareRedeem(request, response)
      return
    }

    // Raw self-hosted storage endpoints accept EITHER signed query URLs OR Bearer tokens.
    const rawBlobMatch = /^blobs\/raw\/([a-f0-9]{64})$/.exec(subPath)
    if (rawBlobMatch) {
      if (method === 'PUT') {
        await handleRawBlobUpload(request, response, rawBlobMatch[1], url)
        return
      }
      if (method === 'GET') {
        await handleRawBlobDownload(request, response, rawBlobMatch[1], url)
        return
      }
    }
    const rawEntityMatch = /^entities\/raw\/(.+)$/.exec(subPath)
    if (rawEntityMatch && method === 'GET') {
      await handleRawEntityDownload(request, response, decodeURIComponent(rawEntityMatch[1]), url)
      return
    }

    // All standard protocol endpoints below require a valid Bearer token.
    const auth = authenticateBearer(request)
    if (!auth) {
      sendJson(request, response, 401, { error: '请先登录云同步服务器' })
      return
    }

    if (method === 'GET' && subPath === 'shares') {
      if (auth.role !== 'owner') {
        sendJson(request, response, 403, { error: '只读分享链接无权管理分享设置' })
        return
      }
      sendJson(request, response, 200, { shares: store.listShareLinks() })
      return
    }

    if (method === 'POST' && subPath === 'shares') {
      if (auth.role !== 'owner') {
        sendJson(request, response, 403, { error: '只读分享链接无权创建新的分享链接' })
        return
      }
      const body = await readJsonBody<{ days?: unknown; label?: unknown }>(request)
      const days = typeof body.days === 'number' ? body.days : Number(body.days)
      if (!Number.isInteger(days) || days < MIN_SHARE_DAYS || days > MAX_SHARE_DAYS) {
        sendJson(request, response, 400, { error: `有效天数需为 ${MIN_SHARE_DAYS}~${MAX_SHARE_DAYS} 之间的整数` })
        return
      }
      if (body.label !== undefined && typeof body.label !== 'string') {
        sendJson(request, response, 400, { error: '分享备注必须为文本' })
        return
      }
      const label = typeof body.label === 'string' ? body.label.trim() : ''
      if (label.length > MAX_SHARE_LABEL_LENGTH) {
        sendJson(request, response, 400, { error: `分享备注最多 ${MAX_SHARE_LABEL_LENGTH} 个字符` })
        return
      }
      const created = store.createShareLink(days, label)
      sendJson(request, response, 201, {
        ...created,
        sharePath: `/api/v1/app/#share=${encodeURIComponent(created.shareCode)}`,
      })
      return
    }

    const revokeShareMatch = /^shares\/([a-f0-9]{16})\/revoke$/.exec(subPath)
    if (revokeShareMatch && method === 'POST') {
      if (auth.role !== 'owner') {
        sendJson(request, response, 403, { error: '只读分享链接无权撤销分享' })
        return
      }
      const revoked = store.revokeShareLink(revokeShareMatch[1])
      if (!revoked) {
        sendJson(request, response, 404, { error: '未找到该分享链接' })
        return
      }
      sendJson(request, response, 200, revoked)
      return
    }

    if (method === 'GET' && subPath === 'sync/status') {
      const cursor = Number(url.searchParams.get('cursor') ?? 0)
      if (!Number.isSafeInteger(cursor) || cursor < 0) {
        sendJson(request, response, 400, { error: '无效的同步游标' })
        return
      }
      sendJson(request, response, 200, store.getSyncStatus(cursor))
      return
    }

    if (method === 'GET' && subPath === 'sync/snapshot') {
      const cursorToken = url.searchParams.get('cursorToken')?.trim() || undefined
      if (cursorToken && !SNAPSHOT_CURSOR_PATTERN.test(cursorToken)) {
        sendJson(request, response, 400, { error: '无效的快照分页游标' })
        return
      }
      const limitValue = Number(url.searchParams.get('limit') ?? 200)
      const limit = Number.isSafeInteger(limitValue) ? Math.min(500, Math.max(1, limitValue)) : 200
      const includePayload = queryBool(url.searchParams, 'includePayload', true)
      const includeDeleted = queryBool(url.searchParams, 'includeDeleted', false)
      const kindsRaw = url.searchParams.get('kinds')?.trim()
      let kinds: Set<string> | undefined
      if (kindsRaw) {
        const list = kindsRaw.split(',').map((item) => item.trim()).filter(Boolean)
        if (!list.length || list.some((item) => !SYNC_KINDS.has(item))) {
          sendJson(request, response, 400, { error: '无效的数据类型筛选' })
          return
        }
        kinds = new Set(list)
      }
      const page = await store.pullSnapshotPage(
        { cursorToken, limit, includePayload, includeDeleted, kinds },
        (blobName) => buildEntityReadTarget(request, blobName),
      )
      sendJson(request, response, 200, page)
      return
    }

    if (method === 'GET' && subPath === 'sync') {
      const cursor = Number(url.searchParams.get('cursor') ?? 0)
      if (!Number.isSafeInteger(cursor) || cursor < 0) {
        sendJson(request, response, 400, { error: '无效的同步游标' })
        return
      }
      const limitValue = Number(url.searchParams.get('limit') ?? 200)
      const limit = Number.isSafeInteger(limitValue) ? Math.min(500, Math.max(1, limitValue)) : 200
      const includePayload = queryBool(url.searchParams, 'includePayload', false)
      const compact = queryBool(url.searchParams, 'compact', false)
      const excludeDeviceId = url.searchParams.get('excludeDeviceId')?.trim() || undefined
      if (excludeDeviceId && !KEY_PATTERN.test(excludeDeviceId)) {
        sendJson(request, response, 400, { error: '无效的设备标识' })
        return
      }
      const page = await store.pullJournalChanges(
        { cursor, limit, includePayload, compact, excludeDeviceId },
        (blobName) => buildEntityReadTarget(request, blobName),
      )
      sendJson(request, response, 200, page)
      return
    }

    if (method === 'POST' && subPath === 'sync') {
      if (auth.role !== 'owner') {
        sendJson(request, response, 403, { error: '只读分享链接无权修改云端数据' })
        return
      }
      const body = await readJsonBody<{ deviceId?: unknown; changes?: unknown; lastCursor?: unknown }>(request)
      if (
        typeof body.deviceId !== 'string'
        || !KEY_PATTERN.test(body.deviceId)
        || !Array.isArray(body.changes)
        || body.changes.length > MAX_PUSH_BATCH
      ) {
        sendJson(request, response, 400, { error: `同步批次无效（每批最多 ${MAX_PUSH_BATCH} 条）` })
        return
      }
      let lastCursor: number | undefined
      if (body.lastCursor !== undefined) {
        if (typeof body.lastCursor !== 'number' || !Number.isSafeInteger(body.lastCursor) || body.lastCursor < 0) {
          sendJson(request, response, 400, { error: '无效的本地游标' })
          return
        }
        lastCursor = body.lastCursor
      }
      if (!body.changes.every(isValidChange)) {
        sendJson(request, response, 400, { error: '同步变更格式无效' })
        return
      }
      const result = await store.pushChangeBatch(body.deviceId, body.changes, lastCursor)
      sendJson(request, response, 200, result)
      return
    }

    if (method === 'POST' && subPath === 'records/query') {
      const body = await readJsonBody<unknown>(request)
      const query = parseRecordQuery(body)
      if (!query) {
        sendJson(request, response, 400, { error: '检查记录查询条件无效' })
        return
      }
      sendJson(request, response, 200, store.queryRecords(query))
      return
    }

    if (method === 'POST' && subPath === 'blobs/upload') {
      if (auth.role !== 'owner') {
        sendJson(request, response, 403, { error: '只读分享链接无权上传云端附件' })
        return
      }
      const body = await readJsonBody<{ assetId?: unknown; mimeType?: unknown }>(request)
      const assetId = typeof body.assetId === 'string' ? body.assetId : ''
      const mimeType = typeof body.mimeType === 'string' ? body.mimeType : ''
      const match = ASSET_ID_PATTERN.exec(assetId)
      if (!match || !MIME_TYPE_PATTERN.test(mimeType)) {
        sendJson(request, response, 400, { error: '无效的素材标识或 MIME 类型' })
        return
      }
      const sha256 = match[1]
      const alreadyExists = await store.blobExists(sha256)
      const target = buildTransferUrl({
        method: 'PUT',
        path: `/api/v1/blobs/raw/${sha256}`,
        request,
      })
      sendJson(request, response, 200, {
        ...target,
        uploadMode: 'put',
        method: 'PUT',
        blobName: `assets/${sha256}`,
        alreadyExists,
      })
      return
    }

    if (method === 'POST' && subPath === 'blobs/upload-batch') {
      if (auth.role !== 'owner') {
        sendJson(request, response, 403, { error: '只读分享链接无权上传云端附件' })
        return
      }
      const body = await readJsonBody<{ assets?: unknown }>(request)
      if (!Array.isArray(body.assets) || body.assets.length < 1 || body.assets.length > MAX_BATCH_UPLOAD_ASSETS) {
        sendJson(request, response, 400, { error: `批量上传预检每次需包含 1~${MAX_BATCH_UPLOAD_ASSETS} 个素材` })
        return
      }
      const seen = new Map<string, string>()
      for (const item of body.assets) {
        if (!item || typeof item !== 'object') {
          sendJson(request, response, 400, { error: '无效的素材列表项' })
          return
        }
        const { assetId, mimeType } = item as { assetId?: unknown; mimeType?: unknown }
        if (
          typeof assetId !== 'string'
          || !ASSET_ID_PATTERN.test(assetId)
          || typeof mimeType !== 'string'
          || !MIME_TYPE_PATTERN.test(mimeType)
        ) {
          sendJson(request, response, 400, { error: '无效的素材标识或 MIME 类型' })
          return
        }
        if (!seen.has(assetId)) seen.set(assetId, mimeType)
      }

      const items: Record<string, unknown> = {}
      for (const assetId of seen.keys()) {
        const sha256 = assetId.slice(7)
        const blobName = `assets/${sha256}`
        if (await store.blobExists(sha256)) {
          items[assetId] = { exists: true, blobName }
        } else {
          const target = buildTransferUrl({
            method: 'PUT',
            path: `/api/v1/blobs/raw/${sha256}`,
            request,
          })
          items[assetId] = {
            exists: false,
            blobName,
            ...target,
            uploadMode: 'put',
            method: 'PUT',
          }
        }
      }
      sendJson(request, response, 200, { items })
      return
    }

    if (method === 'POST' && subPath === 'blobs/download-urls') {
      const body = await readJsonBody<{ assetIds?: unknown; checkExists?: unknown }>(request)
      if (!Array.isArray(body.assetIds) || body.assetIds.length < 1 || body.assetIds.length > MAX_BATCH_DOWNLOAD_ASSETS) {
        sendJson(request, response, 400, { error: `批量获取下载地址每次需包含 1~${MAX_BATCH_DOWNLOAD_ASSETS} 个素材` })
        return
      }
      if (body.checkExists !== undefined && typeof body.checkExists !== 'boolean') {
        sendJson(request, response, 400, { error: '无效的检查选项' })
        return
      }
      const uniqueIds: string[] = []
      const seen = new Set<string>()
      for (const item of body.assetIds) {
        if (typeof item !== 'string' || !ASSET_ID_PATTERN.test(item)) {
          sendJson(request, response, 400, { error: '无效的素材标识' })
          return
        }
        if (!seen.has(item)) {
          seen.add(item)
          uniqueIds.push(item)
        }
      }

      const checkExists = body.checkExists === true
      const urls: Record<string, unknown> = {}
      const missing: string[] = []

      for (const assetId of uniqueIds) {
        const sha256 = assetId.slice(7)
        if (checkExists) {
          const meta = store.getBlobMeta(sha256)
          if (!meta || !(await store.blobExists(sha256))) {
            missing.push(assetId)
            continue
          }
          const target = buildTransferUrl({
            method: 'GET',
            path: `/api/v1/blobs/raw/${sha256}`,
            request,
          })
          urls[assetId] = { ...target, size: meta.size, mimeType: meta.mimeType }
        } else {
          urls[assetId] = buildTransferUrl({
            method: 'GET',
            path: `/api/v1/blobs/raw/${sha256}`,
            request,
          })
        }
      }
      sendJson(request, response, 200, { urls, missing })
      return
    }

    const downloadMatch = /^blobs\/(sha256(?::|%3[Aa])[a-f0-9]{64})$/.exec(subPath)
    if (downloadMatch && method === 'GET') {
      const assetId = decodeURIComponent(downloadMatch[1])
      const sha256 = assetId.slice(7)
      if (!SHA256_PATTERN.test(sha256)) {
        sendJson(request, response, 400, { error: '无效的素材标识' })
        return
      }
      const meta = store.getBlobMeta(sha256)
      if (!meta || !(await store.blobExists(sha256))) {
        sendJson(request, response, 404, { error: '云端素材不存在' })
        return
      }
      const target = buildTransferUrl({
        method: 'GET',
        path: `/api/v1/blobs/raw/${sha256}`,
        request,
      })
      sendJson(request, response, 200, {
        ...target,
        size: meta.size,
        mimeType: meta.mimeType,
      })
      return
    }

    sendJson(request, response, 404, { error: '未找到 API 路由' })
  }

  return createServer((request, response) => {
    void handleRequest(request, response).catch((error: unknown) => {
      if (response.headersSent) {
        response.destroy()
        return
      }
      if (error instanceof SyntaxError) {
        sendJson(request, response, 400, { error: '请求体 JSON 格式无效' })
        return
      }
      if (error instanceof DigestMismatchError) {
        sendJson(request, response, 400, { error: error.message })
        return
      }
      if (error instanceof RangeError) {
        sendJson(request, response, 413, { error: error.message })
        return
      }
      console.error('[carejournal-sync] Request error:', error)
      sendJson(request, response, 500, { error: '云同步服务暂时不可用，请稍后重试' })
    })
  })
}
