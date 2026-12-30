import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { createWriteStream, mkdirSync } from 'node:fs'
import { mkdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { Readable } from 'node:stream'
import { matchesKeyword, projectRecord, reverseDate, type RecordIndexRow, type RecordQuery, type RecordSummary } from './recordQuery.js'

export const SYNC_KINDS = new Set(['event', 'chemotherapyTemplate', 'record', 'pin', 'reimbursementPlan', 'asset', 'mriModel'])
export const KEY_PATTERN = /^[a-zA-Z0-9:_-]{1,220}$/
export const SHA256_PATTERN = /^[a-f0-9]{64}$/
export const ASSET_ID_PATTERN = /^sha256:([a-f0-9]{64})$/
export const MIME_TYPE_PATTERN = /^[a-zA-Z0-9.+-]{1,127}\/[a-zA-Z0-9.+-]{1,127}$/
export const SNAPSHOT_CURSOR_PATTERN = /^entity:[a-f0-9]{64}$/
export const ENTITY_BLOB_PATTERN = /^entities\/(event|chemotherapyTemplate|record|pin|reimbursementPlan|asset|mriModel)\/([a-f0-9]{64})\/([a-f0-9]{64})\.json$/

export const INLINE_PAYLOAD_MAX_BYTES = 64 * 1024
export const INLINE_BATCH_MAX_BYTES = 1536 * 1024
export const MAX_PUSH_BATCH = 100
export const MAX_BATCH_DOWNLOAD_ASSETS = 250
export const MAX_BATCH_UPLOAD_ASSETS = 100
export const SHARE_ID_PATTERN = /^[a-f0-9]{16}$/
export const SHARE_CODE_PATTERN = /^cjsh1\.([a-f0-9]{16})\.([A-Za-z0-9_-]{24,128})$/
export const MIN_SHARE_DAYS = 1
export const MAX_SHARE_DAYS = 365
export const MAX_SHARE_LABEL_LENGTH = 80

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

export type SyncChange = {
  opId: string
  id: string
  kind: string
  updatedAt: string
  deletedAt?: string
  payload?: unknown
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

export type EntityReadDescriptor = {
  url: string
  headers?: Record<string, string>
  auth?: TransferAuthMode
}

export type BlobMeta = {
  sha256: string
  size: number
  mimeType: string
  createdAt: string
}

export type ShareLinkStatus = 'active' | 'expired' | 'revoked'

export type ShareLinkSummary = {
  id: string
  label: string
  createdAt: string
  expiresAt: string
  revokedAt?: string
  status: ShareLinkStatus
}

export type CreatedShareLink = {
  id: string
  label: string
  days: number
  createdAt: string
  expiresAt: string
  shareCode: string
}

export type ShareVerifyResult =
  | { status: 'valid'; share: { id: string; label: string; createdAt: string; expiresAt: string } }
  | { status: 'expired' }
  | { status: 'revoked' }
  | { status: 'invalid' }

export class DigestMismatchError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'DigestMismatchError'
  }
}

export function sha256Hex(value: string) {
  return createHash('sha256').update(value).digest('hex')
}

