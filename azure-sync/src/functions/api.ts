import { createHmac, scryptSync, timingSafeEqual } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { app, type HttpRequest, type HttpResponseInit, type InvocationContext } from '@azure/functions'
import { TableClient } from '@azure/data-tables'
import { DefaultAzureCredential } from '@azure/identity'
import { BlobServiceClient, BlobSASPermissions, generateBlobSASQueryParameters, SASProtocol } from '@azure/storage-blob'
import { parseRecordQuery, RecordIndex } from '../recordIndex.js'
import {
  ASSET_ID_PATTERN,
  createShareLink,
  entityBlobName,
  getSyncStatus,
  isShareActive,
  isStatus,
  isValidChange,
  KEY_PATTERN,
  listShareLinks,
  MAX_BATCH_DOWNLOAD_ASSETS,
  MAX_BATCH_UPLOAD_ASSETS,
  MAX_JSON_BYTES,
  MAX_PUSH_BATCH,
  MAX_SHARE_DAYS,
  MAX_SHARE_LABEL_LENGTH,
  MIME_TYPE_PATTERN,
  MIN_SHARE_DAYS,
  prepareBatchDownloadUrls,
  prepareBatchUploadUrls,
  pullJournalChanges,
  pullSnapshotPage,
  pushChangeBatch,
  READ_SAS_LIFETIME_MINUTES,
  revokeShareLink,
  SERVER_CAPABILITIES,
  sha256Hex,
  SHARE_ID_PATTERN,
  SNAPSHOT_CURSOR_PATTERN,
  SYNC_KINDS,
  verifyShareCode,
  WRITE_SAS_LIFETIME_MINUTES,
  type SyncStorageAdapter,
} from '../syncCore.js'

const partition = 'carejournal'
const tokenHours = Math.max(1, Math.min(24 * 30, Number(process.env.SYNC_TOKEN_HOURS) || 12))
const failedLogins = new Map<string, { count: number; blockedUntil: number }>()

let credential: DefaultAzureCredential | undefined
let tables: TableClient | undefined
let blobs: BlobServiceClient | undefined
let recordIndex: RecordIndex | undefined
let initialized: Promise<void> | undefined
let delegationKey: Awaited<ReturnType<BlobServiceClient['getUserDelegationKey']>> | undefined
let delegationKeyExpiresAt = 0
let delegationKeyPending: Promise<Awaited<ReturnType<BlobServiceClient['getUserDelegationKey']>>> | undefined

function configuration(name: string) {
  const value = process.env[name]?.trim()
  if (!value) throw new Error(`Missing server setting: ${name}`)
  if (name === 'SYNC_PASSWORD' && value.length < 16) {
    throw new Error('SYNC_PASSWORD must contain at least 16 characters')
  }
  if (name === 'SYNC_JWT_SECRET' && Buffer.byteLength(value) < 32) {
    throw new Error('SYNC_JWT_SECRET must contain at least 32 bytes')
  }
  return value
}

function storageClients() {
  credential ??= new DefaultAzureCredential()
  if (!tables || !blobs) {
    const account = configuration('SYNC_STORAGE_ACCOUNT')
    blobs = new BlobServiceClient(`https://${account}.blob.core.windows.net`, credential)
    tables = new TableClient(
      `https://${account}.table.core.windows.net`,
      process.env.SYNC_TABLE_NAME?.trim() || 'CJJournal',
      credential,
    )
  }
  return { tables, blobs, credential }
}

function containerClient() {
  const { blobs } = storageClients()
  return blobs.getContainerClient(process.env.SYNC_BLOB_CONTAINER?.trim() || 'carejournal')
}

async function ensureInitialized() {
  if (!initialized) {
    initialized = (async () => {
      const { tables } = storageClients()
      await Promise.all([
        tables.createTable().catch((error: unknown) => {
          if (!isStatus(error, 409)) throw error
        }),
        containerClient().createIfNotExists(),
      ])
    })()
  }
  try {
    await initialized
  } catch (error) {
    initialized = undefined
    throw error
  }
}

