import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import type { TableClient, TransactionAction } from '@azure/data-tables'

export const SYNC_KINDS = new Set(['event', 'chemotherapyTemplate', 'record', 'pin', 'reimbursementPlan', 'asset', 'mriModel'])
export const KEY_PATTERN = /^[a-zA-Z0-9:_-]{1,220}$/
export const ASSET_ID_PATTERN = /^sha256:([a-f0-9]{64})$/
export const MIME_TYPE_PATTERN = /^[a-zA-Z0-9.+-]{1,127}\/[a-zA-Z0-9.+-]{1,127}$/
export const SNAPSHOT_CURSOR_PATTERN = /^entity:[a-f0-9]{64}$/
export const SHARE_ID_PATTERN = /^[a-f0-9]{16}$/
export const SHARE_CODE_PATTERN = /^cjsh1\.([a-f0-9]{16})\.([A-Za-z0-9_-]{24,128})$/
export const MIN_SHARE_DAYS = 1
export const MAX_SHARE_DAYS = 365
export const MAX_SHARE_LABEL_LENGTH = 80
export const MAX_JSON_BYTES = 2 * 1024 * 1024
export const INLINE_PAYLOAD_MAX_BYTES = 64 * 1024
export const INLINE_BATCH_MAX_BYTES = 1536 * 1024
export const MAX_PUSH_BATCH = 100
export const MAX_TX_CHANGES = 25
export const MAX_BATCH_DOWNLOAD_ASSETS = 250
export const MAX_BATCH_UPLOAD_ASSETS = 100
export const READ_SAS_LIFETIME_MINUTES = 60
export const WRITE_SAS_LIFETIME_MINUTES = 60

export const SERVER_CAPABILITIES = {
  inlinePayload: true,
  compactPull: true,
  snapshot: true,
  syncStatus: true,
  batchBlobDownload: true,
  batchBlobUpload: true,
  blobDedup: true,
  pushServerCursor: true,
  transferDescriptor: true,
  mriModels: true,
  shareLinks: true,
} as const

export type TransferAuthMode = 'none' | 'bearer'
export type BlobUploadMode = 'put' | 'azure-block'

export type ReadTarget = {
  url: string
  expiresAt: string
  headers?: Record<string, string>
  auth?: TransferAuthMode
}

export type WriteTarget = {
  url: string
  expiresAt: string
  uploadMode?: BlobUploadMode
  method?: 'PUT' | 'POST'
  headers?: Record<string, string>
  auth?: TransferAuthMode
}

export type SyncChange = {
  opId: string
  id: string
  kind: string
  updatedAt: string
  deletedAt?: string
  payload?: unknown
}

export type JournalRow = {
  partitionKey: string
  rowKey: string
  seq: number
  opId: string
  deviceId?: string
  kind: string
  id: string
  deleted: boolean
  updatedAt: string
  blobName?: string
  etag?: string
}

export type CurrentRow = {
  partitionKey: string
  rowKey: string
  kind: string
  id: string
  seq: number
  deleted: boolean
  updatedAt: string
  blobName?: string
}

export type ChangePointer = {
  seq: number
  kind: string
  id: string
  deleted: boolean
  updatedAt: string
  blobName?: string
  payload?: unknown
  payloadUrl?: string
  payloadHeaders?: Record<string, string>
  payloadAuth?: TransferAuthMode
}

export type BlobReadResult = {
  text: string
  byteLength: number
}

export type SyncTableAdapter = Pick<TableClient, 'getEntity' | 'listEntities' | 'createEntity' | 'submitTransaction'>

export type SyncStorageAdapter = {
  tables: SyncTableAdapter
  partition: string
  storePayload: (kind: string, id: string, payload: unknown) => Promise<string>
  readPayload: (blobName: string) => Promise<BlobReadResult | undefined>
  createReadUrl: (blobName: string) => Promise<ReadTarget>
  createWriteUrl: (blobName: string) => Promise<WriteTarget>
  blobExists: (blobName: string) => Promise<boolean>
  blobProperties: (blobName: string) => Promise<{ size?: number; mimeType?: string } | undefined>
  log?: (message: string) => void
}