export function entityBlobName(kind: string, id: string, digest: string) {
  return `entities/${kind}/${sha256Hex(id)}/${digest}.json`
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

type JournalDbRow = {
  seq: number
  op_id: string
  device_id: string
  kind: string
  id: string
  deleted: number
  updated_at: string
  blob_name: string | null
}

type CurrentDbRow = {
  entity_key: string
  kind: string
  id: string
  seq: number
  deleted: number
  updated_at: string
  blob_name: string | null
}

type RecordIndexDbRow = {
  id: string
  sort_key: string
  sample_date: string
  report_type: string
  normalized_report_type: string
  exam_title: string | null
  body_region: string | null
  hospital: string
  department: string
  modality: string
  attachment_count: number
  has_dicom: number
  type_key: string
  original_type_key: string
  hospital_key: string
  department_key: string
  indicator_names: string
}

export class DataStore {
  readonly dataDir: string
  readonly blobsDir: string
  readonly entitiesDir: string
  readonly tmpDir: string
  private readonly db: DatabaseSync
  private readonly maxJsonBytes: number

  constructor(dataDir: string, maxJsonBytes = 2 * 1024 * 1024) {
    this.dataDir = resolve(dataDir)
    this.blobsDir = join(this.dataDir, 'blobs')
    this.entitiesDir = join(this.dataDir, 'entities')
    this.tmpDir = join(this.dataDir, 'tmp')
    this.maxJsonBytes = maxJsonBytes

    mkdirSync(this.blobsDir, { recursive: true })
    mkdirSync(this.entitiesDir, { recursive: true })
    mkdirSync(this.tmpDir, { recursive: true })

    this.db = new DatabaseSync(join(this.dataDir, 'carejournal.db'))
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA busy_timeout = 5000;
      PRAGMA foreign_keys = ON;

      CREATE TABLE IF NOT EXISTS journal (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        op_id TEXT NOT NULL,
        device_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        id TEXT NOT NULL,
        deleted INTEGER NOT NULL,
        updated_at TEXT NOT NULL,
        blob_name TEXT
      );

      CREATE TABLE IF NOT EXISTS operations (
        device_id TEXT NOT NULL,
        op_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        PRIMARY KEY (device_id, op_id)
      );

      CREATE TABLE IF NOT EXISTS current_entities (
        entity_key TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        deleted INTEGER NOT NULL,
        updated_at TEXT NOT NULL,
        blob_name TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_current_entities_live
        ON current_entities (deleted, entity_key);

      CREATE TABLE IF NOT EXISTS blobs (
        sha256 TEXT PRIMARY KEY,
        size INTEGER NOT NULL,
        mime_type TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS record_index (
        id TEXT PRIMARY KEY,
        sort_key TEXT NOT NULL,
        sample_date TEXT NOT NULL,
        report_type TEXT NOT NULL,
        normalized_report_type TEXT NOT NULL,
        exam_title TEXT,
        body_region TEXT,
        hospital TEXT NOT NULL,
        department TEXT NOT NULL,
        modality TEXT NOT NULL,
        attachment_count INTEGER NOT NULL,
        has_dicom INTEGER NOT NULL,
        type_key TEXT NOT NULL,
        original_type_key TEXT NOT NULL,
        hospital_key TEXT NOT NULL,
        department_key TEXT NOT NULL,
        indicator_names TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_record_index_sort_key
        ON record_index (sort_key);

      CREATE TABLE IF NOT EXISTS share_links (
        id TEXT PRIMARY KEY,
        secret_hash TEXT NOT NULL,
        label TEXT NOT NULL,
        created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        revoked_at TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_share_links_created_at
        ON share_links (created_at DESC);
    `)
  }

  close() {
    this.db.close()
  }

  getHeadSeq(): number {
    const row = this.db.prepare('SELECT COALESCE(MAX(seq), 0) AS head FROM journal').get() as { head: number } | undefined
    return Number(row?.head ?? 0)
  }

  getSyncStatus(cursor: number) {
    const serverCursor = this.getHeadSeq()
    return {
      serverCursor,
      hasChanges: serverCursor > cursor,
      behindCount: Math.max(0, serverCursor - cursor),
    }
  }

  blobFilePath(sha256: string) {
    if (!SHA256_PATTERN.test(sha256)) throw new Error('Invalid sha256')
    return join(this.blobsDir, sha256.slice(0, 2), sha256.slice(2, 4), sha256)
  }

  entityFilePath(blobName: string) {
    const match = ENTITY_BLOB_PATTERN.exec(blobName)
    if (!match) throw new Error('Invalid entity blob path')
    const [, kind, idHash, digest] = match
    return join(this.entitiesDir, kind, idHash.slice(0, 2), idHash, `${digest}.json`)
  }

  private async storeEntityPayload(kind: string, id: string, payload: unknown): Promise<string> {
    const json = JSON.stringify(payload)
    if (Buffer.byteLength(json) > this.maxJsonBytes) {
      throw new RangeError('A record exceeds the cloud sync size limit')
    }
    const digest = sha256Hex(json)
    const blobName = entityBlobName(kind, id, digest)
    const target = this.entityFilePath(blobName)
    try {
      await stat(target)
      return blobName
    } catch {
      // File does not exist yet; write atomically below.
    }
    await mkdir(dirname(target), { recursive: true })
    const tempPath = join(this.tmpDir, `entity-${randomUUID()}.tmp`)
    await writeFile(tempPath, json, 'utf8')
    try {
      await rename(tempPath, target)
    } catch (error) {
      await unlink(tempPath).catch(() => undefined)
      // If a concurrent writer already committed the same immutable digest, succeed.
      try {
        await stat(target)
        return blobName
      } catch {
        throw error
      }
    }
    return blobName
  }

  async readEntityPayload(blobName: string): Promise<{ text: string; byteLength: number } | undefined> {
    try {
      const target = this.entityFilePath(blobName)
      const buffer = await readFile(target)
      return { text: buffer.toString('utf8'), byteLength: buffer.byteLength }
    } catch (error) {
      if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') return undefined
      throw error
    }
  }

  private async hydratePointers(
    rows: Array<{ seq: number; kind: string; id: string; deleted: boolean; updatedAt: string; blobName?: string }>,
    includePayload: boolean,
    makeEntityRead: (blobName: string) => EntityReadDescriptor,
  ): Promise<ChangePointer[]> {
    const results: ChangePointer[] = []
    let inlineBytes = 0

    for (const row of rows) {
      const pointer: ChangePointer = {
        seq: row.seq,
        kind: row.kind,
        id: row.id,
        deleted: row.deleted,
        updatedAt: row.updatedAt,
        ...(row.blobName ? { blobName: row.blobName } : {}),
      }
      if (row.deleted || !row.blobName) {
        results.push(pointer)
        continue
      }
      if (includePayload) {
        const blob = await this.readEntityPayload(row.blobName)
        if (blob && blob.byteLength <= INLINE_PAYLOAD_MAX_BYTES && inlineBytes + blob.byteLength <= INLINE_BATCH_MAX_BYTES) {
          try {
            pointer.payload = JSON.parse(blob.text) as unknown
            inlineBytes += blob.byteLength
            results.push(pointer)
            continue
          } catch {
            // Fall through to payloadUrl.
          }
        }
      }
      const target = makeEntityRead(row.blobName)
      pointer.payloadUrl = target.url
      if (target.headers) pointer.payloadHeaders = target.headers
      if (target.auth) pointer.payloadAuth = target.auth
      results.push(pointer)
    }

    return results
  }

  async pullJournalChanges(
    options: {
      cursor: number
      limit: number
      includePayload: boolean
      compact: boolean
      excludeDeviceId?: string
    },
    makeEntityRead: (blobName: string) => EntityReadDescriptor,
  ) {
    const { cursor, limit, includePayload, compact, excludeDeviceId } = options
    const maxRawScan = compact || excludeDeviceId ? Math.max(limit * 4, 400) : limit
    const rows = this.db.prepare(
      'SELECT seq, op_id, device_id, kind, id, deleted, updated_at, blob_name FROM journal WHERE seq > ? ORDER BY seq ASC LIMIT ?',
    ).all(cursor, maxRawScan + 1) as JournalDbRow[]

    const collected: JournalDbRow[] = []
    let rawScanned = 0
    let lastSeq = cursor
    let hasMore = false

    for (const row of rows) {
      const excluded = Boolean(excludeDeviceId && row.device_id === excludeDeviceId)
      if (!excluded && collected.length >= limit) {
        hasMore = true
        break
      }
      if (rawScanned >= maxRawScan) {
        hasMore = true
        break
      }
      rawScanned += 1
      lastSeq = Math.max(lastSeq, Number(row.seq))
      if (!excluded) collected.push(row)
    }

    let effective = collected
    if (compact && collected.length > 1) {
      const latest = new Map<string, JournalDbRow>()
      for (const row of collected) latest.set(`${row.kind}:${row.id}`, row)
      effective = [...latest.values()].sort((a, b) => Number(a.seq) - Number(b.seq))
    }

    const changes = await this.hydratePointers(
      effective.map((row) => ({
        seq: Number(row.seq),
        kind: row.kind,
        id: row.id,
        deleted: Boolean(row.deleted),
        updatedAt: row.updated_at,
        ...(row.blob_name ? { blobName: row.blob_name } : {}),
      })),
      includePayload,
      makeEntityRead,
    )

    const serverCursor = this.getHeadSeq()
    return {
      changes,
      serverCursor,
      lastSeq: hasMore ? lastSeq : Math.max(lastSeq, serverCursor),
      hasMore,
    }
  }

  async pullSnapshotPage(
    options: {
      cursorToken?: string
      limit: number
      includePayload: boolean
      includeDeleted: boolean
      kinds?: Set<string>
    },
    makeEntityRead: (blobName: string) => EntityReadDescriptor,
  ) {
    const { cursorToken, limit, includePayload, includeDeleted, kinds } = options
    const serverCursor = this.getHeadSeq()

    const baseClauses: string[] = []
    const baseParams: Array<string | number> = []
    if (!includeDeleted) baseClauses.push('deleted = 0')
    if (kinds && kinds.size > 0) {
      const list = [...kinds]
      baseClauses.push(`kind IN (${list.map(() => '?').join(', ')})`)
      baseParams.push(...list)
    }
    const clauses = [...baseClauses]
    const params = [...baseParams]
    if (cursorToken) {
      clauses.push('entity_key > ?')
      params.push(cursorToken)
    }
    const baseWhereSql = baseClauses.length ? `WHERE ${baseClauses.join(' AND ')}` : ''
    const totalItems = cursorToken
      ? undefined
      : Number((this.db.prepare(`SELECT COUNT(*) AS count FROM current_entities ${baseWhereSql}`).get(...baseParams) as { count: number } | undefined)?.count ?? 0)
    const whereSql = clauses.length ? `WHERE ${clauses.join(' AND ')}` : ''
    const rows = this.db.prepare(
      `SELECT entity_key, kind, id, seq, deleted, updated_at, blob_name FROM current_entities ${whereSql} ORDER BY entity_key ASC LIMIT ?`,
    ).all(...params, limit + 1) as CurrentDbRow[]

    const hasMore = rows.length > limit
    const pageRows = hasMore ? rows.slice(0, limit) : rows
    const items = await this.hydratePointers(
      pageRows.map((row) => ({
        seq: Number(row.seq),
        kind: row.kind,
        id: row.id,
        deleted: Boolean(row.deleted),
        updatedAt: row.updated_at,
        ...(row.blob_name ? { blobName: row.blob_name } : {}),
      })),
      includePayload,
      makeEntityRead,
    )

    const headCursor = this.getHeadSeq()
    const nextCursor = hasMore ? pageRows.at(-1)?.entity_key ?? null : null
    return {
      items,
      serverCursor,
      headCursor,
      ...(typeof totalItems === 'number' ? { totalItems } : {}),
      hasMore,
      nextCursor,
    }
  }

  async pushChangeBatch(deviceId: string, changes: SyncChange[], lastCursor?: number) {
    if (changes.length === 0) {
      const serverCursor = this.getHeadSeq()
      return {
        committed: [] as Array<{ opId: string; seq: number }>,
        serverCursor,
        ...(lastCursor !== undefined ? { hasRemoteChanges: serverCursor > lastCursor } : {}),
      }
    }

    const selectExistingOp = this.db.prepare('SELECT seq FROM operations WHERE device_id = ? AND op_id = ?')
    const preparedBlobs = new Array<string | undefined>(changes.length)
    for (let index = 0; index < changes.length; index += 1) {
      const change = changes[index]
      if (change.deletedAt) continue
      const existing = selectExistingOp.get(deviceId, change.opId) as { seq: number } | undefined
      if (existing) continue
      preparedBlobs[index] = await this.storeEntityPayload(change.kind, change.id, change.payload)
    }

    const selectCurrent = this.db.prepare(
      'SELECT entity_key, kind, id, seq, deleted, updated_at, blob_name FROM current_entities WHERE entity_key = ?',
    )
    const insertJournal = this.db.prepare(
      'INSERT INTO journal (op_id, device_id, kind, id, deleted, updated_at, blob_name) VALUES (?, ?, ?, ?, ?, ?, ?)',
    )
    const insertOperation = this.db.prepare(
      'INSERT OR IGNORE INTO operations (device_id, op_id, seq) VALUES (?, ?, ?)',
    )
    const upsertCurrent = this.db.prepare(`
      INSERT INTO current_entities (entity_key, kind, id, seq, deleted, updated_at, blob_name)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(entity_key) DO UPDATE SET
        kind = excluded.kind,
        id = excluded.id,
        seq = excluded.seq,
        deleted = excluded.deleted,
        updated_at = excluded.updated_at,
        blob_name = excluded.blob_name
    `)
    const upsertRecordIndex = this.db.prepare(`
      INSERT INTO record_index (
        id, sort_key, sample_date, report_type, normalized_report_type,
        exam_title, body_region, hospital, department, modality,
        attachment_count, has_dicom, type_key, original_type_key,
        hospital_key, department_key, indicator_names
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        sort_key = excluded.sort_key,
        sample_date = excluded.sample_date,
        report_type = excluded.report_type,
        normalized_report_type = excluded.normalized_report_type,
        exam_title = excluded.exam_title,
        body_region = excluded.body_region,
        hospital = excluded.hospital,
        department = excluded.department,
        modality = excluded.modality,
        attachment_count = excluded.attachment_count,
        has_dicom = excluded.has_dicom,
        type_key = excluded.type_key,
        original_type_key = excluded.original_type_key,
        hospital_key = excluded.hospital_key,
        department_key = excluded.department_key,
        indicator_names = excluded.indicator_names
    `)
    const deleteRecordIndex = this.db.prepare('DELETE FROM record_index WHERE id = ?')

    const committed: Array<{ opId: string; seq: number }> = []
    const allocatedSeqs: number[] = []

    this.db.exec('BEGIN IMMEDIATE')
    try {
      for (let index = 0; index < changes.length; index += 1) {
        const change = changes[index]
        const existingOp = selectExistingOp.get(deviceId, change.opId) as { seq: number } | undefined
        if (existingOp) {
          committed.push({ opId: change.opId, seq: Number(existingOp.seq) })
          continue
        }

        const entityKey = `entity:${sha256Hex(`${change.kind}:${change.id}`)}`
        const deleted = change.deletedAt ? 1 : 0
        const blobName = deleted ? null : (preparedBlobs[index] ?? null)
        const current = selectCurrent.get(entityKey) as CurrentDbRow | undefined

        if (
          current
          && current.kind === change.kind
          && current.id === change.id
          && Number(current.deleted) === deleted
          && (current.blob_name ?? null) === blobName
        ) {
          insertOperation.run(deviceId, change.opId, Number(current.seq))
          committed.push({ opId: change.opId, seq: Number(current.seq) })
          continue
        }

        const updatedAt = change.deletedAt ?? change.updatedAt
        const result = insertJournal.run(change.opId, deviceId, change.kind, change.id, deleted, updatedAt, blobName)
        const seq = Number(result.lastInsertRowid)
        upsertCurrent.run(entityKey, change.kind, change.id, seq, deleted, updatedAt, blobName)
        insertOperation.run(deviceId, change.opId, seq)

        if (change.kind === 'record') {
          if (deleted) {
            deleteRecordIndex.run(change.id)
          } else {
            const row = projectRecord(change.id, change.payload)
            upsertRecordIndex.run(
              row.id,
              row.sortKey,
              row.sampleDate,
              row.reportType,
              row.normalizedReportType,
              row.examTitle ?? null,
              row.bodyRegion ?? null,
              row.hospital,
              row.department,
              row.modality,
              row.attachmentCount,
              row.hasDicom ? 1 : 0,
              row.typeKey,
              row.originalTypeKey,
              row.hospitalKey,
              row.departmentKey,
              row.indicatorNames,
            )
          }
        }

        committed.push({ opId: change.opId, seq })
        allocatedSeqs.push(seq)
      }

      const serverCursor = this.getHeadSeq()
      this.db.exec('COMMIT')

      let hasRemoteChanges: boolean | undefined
      if (lastCursor !== undefined) {
        if (allocatedSeqs.length === 0) {
          hasRemoteChanges = serverCursor > lastCursor
        } else {
          const minAlloc = Math.min(...allocatedSeqs)
          const maxAlloc = Math.max(...allocatedSeqs)
          hasRemoteChanges = !(
            minAlloc === lastCursor + 1
            && maxAlloc === serverCursor
            && allocatedSeqs.length === serverCursor - lastCursor
          )
        }
      }

      return {
        committed,
        serverCursor,
        ...(hasRemoteChanges !== undefined ? { hasRemoteChanges } : {}),
      }
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  getBlobMeta(sha256: string): BlobMeta | undefined {
    if (!SHA256_PATTERN.test(sha256)) return undefined
    const row = this.db.prepare(
      'SELECT sha256, size, mime_type, created_at FROM blobs WHERE sha256 = ?',
    ).get(sha256) as { sha256: string; size: number; mime_type: string; created_at: string } | undefined
    if (!row) return undefined
    return {
      sha256: row.sha256,
      size: Number(row.size),
      mimeType: row.mime_type,
      createdAt: row.created_at,
    }
  }

  async blobExists(sha256: string): Promise<boolean> {
    if (!this.getBlobMeta(sha256)) return false
    try {
      await stat(this.blobFilePath(sha256))
      return true
    } catch {
      return false
    }
  }

  async writeBlobFromStream(
    expectedSha256: string,
    mimeType: string,
    stream: Readable,
    maxBytes: number,
  ): Promise<BlobMeta> {
    if (!SHA256_PATTERN.test(expectedSha256)) throw new Error('Invalid sha256')
    const normalizedMime = MIME_TYPE_PATTERN.test(mimeType) ? mimeType : 'application/octet-stream'
    const tempPath = join(this.tmpDir, `blob-${randomUUID()}.tmp`)
    const hasher = createHash('sha256')
    let size = 0

    try {
      await new Promise<void>((resolveWrite, rejectWrite) => {
        const out = createWriteStream(tempPath, { flags: 'wx' })
        let settled = false
        const fail = (err: unknown) => {
          if (settled) return
          settled = true
          stream.unpipe?.(out)
          out.destroy()
          rejectWrite(err)
        }
        out.on('error', fail)
        stream.on('error', fail)
        stream.on('data', (chunk: Buffer | string) => {
          if (settled) return
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
          size += buf.byteLength
          if (size > maxBytes) {
            fail(new RangeError(`Blob exceeds the maximum allowed size of ${maxBytes} bytes`))
            stream.resume()
            return
          }
          hasher.update(buf)
          if (!out.write(buf)) {
            stream.pause()
            out.once('drain', () => {
              if (!settled) stream.resume()
            })
          }
        })
        stream.on('end', () => {
          if (!settled) out.end()
        })
        out.on('finish', () => {
          if (!settled) {
            settled = true
            resolveWrite()
          }
        })
      })

      const actualSha256 = hasher.digest('hex')
      if (actualSha256 !== expectedSha256) {
        throw new DigestMismatchError(`SHA-256 digest mismatch: expected ${expectedSha256}, got ${actualSha256}`)
      }

      const target = this.blobFilePath(expectedSha256)
      await mkdir(dirname(target), { recursive: true })
      await rename(tempPath, target)

      const createdAt = new Date().toISOString()
      this.db.prepare(`
        INSERT INTO blobs (sha256, size, mime_type, created_at)
        VALUES (?, ?, ?, ?)
        ON CONFLICT(sha256) DO UPDATE SET
          size = excluded.size,
          mime_type = excluded.mime_type
      `).run(expectedSha256, size, normalizedMime, createdAt)

      return { sha256: expectedSha256, size, mimeType: normalizedMime, createdAt }
    } catch (error) {
      await unlink(tempPath).catch(() => undefined)
      throw error
    }
  }

  queryRecords(query: RecordQuery): { records: RecordSummary[]; nextCursor: string | null } {
    const first = query.to ? `record:${reverseDate(query.to)}:` : 'record:'
    const end = query.from ? `record:${reverseDate(query.from)};`
      : query.to ? 'record:99999999:' : 'record;'

    const clauses = ['sort_key >= ?', 'sort_key < ?']
    const params: Array<string | number> = [first, end]

    if (query.cursor) {
      clauses.push('sort_key > ?')
      params.push(query.cursor)
    }
    if (query.type) {
      clauses.push('(type_key = ? OR original_type_key = ?)')
      params.push(query.type, query.type)
    }
    if (query.hospital) {
      clauses.push('hospital_key = ?')
      params.push(query.hospital)
    }
    if (query.department) {
      clauses.push('department_key = ?')
      params.push(query.department)
    }
    if (query.modality) {
      clauses.push('modality = ?')
      params.push(query.modality)
    }
    if (query.hasAttachment !== undefined) {
      clauses.push(query.hasAttachment ? 'attachment_count > 0' : 'attachment_count = 0')
    }
    if (query.hasDicom !== undefined) {
      clauses.push('has_dicom = ?')
      params.push(query.hasDicom ? 1 : 0)
    }

    const maxCandidates = 500
    const rows = this.db.prepare(
      `SELECT id, sort_key, sample_date, report_type, normalized_report_type, exam_title, body_region,
              hospital, department, modality, attachment_count, has_dicom, type_key, original_type_key,
              hospital_key, department_key, indicator_names
       FROM record_index
       WHERE ${clauses.join(' AND ')}
       ORDER BY sort_key ASC
       LIMIT ?`,
    ).all(...params, maxCandidates + 1) as RecordIndexDbRow[]

    const records: RecordSummary[] = []
    let cursor = ''
    let checked = 0

    for (const dbRow of rows) {
      if (records.length === query.limit || checked === maxCandidates) {
        return { records, nextCursor: cursor }
      }
      cursor = dbRow.sort_key
      checked += 1

      const row: RecordIndexRow = {
        id: dbRow.id,
        sortKey: dbRow.sort_key,
        sampleDate: dbRow.sample_date,
        reportType: dbRow.report_type,
        normalizedReportType: dbRow.normalized_report_type,
        ...(dbRow.exam_title ? { examTitle: dbRow.exam_title } : {}),
        ...(dbRow.body_region ? { bodyRegion: dbRow.body_region } : {}),
        hospital: dbRow.hospital,
        department: dbRow.department,
        modality: dbRow.modality,
        attachmentCount: Number(dbRow.attachment_count),
        hasDicom: Boolean(dbRow.has_dicom),
        typeKey: dbRow.type_key,
        originalTypeKey: dbRow.original_type_key,
        hospitalKey: dbRow.hospital_key,
        departmentKey: dbRow.department_key,
        indicatorNames: dbRow.indicator_names,
      }
      if (!matchesKeyword(row, query.keyword)) continue
      records.push({
        id: row.id,
        sampleDate: row.sampleDate,
        reportType: row.reportType,
        normalizedReportType: row.normalizedReportType,
        ...(row.examTitle ? { examTitle: row.examTitle } : {}),
        ...(row.bodyRegion ? { bodyRegion: row.bodyRegion } : {}),
        hospital: row.hospital,
        department: row.department,
        modality: row.modality,
        attachmentCount: row.attachmentCount,
        hasDicom: row.hasDicom,
      })
    }

    return { records, nextCursor: null }
  }

  createShareLink(days: number, label = ''): CreatedShareLink {
    const id = randomBytes(8).toString('hex')
    const secret = randomBytes(24).toString('base64url')
    const secretHash = sha256Hex(secret)
    const now = Date.now()
    const createdAt = new Date(now).toISOString()
    const expiresAt = new Date(now + days * 24 * 60 * 60 * 1000).toISOString()
    const cleanLabel = label.trim().slice(0, MAX_SHARE_LABEL_LENGTH)
    this.db.prepare(`
      INSERT INTO share_links (id, secret_hash, label, created_at, expires_at, revoked_at)
      VALUES (?, ?, ?, ?, ?, NULL)
    `).run(id, secretHash, cleanLabel, createdAt, expiresAt)
    return {
      id,
      label: cleanLabel,
      days,
      createdAt,
      expiresAt,
      shareCode: `cjsh1.${id}.${secret}`,
    }
  }

  listShareLinks(): ShareLinkSummary[] {
    const now = Date.now()
    const rows = this.db.prepare(`
      SELECT id, label, created_at, expires_at, revoked_at
      FROM share_links
      ORDER BY created_at DESC
      LIMIT 200
    `).all() as Array<{
      id: string
      label: string
      created_at: string
      expires_at: string
      revoked_at: string | null
    }>
    return rows.map((row) => {
      const status: ShareLinkStatus = row.revoked_at
        ? 'revoked'
        : Date.parse(row.expires_at) <= now
          ? 'expired'
          : 'active'
      return {
        id: row.id,
        label: row.label,
        createdAt: row.created_at,
        expiresAt: row.expires_at,
        ...(row.revoked_at ? { revokedAt: row.revoked_at } : {}),
        status,
      }
    })
  }

  revokeShareLink(id: string): { id: string; revokedAt: string } | undefined {
    if (!SHARE_ID_PATTERN.test(id)) return undefined
    const existing = this.db.prepare('SELECT id, revoked_at FROM share_links WHERE id = ?').get(id) as
      | { id: string; revoked_at: string | null }
      | undefined
    if (!existing) return undefined
    const revokedAt = existing.revoked_at ?? new Date().toISOString()
    if (!existing.revoked_at) {
      this.db.prepare('UPDATE share_links SET revoked_at = ? WHERE id = ?').run(revokedAt, id)
    }
    return { id, revokedAt }
  }

  verifyShareCode(shareCode: string): ShareVerifyResult {
    const match = SHARE_CODE_PATTERN.exec(shareCode.trim())
    if (!match) return { status: 'invalid' }
    const [, id, secret] = match
    const row = this.db.prepare(`
      SELECT id, secret_hash, label, created_at, expires_at, revoked_at
      FROM share_links
      WHERE id = ?
    `).get(id) as {
      id: string
      secret_hash: string
      label: string
      created_at: string
      expires_at: string
      revoked_at: string | null
    } | undefined
    if (!row) return { status: 'invalid' }
    const actualHash = Buffer.from(sha256Hex(secret), 'hex')
    const expectedHash = Buffer.from(row.secret_hash, 'hex')
    if (actualHash.length !== expectedHash.length || !timingSafeEqual(actualHash, expectedHash)) {
      return { status: 'invalid' }
    }
    if (row.revoked_at) return { status: 'revoked' }
    if (Date.parse(row.expires_at) <= Date.now()) return { status: 'expired' }
    return {
      status: 'valid',
      share: {
        id: row.id,
        label: row.label,
        createdAt: row.created_at,
        expiresAt: row.expires_at,
      },
    }
  }

  isShareActive(id: string): boolean {
    if (!SHARE_ID_PATTERN.test(id)) return false
    const row = this.db.prepare('SELECT expires_at, revoked_at FROM share_links WHERE id = ?').get(id) as
      | { expires_at: string; revoked_at: string | null }
      | undefined
    if (!row || row.revoked_at) return false
    return Date.parse(row.expires_at) > Date.now()
  }
}