function corsHeaders(request: HttpRequest): Record<string, string> {
  const origin = request.headers.get('origin') ?? ''
  const allowed = (process.env.CORS_ORIGINS ?? 'capacitor://localhost,http://localhost,https://localhost')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean)
  const headers: Record<string, string> = {
    'access-control-allow-methods': 'GET,POST,OPTIONS',
    'access-control-allow-headers': 'authorization,content-type',
    'access-control-max-age': '600',
    vary: 'Origin',
  }
  if (allowed.includes('*')) headers['access-control-allow-origin'] = '*'
  else if (allowed.includes(origin)) headers['access-control-allow-origin'] = origin
  return headers
}

function respond(request: HttpRequest, status: number, jsonBody: unknown): HttpResponseInit {
  return {
    status,
    jsonBody,
    headers: { ...corsHeaders(request), 'cache-control': 'no-store' },
  }
}

async function jsonBody<T>(request: HttpRequest): Promise<T> {
  const length = Number(request.headers.get('content-length') ?? 0)
  if (length > MAX_JSON_BYTES) throw new RangeError('Request body is too large')
  const body = await request.text()
  if (Buffer.byteLength(body) > MAX_JSON_BYTES) throw new RangeError('Request body is too large')
  return JSON.parse(body) as T
}

function configuredPasswordMatches(password: string) {
  const expected = configuration('SYNC_PASSWORD')
  const actualHash = scryptSync(password, configuration('SYNC_USERNAME'), 32)
  const expectedHash = scryptSync(expected, configuration('SYNC_USERNAME'), 32)
  return timingSafeEqual(actualHash, expectedHash)
}

function signToken(payload: { sub: string; exp: number; role?: 'owner' | 'share'; sid?: string }) {
  const encoded = Buffer.from(JSON.stringify(payload)).toString('base64url')
  const signature = createHmac('sha256', configuration('SYNC_JWT_SECRET')).update(encoded).digest('base64url')
  return `${encoded}.${signature}`
}

async function authenticateRequest(request: HttpRequest): Promise<{ role: 'owner' } | { role: 'share'; shareId: string } | null> {
  const authorization = request.headers.get('authorization') ?? ''
  if (!authorization.startsWith('Bearer ')) return null
  const [encoded, suppliedSignature] = authorization.slice(7).split('.')
  if (!encoded || !suppliedSignature) return null
  const expected = createHmac('sha256', configuration('SYNC_JWT_SECRET')).update(encoded).digest()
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
    if (payload.sub !== configuration('SYNC_USERNAME') || Number(payload.exp) <= Date.now() / 1000) return null
    if (payload.role === 'share') {
      if (typeof payload.sid !== 'string' || !SHARE_ID_PATTERN.test(payload.sid)) return null
      await ensureInitialized()
      if (!(await isShareActive(createStorageAdapter(), payload.sid))) return null
      return { role: 'share', shareId: payload.sid }
    }
    if (payload.role === undefined || payload.role === 'owner') return { role: 'owner' }
    return null
  } catch {
    return null
  }
}

async function storePayload(kind: string, id: string, payload: unknown) {
  const json = JSON.stringify(payload)
  if (Buffer.byteLength(json) > MAX_JSON_BYTES) throw new RangeError('A record exceeds the cloud sync size limit')
  const digest = sha256Hex(json)
  const blobName = entityBlobName(kind, id, digest)
  const blob = containerClient().getBlockBlobClient(blobName)
  await blob.uploadData(Buffer.from(json), {
    blobHTTPHeaders: {
      blobContentType: 'application/json; charset=utf-8',
      blobCacheControl: 'private, max-age=31536000, immutable',
    },
    conditions: { ifNoneMatch: '*' },
  }).catch((error: unknown) => {
    if (!isStatus(error, 412)) throw error
  })
  return blobName
}

async function readPayloadBlob(blobName: string) {
  try {
    const buffer = await containerClient().getBlobClient(blobName).downloadToBuffer()
    return { text: buffer.toString('utf8'), byteLength: buffer.byteLength }
  } catch (error) {
    if (isStatus(error, 404)) return undefined
    throw error
  }
}