export function sha256Hex(value: string) {
  return createHash('sha256').update(value).digest('hex')
}

export function entityBlobName(kind: string, id: string, digest: string) {
  return `entities/${kind}/${sha256Hex(id)}/${digest}.json`
}

export function isStatus(error: unknown, status: number) {
  return Boolean(error && typeof error === 'object' && 'statusCode' in error && error.statusCode === status)
}

export function isValidChange(value: unknown): value is SyncChange {
  if (!value || typeof value !== 'object') return false
  const change = value as Partial<SyncChange>
  return typeof change.opId === 'string'
    && KEY_PATTERN.test(change.opId)
    && typeof change.id === 'string'
    && KEY_PATTERN.test(change.id)
    && typeof change.kind === 'string'
    && SYNC_KINDS.has(change.kind)
    && typeof change.updatedAt === 'string'
    && Number.isFinite(Date.parse(change.updatedAt))
    && (change.deletedAt === undefined || (typeof change.deletedAt === 'string' && Number.isFinite(Date.parse(change.deletedAt))))
    && (change.deletedAt !== undefined || (change.payload !== undefined && typeof change.payload === 'object'))
}

export async function mapConcurrent<T, R>(items: readonly T[], concurrency: number, fn: (item: T, index: number) => Promise<R>): Promise<R[]> {
  if (!items.length) return []
  const results = new Array<R>(items.length)
  let next = 0
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (next < items.length) {
      const index = next++
      results[index] = await fn(items[index], index)
    }
  }))
  return results
}

async function getEntityOrUndefined<T extends object>(tables: SyncTableAdapter, partition: string, rowKey: string) {
  try {
    return await tables.getEntity<T>(partition, rowKey)
  } catch (error) {
    if (isStatus(error, 404)) return undefined
    throw error
  }
}

export async function getSyncStatus(storage: SyncStorageAdapter, cursor: number) {
  const head = await getEntityOrUndefined<{ value: number }>(storage.tables, storage.partition, 'head')
  const serverCursor = Number(head?.value ?? 0)
  return {
    serverCursor,
    hasChanges: serverCursor > cursor,
    behindCount: Math.max(0, serverCursor - cursor),
  }
}

async function hydratePointers(
  storage: SyncStorageAdapter,
  rows: Array<{ seq: number; kind: string; id: string; deleted: boolean; updatedAt: string; blobName?: string }>,
  includePayload: boolean,
): Promise<ChangePointer[]> {
  if (!includePayload) {
    return mapConcurrent(rows, 16, async (row) => {
      const pointer: ChangePointer = {
        seq: row.seq,
        kind: row.kind,
        id: row.id,
        deleted: row.deleted,
        updatedAt: row.updatedAt,
        ...(row.blobName ? { blobName: row.blobName } : {}),
      }
      if (!row.deleted && row.blobName) {
        const signed = await storage.createReadUrl(row.blobName)
        pointer.payloadUrl = signed.url
        if (signed.headers) pointer.payloadHeaders = signed.headers
        if (signed.auth) pointer.payloadAuth = signed.auth
      }
      return pointer
    })
  }

  const blobResults = await mapConcurrent(rows, 16, async (row) => {
    if (row.deleted || !row.blobName) return undefined
    try {
      return await storage.readPayload(row.blobName)
    } catch {
      return undefined
    }
  })

  let inlineBytes = 0
  return mapConcurrent(rows, 16, async (row, index) => {
    const pointer: ChangePointer = {
      seq: row.seq,
      kind: row.kind,
      id: row.id,
      deleted: row.deleted,
      updatedAt: row.updatedAt,
      ...(row.blobName ? { blobName: row.blobName } : {}),
    }
    if (row.deleted || !row.blobName) return pointer
    const blob = blobResults[index]
    if (blob && blob.byteLength <= INLINE_PAYLOAD_MAX_BYTES && inlineBytes + blob.byteLength <= INLINE_BATCH_MAX_BYTES) {
      try {
        pointer.payload = JSON.parse(blob.text) as unknown
        inlineBytes += blob.byteLength
        return pointer
      } catch {
        // Fall through to payloadUrl if JSON parsing fails unexpectedly.
      }
    }
    const signed = await storage.createReadUrl(row.blobName)
    pointer.payloadUrl = signed.url
    if (signed.headers) pointer.payloadHeaders = signed.headers
    if (signed.auth) pointer.payloadAuth = signed.auth
    return pointer
  })
}

