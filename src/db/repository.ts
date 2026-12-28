import { Capacitor } from '@capacitor/core'
import { CapacitorSQLite, SQLiteConnection, type SQLiteDBConnection } from '@capacitor-community/sqlite'
import Dexie, { type EntityTable } from 'dexie'
import { getHarmonyBridge, isHarmonyPlatform, parseHarmonyResult } from '../platform/harmonyBridge'
import { getBrowserDatabaseName } from '../services/browserCloudProfile'

export type EntityKind = 'event' | 'chemotherapyTemplate' | 'record' | 'pin' | 'preferences' | 'ocrJob' | 'reimbursementPlan' | 'asset' | 'mriModel' | 'syncTombstone' | 'cloudOutbox' | 'cloudSyncState'
export interface EntityWrite { kind: EntityKind; id: string; payload: unknown }

const syncableKinds = new Set<EntityKind>(['event', 'chemotherapyTemplate', 'record', 'pin', 'reimbursementPlan', 'asset', 'mriModel'])
export const cloudSyncKinds = ['event', 'chemotherapyTemplate', 'record', 'pin', 'reimbursementPlan', 'asset', 'mriModel'] as const
export type CloudSyncKind = typeof cloudSyncKinds[number]
const datePattern = /^\d{4}-\d{2}-\d{2}$/

/**
 * Record payloads are schema-less JSON in both IndexedDB and SQLite. Normalize
 * them at the repository boundary so existing installs and restored backups
 * transparently migrate from the old ambiguous date fields.
 */
export function normalizeEntityPayload<T>(kind: EntityKind, payload: T): T {
  if (kind !== 'record' || !payload || typeof payload !== 'object' || Array.isArray(payload)) return payload
  const legacy = payload as Record<string, unknown>
  const currentDate = typeof legacy.sampleDate === 'string' ? legacy.sampleDate : ''
  const legacyDate = typeof legacy.examDate === 'string' ? legacy.examDate : ''
  const candidate = datePattern.test(currentDate) ? currentDate : legacyDate
  const sampleDate = datePattern.test(candidate) ? candidate : ''
  const record = { ...legacy }
  delete record.examDate
  delete record.reportDate
  return { ...record, sampleDate } as T
}

interface StoredEntity<T = unknown> {
  key: string
  kind: EntityKind
  id: string
  updatedAt: string
  payload: T
}

class CareJournalDexie extends Dexie {
  entities!: EntityTable<StoredEntity, 'key'>
  dicomFiles!: EntityTable<{ id: string; bytes: ArrayBuffer }, 'id'>
  modelBlobs!: EntityTable<{ id: string; bytes: ArrayBuffer; mimeType: string; updatedAt: string }, 'id'>

  constructor(name: string) {
    super(name)
    this.version(1).stores({ entities: '&key, kind, id, updatedAt' })
    this.version(2).stores({ dicomFiles: '&id' })
    this.version(3).stores({ modelBlobs: '&id' })
  }
}

export class LocalRepository {
  private browserDb?: CareJournalDexie
  private get webDb() {
    return this.browserDb ??= new CareJournalDexie(getBrowserDatabaseName() ?? 'carejournal')
  }
  private sqlite?: SQLiteConnection
  private nativeDb?: SQLiteDBConnection
  private initialized = false
  private initializing?: Promise<void>
  private cloudSyncEnabled = false
  readonly native = Capacitor.isNativePlatform() || isHarmonyPlatform()
  private readonly harmony = isHarmonyPlatform()

  async init() {
    if (this.initialized) return
    if (!this.initializing) this.initializing = this.initialize()
    try {
      await this.initializing
    } catch (error) {
      // Allow a later explicit reload/retry after a transient plugin failure.
      this.initializing = undefined
      throw error
    }
  }