async function ensureDelegationKey() {
  const { blobs } = storageClients()
  const now = Date.now()
  if (delegationKey && delegationKeyExpiresAt >= now + 5 * 60 * 1000) return delegationKey
  if (!delegationKeyPending) {
    const expiresAt = now + 70 * 60 * 1000
    delegationKeyPending = blobs.getUserDelegationKey(
      new Date(now - 5 * 60 * 1000),
      new Date(expiresAt),
    ).then((key) => {
      delegationKey = key
      delegationKeyExpiresAt = expiresAt
      return key
    }).finally(() => {
      delegationKeyPending = undefined
    })
  }
  return delegationKeyPending
}

async function createBlobSas(blobName: string, permissions: 'r' | 'cw') {
  const { blobs } = storageClients()
  const container = containerClient()
  const blob = container.getBlockBlobClient(blobName)
  const key = await ensureDelegationKey()
  const now = Date.now()
  const lifetime = permissions === 'cw' ? WRITE_SAS_LIFETIME_MINUTES : READ_SAS_LIFETIME_MINUTES
  const expiresOn = new Date(now + lifetime * 60 * 1000)
  const sas = generateBlobSASQueryParameters({
    containerName: container.containerName,
    blobName,
    permissions: BlobSASPermissions.parse(permissions),
    startsOn: new Date(now - 60 * 1000),
    expiresOn,
    protocol: SASProtocol.Https,
  }, key, blobs.accountName).toString()
  return {
    url: `${blob.url}?${sas}`,
    expiresAt: expiresOn.toISOString(),
    auth: 'none' as const,
    ...(permissions === 'cw' ? { uploadMode: 'azure-block' as const } : {}),
  }
}

function createStorageAdapter(context?: InvocationContext): SyncStorageAdapter {
  const { tables } = storageClients()
  const container = containerClient()
  return {
    tables,
    partition,
    storePayload,
    readPayload: readPayloadBlob,
    createReadUrl: (blobName) => createBlobSas(blobName, 'r'),
    createWriteUrl: (blobName) => createBlobSas(blobName, 'cw'),
    blobExists: (blobName) => container.getBlockBlobClient(blobName).exists(),
    blobProperties: async (blobName) => {
      try {
        const props = await container.getBlockBlobClient(blobName).getProperties()
        return {
          ...(typeof props.contentLength === 'number' ? { size: props.contentLength } : {}),
          ...(typeof props.contentType === 'string' && props.contentType ? { mimeType: props.contentType } : {}),
        }
      } catch (error) {
        if (isStatus(error, 404)) return undefined
        throw error
      }
    },
    ...(context ? { log: (message: string) => context.log(message) } : {}),
  }
}

function queryBool(request: HttpRequest, name: string, fallback: boolean) {
  const raw = request.query.get(name)
  if (raw === null || raw === '') return fallback
  return raw === '1' || raw.toLowerCase() === 'true'
}

async function login(request: HttpRequest) {
  const remote = request.headers.get('x-forwarded-for')?.split(',')[0]?.trim() || 'unknown'
  const now = Date.now()
  const state = failedLogins.get(remote)
  if (state && state.blockedUntil > now) return respond(request, 429, { error: '登录尝试过多，请稍后再试' })
  const credentials = await jsonBody<{ username?: string; password?: string }>(request)
  const username = credentials.username ?? ''
  const password = credentials.password ?? ''
  if (username !== configuration('SYNC_USERNAME') || !configuredPasswordMatches(password)) {
    const next = { count: (state?.count ?? 0) + 1, blockedUntil: state?.blockedUntil ?? 0 }
    if (next.count >= 8) {
      next.count = 0
      next.blockedUntil = now + 5 * 60 * 1000
    }
    failedLogins.set(remote, next)
    return respond(request, 401, { error: '用户名或密码不正确' })
  }
  failedLogins.delete(remote)
  const expiresIn = tokenHours * 3600
  const exp = Math.floor(now / 1000) + expiresIn
  return respond(request, 200, {
    token: signToken({ sub: username, exp }),
    expiresIn,
    expiresAt: new Date(exp * 1000).toISOString(),
    capabilities: SERVER_CAPABILITIES,
  })
}