export async function pullJournalChanges(
  storage: SyncStorageAdapter,
  options: {
    cursor: number
    limit: number
    includePayload: boolean
    compact: boolean
    excludeDeviceId?: string
  },
) {
  const { tables, partition } = storage
  const { cursor, limit, includePayload, compact, excludeDeviceId } = options
  const startKey = `change:${String(cursor + 1).padStart(20, '0')}`
  const entries = tables.listEntities<JournalRow>({
    queryOptions: {
      filter: `PartitionKey eq '${partition}' and RowKey ge '${startKey}' and RowKey lt 'change;'`,
    },
  })

  const maxRawScan = compact || excludeDeviceId ? Math.max(limit * 4, 400) : limit
  const collected: JournalRow[] = []
  let rawScanned = 0
  let lastSeq = cursor
  let hasMore = false

  for await (const entity of entries) {
    if (!entity.rowKey?.startsWith('change:')) continue
    const row: JournalRow = {
      partitionKey: entity.partitionKey,
      rowKey: entity.rowKey,
      seq: Number(entity.seq),
      opId: String(entity.opId),
      ...(typeof entity.deviceId === 'string' && entity.deviceId ? { deviceId: entity.deviceId } : {}),
      kind: String(entity.kind),
      id: String(entity.id),
      deleted: Boolean(entity.deleted),
      updatedAt: String(entity.updatedAt),
      ...(typeof entity.blobName === 'string' ? { blobName: entity.blobName } : {}),
    }

    const excluded = Boolean(excludeDeviceId && row.deviceId === excludeDeviceId)
    if (!excluded && collected.length >= limit) {
      hasMore = true
      break
    }
    if (rawScanned >= maxRawScan) {
      hasMore = true
      break
    }

    rawScanned += 1
    lastSeq = Math.max(lastSeq, row.seq)
    if (!excluded) collected.push(row)
  }

  let effective = collected
  if (compact && collected.length > 1) {
    const latest = new Map<string, JournalRow>()
    for (const row of collected) {
      latest.set(`${row.kind}:${row.id}`, row)
    }
    effective = [...latest.values()].sort((a, b) => a.seq - b.seq)
  }

  const [changes, head] = await Promise.all([
    hydratePointers(storage, effective, includePayload),
    getEntityOrUndefined<{ value: number }>(tables, partition, 'head'),
  ])

  const serverCursor = Number(head?.value ?? 0)
  return {
    changes,
    serverCursor,
    lastSeq: hasMore ? lastSeq : Math.max(lastSeq, serverCursor),
    hasMore,
  }
}

export async function pullSnapshotPage(
  storage: SyncStorageAdapter,
  options: {
    cursorToken?: string
    limit: number
    includePayload: boolean
    includeDeleted: boolean
    kinds?: Set<string>
  },
) {
  const { tables, partition } = storage
  const { cursorToken, limit, includePayload, includeDeleted, kinds } = options

  // Capture journal head BEFORE scanning so callers can safely catch any concurrent writes afterward.
  const beforeHead = await getEntityOrUndefined<{ value: number }>(tables, partition, 'head')
  const serverCursor = Number(beforeHead?.value ?? 0)

  const filters = [
    `PartitionKey eq '${partition}'`,
    `RowKey ge 'entity:'`,
    `RowKey lt 'entity;'`,
  ]
  if (cursorToken) filters.push(`RowKey gt '${cursorToken}'`)

  const entries = tables.listEntities<CurrentRow>({
    queryOptions: { filter: filters.join(' and ') },
  })

  const matched: Array<CurrentRow & { rowKey: string }> = []
  let hasMore = false
  let totalItems = 0
  for await (const entity of entries) {
    if (!entity.rowKey?.startsWith('entity:')) continue
    const deleted = Boolean(entity.deleted)
    if (!includeDeleted && deleted) continue
    const kind = String(entity.kind)
    if (kinds && !kinds.has(kind)) continue
    totalItems += 1
    if (matched.length >= limit) {
      hasMore = true
      if (cursorToken) break
      continue
    }
    matched.push({
      partitionKey: entity.partitionKey,
      rowKey: entity.rowKey,
      kind,
      id: String(entity.id),
      seq: Number(entity.seq),
      deleted,
      updatedAt: String(entity.updatedAt),
      ...(typeof entity.blobName === 'string' ? { blobName: entity.blobName } : {}),
    })
  }

  const [items, afterHead] = await Promise.all([
    hydratePointers(storage, matched, includePayload),
    getEntityOrUndefined<{ value: number }>(tables, partition, 'head'),
  ])

  const headCursor = Number(afterHead?.value ?? serverCursor)
  const nextCursor = hasMore ? matched.at(-1)?.rowKey ?? null : null
  return {
    items,
    serverCursor,
    headCursor,
    ...(!cursorToken ? { totalItems } : {}),
    hasMore,
    nextCursor,
  }
}