  private async initialize() {
    if (this.harmony) {
      await getHarmonyBridge().listEntities('preferences')
    } else if (this.native) {
      this.sqlite = new SQLiteConnection(CapacitorSQLite)
      const consistency = await this.sqlite.checkConnectionsConsistency()
      const existing = consistency.result && (await this.sqlite.isConnection('carejournal', false)).result
      this.nativeDb = existing
        ? await this.sqlite.retrieveConnection('carejournal', false)
        : await this.sqlite.createConnection('carejournal', false, 'no-encryption', 1, false)
      const openState = await this.nativeDb.isDBOpen()
      if (!openState.result) await this.nativeDb.open()
      await this.nativeDb.execute(`
        CREATE TABLE IF NOT EXISTS entities (
          key TEXT PRIMARY KEY NOT NULL,
          kind TEXT NOT NULL,
          entity_id TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          payload TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_entities_kind ON entities(kind);
      `)
    } else {
      await this.webDb.open()
    }
    this.initialized = true
  }

  async list<T>(kind: EntityKind): Promise<T[]> {
    await this.init()
    if (this.harmony) {
      const values = parseHarmonyResult<T[]>(await getHarmonyBridge().listEntities(kind))
      return values.map((payload) => normalizeEntityPayload(kind, payload))
    }

    if (!this.native) {
      const rows = await this.webDb.entities.where('kind').equals(kind).toArray()
      return rows.map((row) => normalizeEntityPayload(kind, row.payload as T))
    }
    if (kind === 'record') {
      const heavyCount = await this.nativeDb!.query(
        "SELECT COUNT(*) AS count FROM entities WHERE kind = ? AND instr(payload, 'data:image') > 0",
        [kind],
      )
      if (Number(heavyCount.values?.[0]?.count ?? 0) === 0) {
        const result = await this.nativeDb!.query(
          'SELECT payload FROM entities WHERE kind = ? ORDER BY updated_at DESC',
          [kind],
        )
        return (result.values ?? []).map((row) => normalizeEntityPayload(kind, JSON.parse(String(row.payload)) as T))
      }
      // Legacy records can still contain Base64 if native migration could not
      // process an item. Keep those rows isolated to avoid one enormous bridge
      // response while allowing migrated metadata to use the fast batch path.
      const ids = await this.nativeDb!.query(
        'SELECT entity_id FROM entities WHERE kind = ? ORDER BY updated_at DESC',
        [kind],
      )
      const values: T[] = []
      for (const row of ids.values ?? []) {
        const result = await this.nativeDb!.query(
          'SELECT payload FROM entities WHERE kind = ? AND entity_id = ? LIMIT 1',
          [kind, String(row.entity_id)],
        )
        const payload = result.values?.[0]?.payload
        if (payload !== undefined) values.push(normalizeEntityPayload(kind, JSON.parse(String(payload)) as T))
      }
      return values
    }
    if (kind === 'ocrJob') {
      // Folder imports persist only a URI and metadata, so hundreds of those
      // jobs are safe to restore together. Legacy picker/camera jobs may still
      // embed base64 and remain row-by-row to preserve the startup OOM guard.
      const lightweight = await this.nativeDb!.query(
        "SELECT payload FROM entities WHERE kind = ? AND COALESCE(length(json_extract(payload, '$.image.dataUrl')), 0) = 0 ORDER BY updated_at DESC",
        [kind],
      )
      const values = (lightweight.values ?? []).map((row) => JSON.parse(String(row.payload)) as T)
      const heavyIds = await this.nativeDb!.query(
        "SELECT entity_id FROM entities WHERE kind = ? AND COALESCE(length(json_extract(payload, '$.image.dataUrl')), 0) > 0 ORDER BY updated_at DESC",
        [kind],
      )
      for (const row of heavyIds.values ?? []) {
        const result = await this.nativeDb!.query(
          'SELECT payload FROM entities WHERE kind = ? AND entity_id = ? LIMIT 1',
          [kind, String(row.entity_id)],
        )
        const payload = result.values?.[0]?.payload
        if (payload !== undefined) values.push(JSON.parse(String(payload)) as T)
      }
      return values
    }
    const result = await this.nativeDb!.query('SELECT payload FROM entities WHERE kind = ? ORDER BY updated_at DESC', [kind])
    return (result.values ?? []).map((row) => JSON.parse(String(row.payload)) as T)
  }