async function redeemShare(request: HttpRequest) {
  const remote = request.headers.get('x-forwarded-for')?.split(',')[0]?.trim() || 'unknown'
  const now = Date.now()
  const state = failedLogins.get(remote)
  if (state && state.blockedUntil > now) return respond(request, 429, { error: '访问尝试过多，请稍后再试' })
  const body = await jsonBody<{ shareCode?: unknown; code?: unknown }>(request)
  const rawCode = typeof body.shareCode === 'string'
    ? body.shareCode
    : typeof body.code === 'string'
      ? body.code
      : ''
  await ensureInitialized()
  const verified = await verifyShareCode(createStorageAdapter(), rawCode)
  if (verified.status === 'invalid') {
    const next = { count: (state?.count ?? 0) + 1, blockedUntil: state?.blockedUntil ?? 0 }
    if (next.count >= 8) {
      next.count = 0
      next.blockedUntil = now + 5 * 60 * 1000
    }
    failedLogins.set(remote, next)
    return respond(request, 401, { error: '分享链接无效' })
  }
  if (verified.status === 'revoked') return respond(request, 410, { error: '此分享链接已被分享者撤销' })
  if (verified.status === 'expired') return respond(request, 410, { error: '此分享链接已过期' })
  failedLogins.delete(remote)
  const nowSec = Math.floor(now / 1000)
  const shareExpSec = Math.floor(Date.parse(verified.share.expiresAt) / 1000)
  const exp = Math.min(shareExpSec, nowSec + tokenHours * 3600)
  const expiresIn = Math.max(1, exp - nowSec)
  const username = configuration('SYNC_USERNAME')
  return respond(request, 200, {
    token: signToken({ sub: username, role: 'share', sid: verified.share.id, exp }),
    expiresIn,
    expiresAt: new Date(exp * 1000).toISOString(),
    shareId: verified.share.id,
    shareExpiresAt: verified.share.expiresAt,
    label: verified.share.label,
    readonly: true,
    username,
    capabilities: SERVER_CAPABILITIES,
  })
}

async function createShare(request: HttpRequest) {
  const body = await jsonBody<{ days?: unknown; label?: unknown }>(request)
  const days = typeof body.days === 'number' ? body.days : Number(body.days)
  if (!Number.isInteger(days) || days < MIN_SHARE_DAYS || days > MAX_SHARE_DAYS) {
    return respond(request, 400, { error: `有效天数需为 ${MIN_SHARE_DAYS}~${MAX_SHARE_DAYS} 之间的整数` })
  }
  if (body.label !== undefined && typeof body.label !== 'string') {
    return respond(request, 400, { error: '分享备注必须为文本' })
  }
  const label = typeof body.label === 'string' ? body.label.trim() : ''
  if (label.length > MAX_SHARE_LABEL_LENGTH) {
    return respond(request, 400, { error: `分享备注最多 ${MAX_SHARE_LABEL_LENGTH} 个字符` })
  }
  await ensureInitialized()
  const created = await createShareLink(createStorageAdapter(), days, label)
  return respond(request, 201, {
    ...created,
    sharePath: `/api/v1/app/#share=${encodeURIComponent(created.shareCode)}`,
  })
}

async function listShares(request: HttpRequest) {
  await ensureInitialized()
  return respond(request, 200, { shares: await listShareLinks(createStorageAdapter()) })
}

async function revokeShare(request: HttpRequest, id: string) {
  await ensureInitialized()
  const revoked = await revokeShareLink(createStorageAdapter(), id)
  if (!revoked) return respond(request, 404, { error: '未找到该分享链接' })
  return respond(request, 200, revoked)
}

async function syncStatus(request: HttpRequest) {
  const cursorValue = Number(request.query.get('cursor') ?? 0)
  if (!Number.isSafeInteger(cursorValue) || cursorValue < 0) return respond(request, 400, { error: '无效的同步游标' })
  return respond(request, 200, await getSyncStatus(createStorageAdapter(), cursorValue))
}