export async function pushChangeBatch(
  storage: SyncStorageAdapter,
  deviceId: string,
  changes: SyncChange[],
  lastCursor?: number,
) {
  const { tables, partition } = storage
  if (changes.length === 0) {
    const head = await getEntityOrUndefined<{ value: number }>(tables, partition, 'head')
    const serverCursor = Number(head?.value ?? 0)
    return {
      committed: [] as Array<{ opId: string; seq: number }>,
      serverCursor,
      ...(lastCursor !== undefined ? { hasRemoteChanges: serverCursor > lastCursor } : {}),
    }
  }

  const opKeys = changes.map((change) => `operation:${sha256Hex(`${deviceId}:${change.opId}`)}`)
  const entityKeys = changes.map((change) => `entity:${sha256Hex(`${change.kind}:${change.id}`)}`)

  const uniqueOpKeys = [...new Set(opKeys)]
  const existingOps = new Map<string, number>()
  await mapConcurrent(uniqueOpKeys, 16, async (opKey) => {
    const existing = await getEntityOrUndefined<{ seq: number }>(tables, partition, opKey)
    if (existing) existingOps.set(opKey, Number(existing.seq))
  })

  // Upload payloads in parallel only for changes not already committed.
  const blobNames = new Array<string | undefined>(changes.length)
  const pendingUploadIndices = changes
    .map((change, index) => ({ change, index }))
    .filter(({ change, index }) => !change.deletedAt && !existingOps.has(opKeys[index]))

  await mapConcurrent(pendingUploadIndices, 12, async ({ change, index }) => {
    blobNames[index] = await storage.storePayload(change.kind, change.id, change.payload)
  })

  // Load current pointers in parallel for unique candidate entities.
  const uniqueEntityKeys = [...new Set(
    changes
      .map((_, index) => entityKeys[index])
      .filter((_, index) => !existingOps.has(opKeys[index])),
  )]
  const currentMap = new Map<string, CurrentRow | undefined>()
  await mapConcurrent(uniqueEntityKeys, 16, async (entityKey) => {
    currentMap.set(entityKey, await getEntityOrUndefined<CurrentRow>(tables, partition, entityKey))
  })

  const committed = new Array<{ opId: string; seq: number }>(changes.length)
  const allocatedSeqs: number[] = []
  let latestHead: number | undefined
  let sawConcurrentRetry = false

  type PendingMutation = {
    index: number
    change: SyncChange
    opKey: string
    entityKey: string
    blobName?: string
  }

  async function flushChunk(chunk: PendingMutation[]) {
    if (!chunk.length) return
    for (let attempt = 0; attempt < 8; attempt += 1) {
      // On retry, filter out any ops that already landed via a concurrent request.
      const remaining: PendingMutation[] = []
      for (const item of chunk) {
        if (attempt > 0) {
          const already = await getEntityOrUndefined<{ seq: number }>(tables, partition, item.opKey)
          if (already) {
            const seq = Number(already.seq)
            existingOps.set(item.opKey, seq)
            committed[item.index] = { opId: item.change.opId, seq }
            sawConcurrentRetry = true
            continue
          }
        }
        remaining.push(item)
      }
      if (!remaining.length) return

      const head = await getEntityOrUndefined<{ value: number }>(tables, partition, 'head')
      const baseSeq = Number(head?.value ?? 0)
      const finalSeq = baseSeq + remaining.length
      const actions: TransactionAction[] = [
        head
          ? ['update', { partitionKey: partition, rowKey: 'head', value: finalSeq }, 'Replace', { etag: head.etag }]
          : ['create', { partitionKey: partition, rowKey: 'head', value: finalSeq }],
      ]

      const planned: Array<{ item: PendingMutation; seq: number; currentEntity: CurrentRow }> = []
      for (let offset = 0; offset < remaining.length; offset += 1) {
        const item = remaining[offset]
        const seq = baseSeq + offset + 1
        const updatedAt = item.change.deletedAt ?? item.change.updatedAt
        const currentEntity: CurrentRow = {
          partitionKey: partition,
          rowKey: item.entityKey,
          kind: item.change.kind,
          id: item.change.id,
          seq,
          deleted: Boolean(item.change.deletedAt),
          updatedAt,
          ...(item.blobName ? { blobName: item.blobName } : {}),
        }
        const journalEntity: JournalRow = {
          partitionKey: partition,
          rowKey: `change:${String(seq).padStart(20, '0')}`,
          seq,
          opId: item.change.opId,
          deviceId,
          kind: item.change.kind,
          id: item.change.id,
          deleted: Boolean(item.change.deletedAt),
          updatedAt,
          ...(item.blobName ? { blobName: item.blobName } : {}),
        }
        actions.push(
          ['upsert', currentEntity, 'Replace'],
          ['create', journalEntity],
          ['create', { partitionKey: partition, rowKey: item.opKey, seq }],
        )
        planned.push({ item, seq, currentEntity })
      }

      try {
        await tables.submitTransaction(actions)
        for (const { item, seq, currentEntity } of planned) {
          existingOps.set(item.opKey, seq)
          currentMap.set(item.entityKey, currentEntity)
          committed[item.index] = { opId: item.change.opId, seq }
          allocatedSeqs.push(seq)
        }
        latestHead = finalSeq
        storage.log?.(`Committed cloud sync batch ${baseSeq + 1}..${finalSeq} (${planned.length} changes)`)
        return
      } catch (error) {
        if ((isStatus(error, 409) || isStatus(error, 412)) && attempt < 7) continue
        throw error
      }
    }
    throw new Error('Unable to allocate a sync sequence after concurrent updates')
  }

  let chunk: PendingMutation[] = []
  let chunkEntityKeys = new Set<string>()
  let chunkOpKeys = new Set<string>()

  for (let index = 0; index < changes.length; index += 1) {
    const change = changes[index]
    const opKey = opKeys[index]
    const entityKey = entityKeys[index]
    const blobName = blobNames[index]

    const existingSeq = existingOps.get(opKey)
    if (existingSeq !== undefined) {
      committed[index] = { opId: change.opId, seq: existingSeq }
      continue
    }

    if (chunkEntityKeys.has(entityKey) || chunkOpKeys.has(opKey) || chunk.length >= MAX_TX_CHANGES) {
      await flushChunk(chunk)
      chunk = []
      chunkEntityKeys = new Set()
      chunkOpKeys = new Set()
    }

    const recheckedSeq = existingOps.get(opKey)
    if (recheckedSeq !== undefined) {
      committed[index] = { opId: change.opId, seq: recheckedSeq }
      continue
    }

    const current = currentMap.get(entityKey)
    if (current
      && current.kind === change.kind
      && current.id === change.id
      && current.deleted === Boolean(change.deletedAt)
      && current.blobName === blobName) {
      await tables.createEntity({ partitionKey: partition, rowKey: opKey, seq: current.seq }).catch((error: unknown) => {
        if (!isStatus(error, 409)) throw error
      })
      existingOps.set(opKey, Number(current.seq))
      committed[index] = { opId: change.opId, seq: Number(current.seq) }
      continue
    }

    chunk.push({ index, change, opKey, entityKey, blobName })
    chunkEntityKeys.add(entityKey)
    chunkOpKeys.add(opKey)
  }

  await flushChunk(chunk)

  if (latestHead === undefined || sawConcurrentRetry) {
    const head = await getEntityOrUndefined<{ value: number }>(tables, partition, 'head')
    latestHead = Math.max(latestHead ?? 0, Number(head?.value ?? 0))
  }

  let hasRemoteChanges: boolean | undefined
  if (lastCursor !== undefined) {
    if (allocatedSeqs.length === 0) {
      hasRemoteChanges = latestHead > lastCursor
    } else {
      const minAlloc = Math.min(...allocatedSeqs)
      const maxAlloc = Math.max(...allocatedSeqs)
      hasRemoteChanges = !(
        minAlloc === lastCursor + 1
        && maxAlloc === latestHead
        && allocatedSeqs.length === latestHead - lastCursor
      )
    }
  }

  return {
    committed,
    serverCursor: latestHead,
    ...(hasRemoteChanges !== undefined ? { hasRemoteChanges } : {}),
  }
}

