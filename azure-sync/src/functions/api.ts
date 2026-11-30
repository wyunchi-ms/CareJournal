import { createHash, createHmac, scryptSync, timingSafeEqual } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { app, type HttpRequest, type HttpResponseInit, type InvocationContext } from '@azure/functions'
import { TableClient, type TransactionAction } from '@azure/data-tables'
import { DefaultAzureCredential } from '@azure/identity'
import { BlobServiceClient, BlobSASPermissions, generateBlobSASQueryParameters, SASProtocol } from '@azure/storage-blob'
import { parseRecordQuery, RecordIndex } from '../recordIndex.js'

const partition = 'carejournal'
const kinds = new Set(['event', 'chemotherapyTemplate', 'record', 'pin', 'reimbursementPlan', 'asset'])
const keyPattern = /^[a-zA-Z0-9:_-]{1,220}$/
const maxJsonBytes = 2 * 1024 * 1024
const tokenHours = Math.max(1, Math.min(24 * 30, Number(process.env.SYNC_TOKEN_HOURS) || 12))
const failedLogins = new Map<string, { count: number; blockedUntil: number }>()

type SyncChange = {
  opId: string
  id: string
  kind: string
  updatedAt: string
  deletedAt?: string
  payload?: unknown
}

type JournalRow = {
  partitionKey: string
  rowKey: string
  seq: number
  opId: string
  kind: string
  id: string
  deleted: boolean
  updatedAt: string
  blobName?: string
  etag?: string
}

type CurrentRow = {
  partitionKey: string
  rowKey: string
  kind: string
  id: string
  seq: number
  deleted: boolean
  updatedAt: string
  blobName?: string
}

type ChangePointer = Omit<JournalRow, 'partitionKey' | 'rowKey' | 'opId' | 'etag'>

let credential: DefaultAzureCredential | undefined
let tables: TableClient | undefined
let blobs: BlobServiceClient | undefined
let recordIndex: RecordIndex | undefined
let initialized: Promise<void> | undefined
let delegationKey: Awaited<ReturnType<BlobServiceClient['getUserDelegationKey']>> | undefined
let delegationKeyExpiresAt = 0

function hash(value: string) {
  return createHash('sha256').update(value).digest('hex')
}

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