async function pull(request: HttpRequest) {
  const cursorValue = Number(request.query.get('cursor') ?? 0)
  if (!Number.isSafeInteger(cursorValue) || cursorValue < 0) return respond(request, 400, { error: '无效的同步游标' })
  const limitValue = Number(request.query.get('limit') ?? 200)
  const limit = Number.isSafeInteger(limitValue) ? Math.min(500, Math.max(1, limitValue)) : 200
  const includePayload = queryBool(request, 'includePayload', false)
  const compact = queryBool(request, 'compact', false)
  const excludeDeviceIdRaw = request.query.get('excludeDeviceId')?.trim()
  if (excludeDeviceIdRaw && !KEY_PATTERN.test(excludeDeviceIdRaw)) {
    return respond(request, 400, { error: '无效的设备标识' })
  }
  return respond(request, 200, await pullJournalChanges(createStorageAdapter(), {
    cursor: cursorValue,
    limit,
    includePayload,
    compact,
    ...(excludeDeviceIdRaw ? { excludeDeviceId: excludeDeviceIdRaw } : {}),
  }))
}

async function snapshot(request: HttpRequest) {
  const cursorToken = request.query.get('cursorToken')?.trim() || undefined
  if (cursorToken && !SNAPSHOT_CURSOR_PATTERN.test(cursorToken)) {
    return respond(request, 400, { error: '无效的快照分页游标' })
  }
  const limitValue = Number(request.query.get('limit') ?? 200)
  const limit = Number.isSafeInteger(limitValue) ? Math.min(500, Math.max(1, limitValue)) : 200
  const includePayload = queryBool(request, 'includePayload', true)
  const includeDeleted = queryBool(request, 'includeDeleted', false)
  const kindsParam = request.query.get('kinds')?.trim()
  let kinds: Set<string> | undefined
  if (kindsParam) {
    const requested = kindsParam.split(',').map((item) => item.trim()).filter(Boolean)
    if (!requested.length || requested.some((item) => !SYNC_KINDS.has(item))) {
      return respond(request, 400, { error: '无效的数据类型筛选' })
    }
    kinds = new Set(requested)
  }
  return respond(request, 200, await pullSnapshotPage(createStorageAdapter(), {
    cursorToken,
    limit,
    includePayload,
    includeDeleted,
    kinds,
  }))
}

async function uploadSas(request: HttpRequest) {
  const body = await jsonBody<{ assetId?: string; mimeType?: string }>(request)
  const assetId = body.assetId ?? ''
  const mimeType = body.mimeType ?? ''
  const match = ASSET_ID_PATTERN.exec(assetId)
  if (!match || !MIME_TYPE_PATTERN.test(mimeType)) {
    return respond(request, 400, { error: '无效的素材标识或 MIME 类型' })
  }
  const blobName = `assets/${match[1]}`
  const adapter = createStorageAdapter()
  const [alreadyExists, signed] = await Promise.all([
    adapter.blobExists(blobName),
    adapter.createWriteUrl(blobName),
  ])
  return respond(request, 200, {
    ...signed,
    blobName,
    alreadyExists,
  })
}

async function uploadBatchSas(request: HttpRequest) {
  const body = await jsonBody<{ assets?: unknown }>(request)
  if (!Array.isArray(body.assets) || body.assets.length < 1 || body.assets.length > MAX_BATCH_UPLOAD_ASSETS) {
    return respond(request, 400, { error: `批量上传预检每次需包含 1~${MAX_BATCH_UPLOAD_ASSETS} 个素材` })
  }
  const assets: Array<{ assetId: string; mimeType: string }> = []
  for (const item of body.assets) {
    if (!item || typeof item !== 'object') return respond(request, 400, { error: '无效的素材列表项' })
    const { assetId, mimeType } = item as { assetId?: unknown; mimeType?: unknown }
    if (typeof assetId !== 'string' || !ASSET_ID_PATTERN.test(assetId)
      || typeof mimeType !== 'string' || !MIME_TYPE_PATTERN.test(mimeType)) {
      return respond(request, 400, { error: '无效的素材标识或 MIME 类型' })
    }
    assets.push({ assetId, mimeType })
  }
  return respond(request, 200, await prepareBatchUploadUrls(createStorageAdapter(), assets))
}