export async function prepareBatchDownloadUrls(
  storage: SyncStorageAdapter,
  assetIds: string[],
  checkExists: boolean,
) {
  const uniqueIds = [...new Set(assetIds)]
  const urls: Record<string, ReadTarget & { size?: number; mimeType?: string }> = {}
  const missing: string[] = []

  await mapConcurrent(uniqueIds, 16, async (assetId) => {
    const match = ASSET_ID_PATTERN.exec(assetId)
    if (!match) return
    const blobName = `assets/${match[1]}`
    if (checkExists) {
      const props = await storage.blobProperties(blobName)
      if (!props) {
        missing.push(assetId)
        return
      }
      const signed = await storage.createReadUrl(blobName)
      urls[assetId] = {
        ...signed,
        ...(props.size !== undefined ? { size: props.size } : {}),
        ...(props.mimeType ? { mimeType: props.mimeType } : {}),
      }
      return
    }
    urls[assetId] = await storage.createReadUrl(blobName)
  })

  return { urls, missing }
}

export async function prepareBatchUploadUrls(
  storage: SyncStorageAdapter,
  assets: Array<{ assetId: string; mimeType: string }>,
) {
  const unique = new Map<string, string>()
  for (const asset of assets) {
    if (!unique.has(asset.assetId)) unique.set(asset.assetId, asset.mimeType)
  }

  const items: Record<string, ({ exists: true; blobName: string } | ({ exists: false; blobName: string } & WriteTarget))> = {}
  await mapConcurrent([...unique.keys()], 16, async (assetId) => {
    const match = ASSET_ID_PATTERN.exec(assetId)
    if (!match) return
    const blobName = `assets/${match[1]}`
    const exists = await storage.blobExists(blobName)
    if (exists) {
      items[assetId] = { exists: true, blobName }
      return
    }
    const signed = await storage.createWriteUrl(blobName)
    items[assetId] = { exists: false, blobName, ...signed }
  })

  return { items }
}