  async get<T>(kind: EntityKind, id: string): Promise<T | undefined> {
    await this.init()
    const key = `${kind}:${id}`
    if (this.harmony) {
      const bridge = getHarmonyBridge()
      if (!bridge.getEntity) {
        return (await this.list<T & { id: string }>(kind)).find((item) => item.id === id)
      }
      const value = parseHarmonyResult<T | null>(await bridge.getEntity(kind, id))
      return value == null ? undefined : normalizeEntityPayload(kind, value)
    }
    if (!this.native) {
      const row = await this.webDb.entities.get(key)
      return row && normalizeEntityPayload(kind, row.payload as T)
    }
    const result = await this.nativeDb!.query('SELECT payload FROM entities WHERE key = ?', [key])
    const payload = result.values?.[0]?.payload
    return payload === undefined ? undefined : normalizeEntityPayload(kind, JSON.parse(String(payload)) as T)
  }

  async getDicomFile(id: string) {
    if (this.native) return undefined
    await this.init()
    const bytes = (await this.webDb.dicomFiles.get(id))?.bytes
    return bytes && new Blob([bytes], { type: 'application/dicom' })
  }

  async cacheDicomFile(id: string, bytes: ArrayBuffer) {
    await this.init()
    await this.webDb.transaction('rw', this.webDb.entities, this.webDb.dicomFiles, async () => {
      if (!await this.webDb.entities.get(`asset:${id}`)) throw new Error('本地找不到对应的影像记录')
      await this.webDb.dicomFiles.put({ id, bytes })
    })
  }

  async cacheAsset<T>(id: string, payload: T) {
    const current = await this.get('asset', id)
    if (!current) throw new Error('本地找不到对应的影像记录')
    await this.putStored('asset', id, payload)
  }

  async getModelBlob(id: string): Promise<{ bytes: ArrayBuffer; mimeType: string; updatedAt: string } | undefined> {
    if (this.native) return undefined
    await this.init()
    const row = await this.webDb.modelBlobs.get(id)
    return row ? { bytes: row.bytes, mimeType: row.mimeType, updatedAt: row.updatedAt } : undefined
  }

  async putModelBlob(id: string, bytes: ArrayBuffer, mimeType: string): Promise<void> {
    if (this.native) return
    await this.init()
    await this.webDb.modelBlobs.put({ id, bytes, mimeType, updatedAt: new Date().toISOString() })
  }

  async deleteModelBlob(id: string): Promise<void> {
    if (this.native) return
    await this.init()
    await this.webDb.modelBlobs.delete(id)
  }

  async listModelBlobIds(): Promise<string[]> {
    if (this.native) return []
    await this.init()
    return this.webDb.modelBlobs.toCollection().primaryKeys()
  }

  async pruneModelBlobs(retainedIds: Set<string>): Promise<number> {
    if (this.native) return 0
    await this.init()
    const keys = await this.webDb.modelBlobs.toCollection().primaryKeys()
    const obsolete = keys.filter((id) => !retainedIds.has(id))
    if (obsolete.length) await this.webDb.modelBlobs.bulkDelete(obsolete)
    return obsolete.length
  }

  async removePersistedCompletedOcrJobs() {
    await this.init()
    if (this.harmony) {
      await getHarmonyBridge().removeCompletedOcrJobs()
      return
    }
    if (!this.native) {
      await this.webDb.transaction('rw', this.webDb.entities, async () => {
        const completed = await this.webDb.entities
          .where('kind')
          .equals('ocrJob')
          .filter((row) => (row.payload as { status?: string }).status === 'completed')
          .primaryKeys()
        await this.webDb.entities.bulkDelete(completed)
      })
      return
    }
    // Delete in SQLite itself so old completed jobs (and their duplicate image
    // data) never have to cross the Capacitor bridge during startup cleanup.
    await this.nativeDb!.execute(
      "DELETE FROM entities WHERE kind = 'ocrJob' AND json_extract(payload, '$.status') = 'completed';",
    )
  }