async function downloadSas(request: HttpRequest, assetId: string) {
  const match = ASSET_ID_PATTERN.exec(assetId)
  if (!match) return respond(request, 400, { error: '无效的素材标识' })
  const blobName = `assets/${match[1]}`
  const adapter = createStorageAdapter()
  const props = await adapter.blobProperties(blobName)
  if (!props) return respond(request, 404, { error: '云端素材不存在' })
  const signed = await adapter.createReadUrl(blobName)
  return respond(request, 200, {
    ...signed,
    ...(props.size !== undefined ? { size: props.size } : {}),
    ...(props.mimeType ? { mimeType: props.mimeType } : {}),
  })
}

async function downloadBatchSas(request: HttpRequest) {
  const body = await jsonBody<{ assetIds?: unknown; checkExists?: unknown }>(request)
  if (!Array.isArray(body.assetIds) || body.assetIds.length < 1 || body.assetIds.length > MAX_BATCH_DOWNLOAD_ASSETS) {
    return respond(request, 400, { error: `批量获取下载地址每次需包含 1~${MAX_BATCH_DOWNLOAD_ASSETS} 个素材` })
  }
  if (body.checkExists !== undefined && typeof body.checkExists !== 'boolean') {
    return respond(request, 400, { error: '无效的检查选项' })
  }
  const assetIds: string[] = []
  for (const item of body.assetIds) {
    if (typeof item !== 'string' || !ASSET_ID_PATTERN.test(item)) {
      return respond(request, 400, { error: '无效的素材标识' })
    }
    assetIds.push(item)
  }
  return respond(request, 200, await prepareBatchDownloadUrls(
    createStorageAdapter(),
    assetIds,
    body.checkExists === true,
  ))
}

async function push(request: HttpRequest, context: InvocationContext) {
  const body = await jsonBody<{ deviceId?: string; changes?: unknown[]; lastCursor?: unknown }>(request)
  if (!body.deviceId || !KEY_PATTERN.test(body.deviceId) || !Array.isArray(body.changes) || body.changes.length > MAX_PUSH_BATCH) {
    return respond(request, 400, { error: `同步批次无效（每批最多 ${MAX_PUSH_BATCH} 条）` })
  }
  let lastCursor: number | undefined
  if (body.lastCursor !== undefined) {
    if (typeof body.lastCursor !== 'number' || !Number.isSafeInteger(body.lastCursor) || body.lastCursor < 0) {
      return respond(request, 400, { error: '无效的本地游标' })
    }
    lastCursor = body.lastCursor
  }
  if (!body.changes.every(isValidChange)) return respond(request, 400, { error: '同步变更格式无效' })
  await ensureInitialized()
  return respond(request, 200, await pushChangeBatch(
    createStorageAdapter(context),
    body.deviceId,
    body.changes,
    lastCursor,
  ))
}

async function queryRecords(request: HttpRequest) {
  const body = await jsonBody<unknown>(request).catch((error: unknown) => {
    if (!(error instanceof SyntaxError)) throw error
  })
  const query = parseRecordQuery(body)
  if (!query) return respond(request, 400, { error: '检查记录查询条件无效' })
  await ensureInitialized()
  if (!recordIndex) {
    const { tables, blobs, credential } = storageClients()
    const indexName = process.env.SYNC_RECORD_INDEX_TABLE?.trim() || 'CJRecordIndex'
    if (indexName.toLowerCase() === tables.tableName.toLowerCase()) {
      throw new Error('The record index must use a separate table')
    }
    const index = new TableClient(`https://${blobs.accountName}.table.core.windows.net`, indexName, credential)
    const container = blobs.getContainerClient(process.env.SYNC_BLOB_CONTAINER?.trim() || 'carejournal')
    recordIndex = new RecordIndex(tables, index, partition, async (name) =>
      JSON.parse((await container.getBlobClient(name).downloadToBuffer()).toString('utf8')) as unknown)
  }
  const status = await recordIndex.catchUp()
  if (!status.ready) return respond(request, 202, status)
  return respond(request, 200, await recordIndex.query(query))
}