export type ShareLinkStatus = 'active' | 'expired' | 'revoked'

export type ShareRow = {
  partitionKey: string
  rowKey: string
  id: string
  secretHash: string
  label: string
  createdAt: string
  expiresAt: string
  revokedAt?: string
  etag?: string
}

export type ShareLinkSummary = {
  id: string
  label: string
  createdAt: string
  expiresAt: string
  revokedAt?: string
  status: ShareLinkStatus
}

export type ShareVerifyResult =
  | { status: 'valid'; share: { id: string; label: string; createdAt: string; expiresAt: string } }
  | { status: 'expired' }
  | { status: 'revoked' }
  | { status: 'invalid' }

export async function createShareLink(storage: SyncStorageAdapter, days: number, label = '') {
  const id = randomBytes(8).toString('hex')
  const secret = randomBytes(24).toString('base64url')
  const secretHash = sha256Hex(secret)
  const now = Date.now()
  const createdAt = new Date(now).toISOString()
  const expiresAt = new Date(now + days * 24 * 60 * 60 * 1000).toISOString()
  const cleanLabel = label.trim().slice(0, MAX_SHARE_LABEL_LENGTH)
  const row: ShareRow = {
    partitionKey: storage.partition,
    rowKey: `share:${id}`,
    id,
    secretHash,
    label: cleanLabel,
    createdAt,
    expiresAt,
  }
  await storage.tables.createEntity(row)
  return {
    id,
    label: cleanLabel,
    days,
    createdAt,
    expiresAt,
    shareCode: `cjsh1.${id}.${secret}`,
  }
}