  private async putStored<T>(kind: EntityKind, id: string, payload: T) {
    const normalizedPayload = normalizeEntityPayload(kind, payload)
    const updatedAt = (normalizedPayload as { updatedAt?: string }).updatedAt ?? new Date().toISOString()
    const key = `${kind}:${id}`
    if (this.harmony) {
      await getHarmonyBridge().putEntity(kind, id, updatedAt, JSON.stringify(normalizedPayload))
      return
    }
    if (!this.native) {
      await this.webDb.entities.put({ key, kind, id, updatedAt, payload: normalizedPayload })
      return
    }
    await this.nativeDb!.run(
      'INSERT OR REPLACE INTO entities (key, kind, entity_id, updated_at, payload) VALUES (?, ?, ?, ?, ?)',
      [key, kind, id, updatedAt, JSON.stringify(normalizedPayload)],
    )
  }

  private async removeStored(kind: EntityKind, id: string) {
    const key = `${kind}:${id}`
    if (this.harmony) {
      await getHarmonyBridge().removeEntity(kind, id)
      return
    }
    if (!this.native) {
      if (kind === 'asset') {
        await this.webDb.transaction('rw', this.webDb.entities, this.webDb.dicomFiles, async () => {
          await this.webDb.entities.delete(key)
          await this.webDb.dicomFiles.delete(id)
        })
      } else {
        await this.webDb.entities.delete(key)
      }
      return
    }
    await this.nativeDb!.run('DELETE FROM entities WHERE key = ?', [key])
  }

  private async queueCloudChange(kind: EntityKind, id: string, payload: unknown, deletedAt?: string) {
    if (!this.cloudSyncEnabled || !syncableKinds.has(kind)) return
    const updatedAt = deletedAt ?? (payload as { updatedAt?: string } | undefined)?.updatedAt ?? new Date().toISOString()
    const outboxId = `${kind}:${id}`
    await this.putStored('cloudOutbox', outboxId, {
      id: outboxId,
      kind: kind as CloudSyncKind,
      entityId: id,
      updatedAt,
      ...(deletedAt ? { deletedAt } : {}),
      ...(payload !== undefined ? { payload } : {}),
    })
  }

  async put<T>(kind: EntityKind, id: string, payload: T) {
    await this.init()
    await this.putStored(kind, id, payload)
    if (syncableKinds.has(kind)) {
      await this.removeStored('syncTombstone', `${kind}:${id}`)
      await this.queueCloudChange(kind, id, payload)
    }
  }

  async putMany(entries: EntityWrite[]) {
    await this.init()
    const rows = entries.map(({ kind, id, payload }) => {
      const normalized = normalizeEntityPayload(kind, payload)
      return {
        key: `${kind}:${id}`, kind, id,
        updatedAt: (normalized as { updatedAt?: string }).updatedAt ?? new Date().toISOString(),
        payload: normalized,
      }
    })
    const outboxRows = this.cloudSyncEnabled
      ? rows.filter((row) => syncableKinds.has(row.kind)).map((row) => {
        const outboxId = `${row.kind}:${row.id}`
        const payload = {
          id: outboxId,
          kind: row.kind,
          entityId: row.id,
          updatedAt: row.updatedAt,
          payload: row.payload,
        }
        return {
          key: `cloudOutbox:${outboxId}`,
          kind: 'cloudOutbox' as const,
          id: outboxId,
          updatedAt: row.updatedAt,
          payload,
        }
      })
      : []
    if (this.harmony) {
      await getHarmonyBridge().putEntities(JSON.stringify([...rows, ...outboxRows].map((row) => ({
        ...row, payload: JSON.stringify(row.payload), clearTombstone: syncableKinds.has(row.kind),
      }))))
      return
    }
    if (!this.native) {
      await this.webDb.transaction('rw', this.webDb.entities, async () => {
        await this.webDb.entities.bulkPut([...rows, ...outboxRows])
        await this.webDb.entities.bulkDelete(rows.filter((row) => syncableKinds.has(row.kind)).map((row) => `syncTombstone:${row.kind}:${row.id}`))
      })
      return
    }
    const statements = [...rows, ...outboxRows].flatMap((row) => [
      {
        statement: 'INSERT OR REPLACE INTO entities (key, kind, entity_id, updated_at, payload) VALUES (?, ?, ?, ?, ?)',
        values: [row.key, row.kind, row.id, row.updatedAt, JSON.stringify(row.payload)],
      },
      ...(syncableKinds.has(row.kind) ? [{ statement: 'DELETE FROM entities WHERE key = ?', values: [`syncTombstone:${row.kind}:${row.id}`] }] : []),
    ])
    if (statements.length) await this.nativeDb!.executeSet(statements, true)
  }