const webAssets = new Map([
  ['records', ['records.html', 'text/html; charset=utf-8']],
  ['records.css', ['records.css', 'text/css; charset=utf-8']],
  ['records.js', ['records.js', 'text/javascript; charset=utf-8']],
  ['openapi.yaml', ['openapi.yaml', 'application/yaml; charset=utf-8']],
  ['docs', ['docs.html', 'text/html; charset=utf-8']],
])

const browserAssets = new Map([
  ['html', 'text/html; charset=utf-8'], ['css', 'text/css; charset=utf-8'],
  ['js', 'text/javascript; charset=utf-8'], ['mjs', 'text/javascript; charset=utf-8'],
  ['json', 'application/json'], ['wasm', 'application/wasm'],
  ['svg', 'image/svg+xml'], ['png', 'image/png'], ['jpg', 'image/jpeg'],
  ['webp', 'image/webp'], ['ico', 'image/x-icon'],
  ['woff', 'font/woff'], ['woff2', 'font/woff2'], ['ttf', 'font/ttf'],
])

async function browserAsset(request: HttpRequest, path: string): Promise<HttpResponseInit> {
  const url = new URL(request.url)
  if (path === 'app' && !url.pathname.endsWith('/')) {
    return { status: 308, headers: { location: `${url.pathname}/${url.search}`, 'cache-control': 'no-store' } }
  }
  const file = path === 'app' ? 'index.html' : path.slice(4) || 'index.html'
  if (!file.split('/').every((part) => /^[\w@~+-][\w.@~+-]*$/.test(part))) {
    return respond(request, 404, { error: '未找到网页文件' })
  }
  let body: Uint8Array
  try {
    body = new Uint8Array(await readFile(new URL(`../../browser/${file}`, import.meta.url)))
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && ['ENOENT', 'EISDIR', 'ENOTDIR'].includes(String(error.code))) {
      return respond(request, 404, { error: '未找到网页文件' })
    }
    throw error
  }
  const contentType = browserAssets.get(file.split('.').at(-1) ?? '') ?? 'application/octet-stream'
  return {
    body,
    headers: {
      'content-type': contentType,
      'cache-control': file === 'index.html' || file === 'sw.js' || file.endsWith('/index.html')
        ? 'no-cache'
        : file.startsWith('assets/')
          ? 'public, max-age=31536000, immutable'
          : 'public, max-age=3600',
      'referrer-policy': 'no-referrer',
      'x-content-type-options': 'nosniff',
      'x-robots-tag': 'noindex, nofollow',
      ...(file === 'index.html' && {
        'content-security-policy': "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; connect-src 'self' https: http://localhost:* http://127.0.0.1:*; img-src 'self' blob: data:; worker-src 'self' blob:; frame-src 'self' blob:; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
      }),
    },
  }
}