export async function listShareLinks(storage: SyncStorageAdapter): Promise<ShareLinkSummary[]> {
  const now = Date.now()
  const entries = storage.tables.listEntities<ShareRow>({
    queryOptions: {
      filter: `PartitionKey eq '${storage.partition}' and RowKey ge 'share:' and RowKey lt 'share;'`,
    },
  })
  const result: ShareLinkSummary[] = []
  for await (const entity of entries) {
    if (!entity.rowKey?.startsWith('share:')) continue
    const id = String(entity.id ?? entity.rowKey.slice(6))
    const label = String(entity.label ?? '')
    const createdAt = String(entity.createdAt ?? '')
    const expiresAt = String(entity.expiresAt ?? '')
    const revokedAt = typeof entity.revokedAt === 'string' && entity.revokedAt ? entity.revokedAt : undefined
    const status: ShareLinkStatus = revokedAt
      ? 'revoked'
      : Date.parse(expiresAt) <= now
        ? 'expired'
        : 'active'
    result.push({
      id,
      label,
      createdAt,
      expiresAt,
      ...(revokedAt ? { revokedAt } : {}),
      status,
    })
  }
  result.sort((a, b) => b.createdAt.localeCompare(a.createdAt))
  return result.slice(0, 200)
}

export async function revokeShareLink(storage: SyncStorageAdapter, id: string): Promise<{ id: string; revokedAt: string } | undefined> {
  if (!SHARE_ID_PATTERN.test(id)) return undefined
  const rowKey = `share:${id}`
  const existing = await getEntityOrUndefined<ShareRow>(storage.tables, storage.partition, rowKey)
  if (!existing) return undefined
  const existingRevoked = typeof existing.revokedAt === 'string' && existing.revokedAt ? existing.revokedAt : undefined
  if (existingRevoked) return { id, revokedAt: existingRevoked }
  const revokedAt = new Date().toISOString()
  const updated: ShareRow = {
    partitionKey: storage.partition,
    rowKey,
    id: String(existing.id ?? id),
    secretHash: String(existing.secretHash),
    label: String(existing.label ?? ''),
    createdAt: String(existing.createdAt),
    expiresAt: String(existing.expiresAt),
    revokedAt,
  }
  await storage.tables.submitTransaction([
    ['update', updated, 'Replace', { etag: existing.etag }],
  ])
  return { id, revokedAt }
}

export async function verifyShareCode(storage: SyncStorageAdapter, shareCode: string): Promise<ShareVerifyResult> {
  const match = SHARE_CODE_PATTERN.exec(shareCode.trim())
  if (!match) return { status: 'invalid' }
  const [, id, secret] = match
  const row = await getEntityOrUndefined<ShareRow>(storage.tables, storage.partition, `share:${id}`)
  if (!row || typeof row.secretHash !== 'string') return { status: 'invalid' }
  const actualHash = Buffer.from(sha256Hex(secret), 'hex')
  const expectedHash = Buffer.from(row.secretHash, 'hex')
  if (actualHash.length !== expectedHash.length || !timingSafeEqual(actualHash, expectedHash)) {
    return { status: 'invalid' }
  }
  if (typeof row.revokedAt === 'string' && row.revokedAt) return { status: 'revoked' }
  if (Date.parse(String(row.expiresAt)) <= Date.now()) return { status: 'expired' }
  return {
    status: 'valid',
    share: {
      id: String(row.id ?? id),
      label: String(row.label ?? ''),
      createdAt: String(row.createdAt),
      expiresAt: String(row.expiresAt),
    },
  }
}

export async function isShareActive(storage: SyncStorageAdapter, id: string): Promise<boolean> {
  if (!SHARE_ID_PATTERN.test(id)) return false
  const row = await getEntityOrUndefined<ShareRow>(storage.tables, storage.partition, `share:${id}`)
  if (!row || (typeof row.revokedAt === 'string' && row.revokedAt)) return false
  return Date.parse(String(row.expiresAt)) > Date.now()
}