async function ensureInitialized() {
  if (!initialized) {
    initialized = (async () => {
      const { tables, blobs } = storageClients()
      await Promise.all([
        tables.createTable().catch((error: unknown) => {
          if (!isStatus(error, 409)) throw error
        }),
        blobs.getContainerClient(process.env.SYNC_BLOB_CONTAINER?.trim() || 'carejournal')
          .createIfNotExists(),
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

function isStatus(error: unknown, status: number) {
  return Boolean(error && typeof error === 'object' && 'statusCode' in error && error.statusCode === status)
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
  if (length > maxJsonBytes) throw new RangeError('Request body is too large')
  const body = await request.text()
  if (Buffer.byteLength(body) > maxJsonBytes) throw new RangeError('Request body is too large')
  return JSON.parse(body) as T
}

function configuredPasswordMatches(password: string) {
  const expected = configuration('SYNC_PASSWORD')
  const actualHash = scryptSync(password, configuration('SYNC_USERNAME'), 32)
  const expectedHash = scryptSync(expected, configuration('SYNC_USERNAME'), 32)
  return timingSafeEqual(actualHash, expectedHash)
}

function signToken(payload: { sub: string; exp: number }) {
  const encoded = Buffer.from(JSON.stringify(payload)).toString('base64url')
  const signature = createHmac('sha256', configuration('SYNC_JWT_SECRET')).update(encoded).digest('base64url')
  return `${encoded}.${signature}`
}

function verifyToken(request: HttpRequest) {
  const authorization = request.headers.get('authorization') ?? ''
  if (!authorization.startsWith('Bearer ')) return false
  const [encoded, suppliedSignature] = authorization.slice(7).split('.')
  if (!encoded || !suppliedSignature) return false
  const expected = createHmac('sha256', configuration('SYNC_JWT_SECRET')).update(encoded).digest()
  let actual: Buffer
  try {
    actual = Buffer.from(suppliedSignature, 'base64url')
  } catch {
    return false
  }
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) return false
  try {
    const payload = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as { sub?: string; exp?: number }
    return payload.sub === configuration('SYNC_USERNAME') && Number(payload.exp) > Date.now() / 1000
  } catch {
    return false
  }
}

function isValidChange(value: unknown): value is SyncChange {
  if (!value || typeof value !== 'object') return false
  const change = value as Partial<SyncChange>
  return typeof change.opId === 'string'
    && keyPattern.test(change.opId)
    && typeof change.id === 'string'
    && keyPattern.test(change.id)
    && typeof change.kind === 'string'
    && kinds.has(change.kind)
    && typeof change.updatedAt === 'string'
    && Number.isFinite(Date.parse(change.updatedAt))
    && (change.deletedAt === undefined || (typeof change.deletedAt === 'string' && Number.isFinite(Date.parse(change.deletedAt))))
    && (change.deletedAt !== undefined || (change.payload !== undefined && typeof change.payload === 'object'))
}

function entityBlobName(kind: string, id: string, digest: string) {
  return `entities/${kind}/${hash(id)}/${digest}.json`
}

async function storePayload(kind: string, id: string, payload: unknown) {
  const json = JSON.stringify(payload)
  if (Buffer.byteLength(json) > maxJsonBytes) throw new RangeError('A record exceeds the cloud sync size limit')
  const digest = hash(json)
  const blobName = entityBlobName(kind, id, digest)
  const { blobs } = storageClients()
  const container = blobs.getContainerClient(process.env.SYNC_BLOB_CONTAINER?.trim() || 'carejournal')
  const blob = container.getBlockBlobClient(blobName)
  await blob.uploadData(Buffer.from(json), {
    blobHTTPHeaders: { blobContentType: 'application/json; charset=utf-8' },
    conditions: { ifNoneMatch: '*' },
  }).catch((error: unknown) => {
    if (!isStatus(error, 412)) throw error
  })
  return blobName
}

async function appendChange(deviceId: string, change: SyncChange, context: InvocationContext) {
  const { tables } = storageClients()
  const opKey = `operation:${hash(`${deviceId}:${change.opId}`)}`
  const existing = await tables.getEntity<{ seq: number }>(partition, opKey).catch((error: unknown) => {
    if (isStatus(error, 404)) return undefined
    throw error
  })
  if (existing) return existing.seq

  const blobName = change.deletedAt ? undefined : await storePayload(change.kind, change.id, change.payload)
  const currentKey = `entity:${hash(`${change.kind}:${change.id}`)}`
  const current = await tables.getEntity<CurrentRow>(partition, currentKey).catch((error: unknown) => {
    if (isStatus(error, 404)) return undefined
    throw error
  })

  if (current
    && current.kind === change.kind
    && current.id === change.id
    && current.deleted === Boolean(change.deletedAt)
    && current.blobName === blobName) {
    const operation = { partitionKey: partition, rowKey: opKey, seq: current.seq }
    await tables.createEntity(operation).catch(async (error: unknown) => {
      if (!isStatus(error, 409)) throw error
    })
    return current.seq
  }

  for (let attempt = 0; attempt < 8; attempt += 1) {
    const head = await tables.getEntity<{ value: number }>(partition, 'head').catch((error: unknown) => {
      if (isStatus(error, 404)) return undefined
      throw error
    })
    const seq = (head?.value ?? 0) + 1
    const currentEntity: CurrentRow = {
      partitionKey: partition,
      rowKey: currentKey,
      kind: change.kind,
      id: change.id,
      seq,
      deleted: Boolean(change.deletedAt),
      updatedAt: change.deletedAt ?? change.updatedAt,
      ...(blobName ? { blobName } : {}),
    }
    const journalEntity: JournalRow = {
      partitionKey: partition,
      rowKey: `change:${String(seq).padStart(20, '0')}`,
      seq,
      opId: change.opId,
      kind: change.kind,
      id: change.id,
      deleted: Boolean(change.deletedAt),
      updatedAt: currentEntity.updatedAt,
      ...(blobName ? { blobName } : {}),
    }
    const actions: TransactionAction[] = [
      head
        ? ['update', { partitionKey: partition, rowKey: 'head', value: seq }, 'Replace', { etag: head.etag }]
        : ['create', { partitionKey: partition, rowKey: 'head', value: seq }],
      current
        ? ['upsert', currentEntity, 'Replace']
        : ['create', currentEntity],
      ['create', journalEntity],
      ['create', { partitionKey: partition, rowKey: opKey, seq }],
    ]
    try {
      await tables.submitTransaction(actions)
      context.log(`Committed cloud sync change ${seq}`)
      return seq
    } catch (error) {
      if (isStatus(error, 409) || isStatus(error, 412)) {
        const committed = await tables.getEntity<{ seq: number }>(partition, opKey).catch((lookupError: unknown) => {
          if (isStatus(lookupError, 404)) return undefined
          throw lookupError
        })
        if (committed) return committed.seq
        if (attempt < 7) continue
      }
      throw error
    }
  }
  throw new Error('Unable to allocate a sync sequence after concurrent updates')
}

async function createBlobSas(blobName: string, permissions: 'r' | 'cw') {
  const { blobs } = storageClients()
  const container = blobs.getContainerClient(process.env.SYNC_BLOB_CONTAINER?.trim() || 'carejournal')
  const blob = container.getBlockBlobClient(blobName)
  const now = new Date()
  if (!delegationKey || delegationKeyExpiresAt < now.getTime() + 5 * 60 * 1000) {
    delegationKeyExpiresAt = now.getTime() + 65 * 60 * 1000
    delegationKey = await blobs.getUserDelegationKey(
      new Date(now.getTime() - 5 * 60 * 1000),
      new Date(delegationKeyExpiresAt),
    )
  }
  const lifetime = permissions === 'cw' ? 60 : 10
  const sas = generateBlobSASQueryParameters({
    containerName: container.containerName,
    blobName,
    permissions: BlobSASPermissions.parse(permissions),
    startsOn: new Date(now.getTime() - 60 * 1000),
    expiresOn: new Date(now.getTime() + lifetime * 60 * 1000),
    protocol: SASProtocol.Https,
  }, delegationKey, blobs.accountName).toString()
  return `${blob.url}?${sas}`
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
  return respond(request, 200, {
    token: signToken({ sub: username, exp: Math.floor(now / 1000) + tokenHours * 3600 }),
    expiresIn: tokenHours * 3600,
  })
}

async function pull(request: HttpRequest) {
  const { tables } = storageClients()
  const cursorValue = Number(request.query.get('cursor') ?? 0)
  if (!Number.isSafeInteger(cursorValue) || cursorValue < 0) return respond(request, 400, { error: '无效的同步游标' })
  const limitValue = Number(request.query.get('limit') ?? 200)
  const limit = Number.isSafeInteger(limitValue) ? Math.min(500, Math.max(1, limitValue)) : 200
  const entries = tables.listEntities<JournalRow>({
    queryOptions: {
      filter: `PartitionKey eq '${partition}' and RowKey ge 'change:${String(cursorValue + 1).padStart(20, '0')}'`,
    },
  })
  const changes: Array<ChangePointer & { payloadUrl?: string }> = []
  for await (const entity of entries) {
    if (!entity.rowKey?.startsWith('change:')) continue
    const change: JournalRow = {
      partitionKey: entity.partitionKey,
      rowKey: entity.rowKey,
      seq: Number(entity.seq),
      opId: String(entity.opId),
      kind: String(entity.kind),
      id: String(entity.id),
      deleted: Boolean(entity.deleted),
      updatedAt: String(entity.updatedAt),
      ...(typeof entity.blobName === 'string' ? { blobName: entity.blobName } : {}),
    }
    const pointer: ChangePointer = {
      seq: change.seq,
      kind: change.kind,
      id: change.id,
      deleted: change.deleted,
      updatedAt: change.updatedAt,
      ...(change.blobName ? { blobName: change.blobName } : {}),
    }
    changes.push({
      ...pointer,
      ...(change.blobName ? { payloadUrl: await createBlobSas(change.blobName, 'r') } : {}),
    })
    if (changes.length >= limit) break
  }
  const head = await tables.getEntity<{ value: number }>(partition, 'head').catch((error: unknown) => {
    if (isStatus(error, 404)) return undefined
    throw error
  })
  return respond(request, 200, { changes, serverCursor: head?.value ?? 0, hasMore: changes.length === limit })
}

async function uploadSas(request: HttpRequest) {
  const body = await jsonBody<{ assetId?: string; mimeType?: string }>(request)
  const assetId = body.assetId ?? ''
  const mimeType = body.mimeType ?? ''
  const match = /^sha256:([a-f0-9]{64})$/.exec(assetId)
  if (!match || !/^[a-zA-Z0-9.+-]{1,127}\/[a-zA-Z0-9.+-]{1,127}$/.test(mimeType)) {
    return respond(request, 400, { error: '无效的素材标识或 MIME 类型' })
  }
  const blobName = `assets/${match[1]}`
  return respond(request, 200, { url: await createBlobSas(blobName, 'cw'), blobName })
}

async function downloadSas(request: HttpRequest, assetId: string) {
  const match = /^sha256:([a-f0-9]{64})$/.exec(assetId)
  if (!match) return respond(request, 400, { error: '无效的素材标识' })
  const blobName = `assets/${match[1]}`
  const { blobs } = storageClients()
  const container = blobs.getContainerClient(process.env.SYNC_BLOB_CONTAINER?.trim() || 'carejournal')
  if (!await container.getBlockBlobClient(blobName).exists()) {
    return respond(request, 404, { error: '云端素材不存在' })
  }
  return respond(request, 200, { url: await createBlobSas(blobName, 'r') })
}

async function push(request: HttpRequest, context: InvocationContext) {
  const body = await jsonBody<{ deviceId?: string; changes?: unknown[] }>(request)
  if (!body.deviceId || !keyPattern.test(body.deviceId) || !Array.isArray(body.changes) || body.changes.length > 100) {
    return respond(request, 400, { error: '同步批次无效（每批最多 100 条）' })
  }
  if (!body.changes.every(isValidChange)) return respond(request, 400, { error: '同步变更格式无效' })
  await ensureInitialized()
  const committed: Array<{ opId: string; seq: number }> = []
  for (const change of body.changes) {
    committed.push({ opId: change.opId, seq: await appendChange(body.deviceId, change, context) })
  }
  return respond(request, 200, { committed })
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
      'cache-control': file === 'index.html' || file === 'sw.js' ? 'no-cache' : file.startsWith('assets/') ? 'public, max-age=31536000, immutable' : 'public, max-age=3600',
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
      return {
        body: await readFile(new URL(`../../web/${name}`, import.meta.url), 'utf8'),
        headers: {
          'content-type': contentType,
          'cache-control': 'no-store',
          'content-security-policy': "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
          'referrer-policy': 'no-referrer',
          'x-content-type-options': 'nosniff',
          'x-robots-tag': 'noindex, nofollow',
        },
      }
    }
    if (route.endsWith('/health')) return respond(request, 200, { status: 'ok', protocol: 1 })
    if (route.endsWith('/login') && request.method === 'POST') return await login(request)
    if (!verifyToken(request)) return respond(request, 401, { error: '请先登录云同步服务器' })
    if (route.endsWith('/sync') && request.method === 'GET') {
      await ensureInitialized()
      return await pull(request)
    }
    if (route.endsWith('/sync') && request.method === 'POST') return await push(request, context)
    if (recordQuery) return await queryRecords(request)
    if (route.endsWith('/blobs/upload') && request.method === 'POST') {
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