async function handler(request: HttpRequest, context: InvocationContext): Promise<HttpResponseInit> {
  if (request.method === 'OPTIONS') return { status: 204, headers: corsHeaders(request) }
  const route = request.url.split('?')[0].replace(/\/+$/, '')
  const recordQuery = route.endsWith('/records/query') && request.method === 'POST'
  try {
    const path = request.params.path
    if (request.method === 'GET' && (path === 'app' || path?.startsWith('app/'))) return await browserAsset(request, path)
    const webAsset = request.method === 'GET' && webAssets.get(request.params.path)
    if (webAsset) {
      const [name, contentType] = webAsset
      const isDocs = name === 'docs.html'
      const isSpec = name === 'openapi.yaml'
      return {
        body: await readFile(new URL(`../../web/${name}`, import.meta.url), 'utf8'),
        headers: {
          ...(isSpec ? { 'access-control-allow-origin': '*' } : {}),
          'content-type': contentType,
          'cache-control': 'no-store',
          'content-security-policy': isDocs
            ? "default-src 'self'; script-src 'self' 'unsafe-inline' https://unpkg.com https://cdn.jsdelivr.net; style-src 'self' 'unsafe-inline' https://unpkg.com https://cdn.jsdelivr.net; img-src 'self' data: https://unpkg.com https://cdn.jsdelivr.net; connect-src 'self' https: http:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"
            : "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
          'referrer-policy': 'no-referrer',
          'x-content-type-options': 'nosniff',
          'x-robots-tag': 'noindex, nofollow',
        },
      }
    }
    if (route.endsWith('/health')) {
      return respond(request, 200, {
        status: 'ok',
        protocol: 1,
        serverTime: new Date().toISOString(),
        capabilities: SERVER_CAPABILITIES,
      })
    }
    if (route.endsWith('/login') && request.method === 'POST') return await login(request)
    if (route.endsWith('/shares/redeem') && request.method === 'POST') return await redeemShare(request)
    const auth = await authenticateRequest(request)
    if (!auth) return respond(request, 401, { error: '请先登录云同步服务器' })
    if (route.endsWith('/shares') && request.method === 'GET') {
      if (auth.role !== 'owner') return respond(request, 403, { error: '只读分享链接无权管理分享设置' })
      return await listShares(request)
    }
    if (route.endsWith('/shares') && request.method === 'POST') {
      if (auth.role !== 'owner') return respond(request, 403, { error: '只读分享链接无权创建新的分享链接' })
      return await createShare(request)
    }
    const revokeShareMatch = /\/shares\/([a-f0-9]{16})\/revoke$/.exec(route)
    if (revokeShareMatch && request.method === 'POST') {
      if (auth.role !== 'owner') return respond(request, 403, { error: '只读分享链接无权撤销分享' })
      return await revokeShare(request, revokeShareMatch[1])
    }
    if (route.endsWith('/sync/status') && request.method === 'GET') {
      await ensureInitialized()
      return await syncStatus(request)
    }
    if (route.endsWith('/sync/snapshot') && request.method === 'GET') {
      await ensureInitialized()
      return await snapshot(request)
    }
    if (route.endsWith('/sync') && request.method === 'GET') {
      await ensureInitialized()
      return await pull(request)
    }
    if (route.endsWith('/sync') && request.method === 'POST') {
      if (auth.role !== 'owner') return respond(request, 403, { error: '只读分享链接无权修改云端数据' })
      return await push(request, context)
    }
    if (recordQuery) return await queryRecords(request)
    if (route.endsWith('/blobs/download-urls') && request.method === 'POST') {
      await ensureInitialized()
      return await downloadBatchSas(request)
    }
    if (route.endsWith('/blobs/upload-batch') && request.method === 'POST') {
      if (auth.role !== 'owner') return respond(request, 403, { error: '只读分享链接无权上传云端附件' })
      await ensureInitialized()
      return await uploadBatchSas(request)
    }
    if (route.endsWith('/blobs/upload') && request.method === 'POST') {
      if (auth.role !== 'owner') return respond(request, 403, { error: '只读分享链接无权上传云端附件' })
      await ensureInitialized()
      return await uploadSas(request)
    }
    const downloadMatch = /\/blobs\/(sha256(?::|%3[Aa])[a-f0-9]{64})$/.exec(route)
    if (downloadMatch && request.method === 'GET') {
      await ensureInitialized()
      return await downloadSas(request, decodeURIComponent(downloadMatch[1]))
    }
    return respond(request, 404, { error: '未找到 API 路由' })
  } catch (error) {
    if (recordQuery) context.error('Cloud record query failed')
    else context.error('Cloud sync request failed', error)
    if (error instanceof RangeError) return respond(request, 413, { error: error.message })
    return respond(request, 500, { error: '云同步服务暂时不可用，请稍后重试' })
  }
}

app.http('api', {
  methods: ['GET', 'POST', 'OPTIONS'],
  authLevel: 'anonymous',
  route: 'v1/{*path}',
  handler,
})