  async remove(kind: EntityKind, id: string) {
    await this.init()
    await this.removeStored(kind, id)
    if (syncableKinds.has(kind)) {
      const now = new Date().toISOString()
      const tombstone = {
        id: `${kind}:${id}`,
        entityKind: kind,
        entityId: id,
        deletedAt: now,
        updatedAt: now,
      }
      await this.putStored('syncTombstone', `${kind}:${id}`, tombstone)
      await this.queueCloudChange(kind, id, undefined, now)
    }
  }

  async replaceKind<T>(kind: EntityKind, entries: Array<{ id: string; payload: T }>, options: { fromCloud?: boolean } = {}) {
    await this.init()
    const previous = !options.fromCloud && syncableKinds.has(kind) && this.cloudSyncEnabled
      ? await this.list<{ id: string; updatedAt?: string }>(kind)
      : []
    const nextIds = new Set(entries.map(({ id }) => id))
    const removedAt = new Date().toISOString()
    const removedOutbox = previous
      .filter((entry) => !nextIds.has(entry.id))
      .map((entry) => {
        const id = `${kind}:${entry.id}`
        const tombstone = {
          id,
          entityKind: kind,
          entityId: entry.id,
          deletedAt: removedAt,
          updatedAt: removedAt,
        }
        return {
          key: `cloudOutbox:${id}`,
          kind: 'cloudOutbox' as const,
          id,
          updatedAt: removedAt,
          payload: { id, kind, entityId: entry.id, updatedAt: removedAt, deletedAt: removedAt, payload: tombstone },
        }
      })
    if (this.harmony) {
      const normalized = entries.map(({ id, payload }) => {
        const normalizedPayload = normalizeEntityPayload(kind, payload)
        return {
          id,
          updatedAt: (normalizedPayload as { updatedAt?: string }).updatedAt ?? new Date().toISOString(),
          payload: normalizedPayload,
        }
      })
      await getHarmonyBridge().replaceEntities(kind, JSON.stringify(normalized))
      if (removedOutbox.length) {
        await getHarmonyBridge().putEntities(JSON.stringify(removedOutbox.map((row) => ({
          ...row, payload: JSON.stringify(row.payload), clearTombstone: false,
        }))))
      }
      if (!options.fromCloud && this.cloudSyncEnabled && syncableKinds.has(kind)) {
        for (const { id, payload } of entries) await this.queueCloudChange(kind, id, payload)
      }
      if (syncableKinds.has(kind)) {
        for (const { id } of entries) await this.removeStored('syncTombstone', `${kind}:${id}`)
      }
      return
    }
    if (!this.native) {
      await this.webDb.transaction('rw', this.webDb.entities, this.webDb.dicomFiles, async () => {
        const keys = await this.webDb.entities.where('kind').equals(kind).primaryKeys()
        if (kind === 'asset') {
          await this.webDb.dicomFiles.bulkDelete(keys.map((key) => key.slice('asset:'.length)).filter((id) => !nextIds.has(id)))
        }
        await this.webDb.entities.bulkDelete(keys)
        await this.webDb.entities.bulkPut(entries.map(({ id, payload }) => {
          const normalizedPayload = normalizeEntityPayload(kind, payload)
          return {
            key: `${kind}:${id}`,
            kind,
            id,
            updatedAt: (normalizedPayload as { updatedAt?: string }).updatedAt ?? new Date().toISOString(),
            payload: normalizedPayload,
          }
        }))
        if (syncableKinds.has(kind)) {
          await this.webDb.entities.bulkDelete(entries.map(({ id }) => `syncTombstone:${kind}:${id}`))
        }
        if (removedOutbox.length) await this.webDb.entities.bulkPut(removedOutbox)
        if (!options.fromCloud && this.cloudSyncEnabled && syncableKinds.has(kind)) {
          await this.webDb.entities.bulkPut(entries.map(({ id, payload }) => {
            const row = normalizeEntityPayload(kind, payload)
            const updatedAt = (row as { updatedAt?: string }).updatedAt ?? new Date().toISOString()
            const outboxId = `${kind}:${id}`
            return {
              key: `cloudOutbox:${outboxId}`,
              kind: 'cloudOutbox' as const,
              id: outboxId,
              updatedAt,
              payload: { id: outboxId, kind, entityId: id, updatedAt, payload: row },
            }
          }))
        }
      })
      return
    }
    // Capacitor SQLite native path: batch the DELETE + N INSERTs (+ optional
    // tombstone deletions) into a single transactional executeSet call so the
    // whole rewrite crosses the JS↔Java bridge exactly once. The previous
    // implementation issued one `put` per row (plus a second bridge call to
    // remove the matching tombstone), which turned a LAN sync merge of a few
    // hundred rows into ~1000 IPC round trips and stalled the receiver at
    // "正在合并双方数据…" for over a minute even when only one record had
    // actually changed. executeSet defaults to transaction=true, so the
    // native side commits everything atomically or rolls back on failure.
    const now = new Date().toISOString()
    const set: { statement: string; values: unknown[] }[] = [
      { statement: 'DELETE FROM entities WHERE kind = ?', values: [kind] },
    ]
    for (const { id, payload } of entries) {
      const normalizedPayload = normalizeEntityPayload(kind, payload)
      const updatedAt = (normalizedPayload as { updatedAt?: string }).updatedAt ?? now
      set.push({
        statement: 'INSERT OR REPLACE INTO entities (key, kind, entity_id, updated_at, payload) VALUES (?, ?, ?, ?, ?)',
        values: [`${kind}:${id}`, kind, id, updatedAt, JSON.stringify(normalizedPayload)],
      })
    }
    if (syncableKinds.has(kind)) {
      for (const { id } of entries) {
        set.push({
          statement: 'DELETE FROM entities WHERE key = ?',
          values: [`syncTombstone:${kind}:${id}`],
        })
      }
    }
    if (removedOutbox.length) {
      for (const row of removedOutbox) {
        set.push({
          statement: 'INSERT OR REPLACE INTO entities (key, kind, entity_id, updated_at, payload) VALUES (?, ?, ?, ?, ?)',
          values: [row.key, row.kind, row.id, row.updatedAt, JSON.stringify(row.payload)],
        })
      }
    }
    if (!options.fromCloud && this.cloudSyncEnabled && syncableKinds.has(kind)) {
      for (const { id, payload } of entries) {
        const normalized = normalizeEntityPayload(kind, payload)
        const updatedAt = (normalized as { updatedAt?: string }).updatedAt ?? now
        const outboxId = `${kind}:${id}`
        set.push({
          statement: 'INSERT OR REPLACE INTO entities (key, kind, entity_id, updated_at, payload) VALUES (?, ?, ?, ?, ?)',
          values: [
            `cloudOutbox:${outboxId}`,
            'cloudOutbox',
            outboxId,
            updatedAt,
            JSON.stringify({ id: outboxId, kind, entityId: id, updatedAt, payload: normalized }),
          ],
        })
      }
    }
    await this.nativeDb!.executeSet(set)
  }

  setCloudSyncEnabled(enabled: boolean) {
    this.cloudSyncEnabled = enabled
  }

  async listCloudOutbox() {
    return this.list<{
      id: string
      kind: CloudSyncKind
      entityId: string
      updatedAt: string
      deletedAt?: string
      payload?: unknown
    }>('cloudOutbox')
  }

  async removeCloudOutbox(id: string) {
    await this.init()
    await this.removeStored('cloudOutbox', id)
  }

  async getCloudSyncState<T>() {
    const [state] = await this.list<T>('cloudSyncState')
    return state
  }

  async setCloudSyncState<T>(state: T) {
    const id = 'main'
    await this.init()
    await this.putStored('cloudSyncState', id, state)
  }
}

export const repository = new LocalRepository()
