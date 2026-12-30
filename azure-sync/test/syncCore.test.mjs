import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  createShareLink,
  entityBlobName,
  getSyncStatus,
  INLINE_PAYLOAD_MAX_BYTES,
  isShareActive,
  listShareLinks,
  prepareBatchDownloadUrls,
  prepareBatchUploadUrls,
  pullJournalChanges,
  pullSnapshotPage,
  pushChangeBatch,
  revokeShareLink,
  sha256Hex,
  verifyShareCode,
} from '../dist/syncCore.js'

function createMemoryStorage() {
  const rows = new Map()
  const blobs = new Map()
  const properties = new Map()
  let version = 0
  let transactionCount = 0

  const tables = {
    async getEntity(_partition, rowKey) {
      if (!rows.has(rowKey)) throw { statusCode: 404 }
      return rows.get(rowKey)
    },
    async createEntity(row) {
      if (rows.has(row.rowKey)) throw { statusCode: 409 }
      rows.set(row.rowKey, { ...row, etag: String(++version) })
    },
    async *listEntities({ queryOptions: { filter } }) {
      const ranges = [...filter.matchAll(/RowKey (ge|gt|le|lt) '([^']+)'/g)]
      const match = (key, op, boundary) => (
        op === 'ge' ? key >= boundary : op === 'gt' ? key > boundary : op === 'le' ? key <= boundary : key < boundary
      )
      for (const key of [...rows.keys()].sort()) {
        if (ranges.every(([, op, boundary]) => match(key, op, boundary))) {
          yield { rowKey: key, ...rows.get(key) }
        }
      }
    },
    async submitTransaction(actions) {
      transactionCount += 1
      assert.ok(actions.length <= 100, `Transaction exceeded 100 actions: ${actions.length}`)
      const seenKeys = new Set()
      for (const [, row] of actions) {
        assert.ok(!seenKeys.has(row.rowKey), `Duplicate rowKey in transaction: ${row.rowKey}`)
        seenKeys.add(row.rowKey)
      }
      const [operation, marker, , options] = actions[0]
      const currentHead = rows.get(marker.rowKey)
      if (operation === 'create' && currentHead) throw { statusCode: 409 }
      if (operation === 'update' && currentHead?.etag !== options?.etag) throw { statusCode: 412 }
      for (const [action, row] of actions) {
        if (action === 'create' && rows.has(row.rowKey)) throw { statusCode: 409 }
      }
      for (const [action, row] of actions) {
        if (action === 'delete') rows.delete(row.rowKey)
        else rows.set(row.rowKey, { ...row, etag: String(++version) })
      }
    },
  }

  const adapter = {
    tables,
    partition: 'carejournal',
    async storePayload(kind, id, payload) {
      const text = JSON.stringify(payload)
      const blobName = entityBlobName(kind, id, sha256Hex(text))
      blobs.set(blobName, text)
      return blobName
    },
    async readPayload(blobName) {
      const text = blobs.get(blobName)
      if (text === undefined) return undefined
      return { text, byteLength: Buffer.byteLength(text) }
    },
    async createReadUrl(blobName) {
      return { url: `https://blob.example/${blobName}?read=1`, expiresAt: '2026-12-28T06:00:00.000Z', auth: 'none' }
    },
    async createWriteUrl(blobName) {
      return { url: `https://blob.example/${blobName}?write=1`, expiresAt: '2026-12-28T06:00:00.000Z', uploadMode: 'azure-block', auth: 'none' }
    },
    async blobExists(blobName) {
      return blobs.has(blobName)
    },
    async blobProperties(blobName) {
      if (!blobs.has(blobName)) return undefined
      return properties.get(blobName) ?? { size: Buffer.byteLength(blobs.get(blobName)), mimeType: 'application/octet-stream' }
    },
  }

  return {
    adapter,
    rows,
    blobs,
    properties,
    getTransactionCount: () => transactionCount,
  }
}

test('pushChangeBatch packs distinct changes into atomic transactions and reports hasRemoteChanges accurately', async () => {
  const store = createMemoryStorage()
  const changes = Array.from({ length: 30 }, (_, i) => ({
    opId: `op-${i}`,
    kind: 'record',
    id: `rec-${i}`,
    updatedAt: '2026-12-28T00:00:00.000Z',
    payload: { id: `rec-${i}`, value: i },
  }))

  const first = await pushChangeBatch(store.adapter, 'device-a', changes, 0)
  assert.equal(first.committed.length, 30)
  assert.equal(first.serverCursor, 30)
  assert.equal(first.hasRemoteChanges, false)
  // 30 distinct changes should pack into just 2 transactions (25 + 5), not 30.
  assert.equal(store.getTransactionCount(), 2)

  // Another device pushes seq 31 while device-a still believes lastCursor=30.
  const remote = await pushChangeBatch(store.adapter, 'device-b', [{
    opId: 'remote-1',
    kind: 'event',
    id: 'evt-1',
    updatedAt: '2026-12-28T00:01:00.000Z',
    payload: { id: 'evt-1', title: 'Chemo' },
  }], 0)
  assert.equal(remote.serverCursor, 31)
  assert.equal(remote.hasRemoteChanges, true)

  // Now device-a pushes with stale lastCursor=30 -> must report hasRemoteChanges=true.
  const second = await pushChangeBatch(store.adapter, 'device-a', [{
    opId: 'op-31',
    kind: 'record',
    id: 'rec-0',
    updatedAt: '2026-12-28T00:02:00.000Z',
    payload: { id: 'rec-0', value: 999 },
  }], 30)
  assert.equal(second.serverCursor, 32)
  assert.equal(second.hasRemoteChanges, true)

  // Re-submitting identical opId is idempotent.
  const retry = await pushChangeBatch(store.adapter, 'device-a', [{
    opId: 'op-31',
    kind: 'record',
    id: 'rec-0',
    updatedAt: '2026-12-28T00:02:00.000Z',
    payload: { id: 'rec-0', value: 999 },
  }], 32)
  assert.deepEqual(retry.committed, [{ opId: 'op-31', seq: 32 }])
  assert.equal(retry.serverCursor, 32)
  assert.equal(retry.hasRemoteChanges, false)
})

test('pullJournalChanges supports inline payloads, oversized fallback, compaction, and excludeDeviceId', async () => {
  const store = createMemoryStorage()
  const hugeText = 'x'.repeat(INLINE_PAYLOAD_MAX_BYTES + 1024)
  await pushChangeBatch(store.adapter, 'device-a', [
    { opId: 'a1', kind: 'record', id: 'rec-1', updatedAt: '2026-12-28T00:00:00.000Z', payload: { id: 'rec-1', v: 1 } },
    { opId: 'a2', kind: 'record', id: 'rec-1', updatedAt: '2026-12-28T00:01:00.000Z', payload: { id: 'rec-1', v: 2 } },
    { opId: 'a3', kind: 'record', id: 'rec-big', updatedAt: '2026-12-28T00:02:00.000Z', payload: { id: 'rec-big', hugeText } },
  ])
  await pushChangeBatch(store.adapter, 'device-b', [
    { opId: 'b1', kind: 'event', id: 'evt-1', updatedAt: '2026-12-28T00:03:00.000Z', payload: { id: 'evt-1', note: 'remote' } },
  ])

  const status = await getSyncStatus(store.adapter, 2)
  assert.deepEqual(status, { serverCursor: 4, hasChanges: true, behindCount: 2 })

  const compactInline = await pullJournalChanges(store.adapter, {
    cursor: 0, limit: 10, includePayload: true, compact: true,
  })
  assert.equal(compactInline.hasMore, false)
  assert.equal(compactInline.lastSeq, 4)
  assert.equal(compactInline.changes.length, 3)
  assert.deepEqual(compactInline.changes[0].payload, { id: 'rec-1', v: 2 })
  assert.equal(compactInline.changes[0].payloadUrl, undefined)
  // Oversized payload falls back to payloadUrl.
  assert.equal(compactInline.changes[1].payload, undefined)
  assert.match(compactInline.changes[1].payloadUrl, /^https:\/\/blob\.example\//)
  assert.deepEqual(compactInline.changes[2].payload, { id: 'evt-1', note: 'remote' })

  // excludeDeviceId skips device-a's own changes while advancing lastSeq.
  const filtered = await pullJournalChanges(store.adapter, {
    cursor: 0, limit: 10, includePayload: true, compact: true, excludeDeviceId: 'device-a',
  })
  assert.equal(filtered.changes.length, 1)
  assert.equal(filtered.changes[0].id, 'evt-1')
  assert.equal(filtered.lastSeq, 4)
  assert.equal(filtered.hasMore, false)
})

test('pullSnapshotPage streams live current entities with pagination and skips deleted records', async () => {
  const store = createMemoryStorage()
  await pushChangeBatch(store.adapter, 'device-a', [
    { opId: 'o1', kind: 'record', id: 'rec-1', updatedAt: '2026-12-28T00:00:00.000Z', payload: { id: 'rec-1', v: 1 } },
    { opId: 'o2', kind: 'record', id: 'rec-1', updatedAt: '2026-12-28T00:01:00.000Z', payload: { id: 'rec-1', v: 2 } },
    { opId: 'o3', kind: 'record', id: 'rec-2', updatedAt: '2026-12-28T00:02:00.000Z', payload: { id: 'rec-2', v: 1 } },
    { opId: 'o4', kind: 'record', id: 'rec-2', updatedAt: '2026-12-28T00:03:00.000Z', deletedAt: '2026-12-28T00:03:00.000Z' },
    { opId: 'o5', kind: 'event', id: 'evt-1', updatedAt: '2026-12-28T00:04:00.000Z', payload: { id: 'evt-1' } },
  ])

  const page1 = await pullSnapshotPage(store.adapter, { limit: 1, includePayload: true, includeDeleted: false })
  assert.equal(page1.serverCursor, 5)
  assert.equal(page1.headCursor, 5)
  assert.equal(page1.totalItems, 2)
  assert.equal(page1.hasMore, true)
  assert.equal(page1.items.length, 1)
  assert.ok(page1.nextCursor)

  const page2 = await pullSnapshotPage(store.adapter, {
    cursorToken: page1.nextCursor, limit: 10, includePayload: true, includeDeleted: false,
  })
  assert.equal(page2.totalItems, undefined)
  assert.equal(page2.hasMore, false)
  assert.equal(page2.nextCursor, null)
  assert.equal(page2.items.length, 1)

  const all = [...page1.items, ...page2.items]
  assert.deepEqual(all.map((item) => item.id).sort(), ['evt-1', 'rec-1'])
  assert.deepEqual(all.find((item) => item.id === 'rec-1').payload, { id: 'rec-1', v: 2 })
})

test('batch blob endpoints deduplicate existing uploads and sign batch download URLs', async () => {
  const store = createMemoryStorage()
  const existingHex = 'a'.repeat(64)
  const missingHex = 'b'.repeat(64)
  store.blobs.set(`assets/${existingHex}`, 'DICM')
  store.properties.set(`assets/${existingHex}`, { size: 4, mimeType: 'application/dicom' })

  const uploadBatch = await prepareBatchUploadUrls(store.adapter, [
    { assetId: `sha256:${existingHex}`, mimeType: 'application/dicom' },
    { assetId: `sha256:${missingHex}`, mimeType: 'application/dicom' },
  ])
  assert.deepEqual(uploadBatch.items[`sha256:${existingHex}`], {
    exists: true,
    blobName: `assets/${existingHex}`,
  })
  assert.equal(uploadBatch.items[`sha256:${missingHex}`].exists, false)
  assert.match(uploadBatch.items[`sha256:${missingHex}`].url, /write=1/)
  assert.equal(uploadBatch.items[`sha256:${missingHex}`].uploadMode, 'azure-block')
  assert.equal(uploadBatch.items[`sha256:${missingHex}`].auth, 'none')

  const fastDownload = await prepareBatchDownloadUrls(
    store.adapter,
    [`sha256:${existingHex}`, `sha256:${missingHex}`],
    false,
  )
  assert.deepEqual(fastDownload.missing, [])
  assert.ok(fastDownload.urls[`sha256:${existingHex}`].url)
  assert.ok(fastDownload.urls[`sha256:${missingHex}`].url)

  const checkedDownload = await prepareBatchDownloadUrls(
    store.adapter,
    [`sha256:${existingHex}`, `sha256:${missingHex}`],
    true,
  )
  assert.deepEqual(checkedDownload.missing, [`sha256:${missingHex}`])
  assert.equal(checkedDownload.urls[`sha256:${existingHex}`].size, 4)
  assert.equal(checkedDownload.urls[`sha256:${existingHex}`].mimeType, 'application/dicom')
})

test('supports mriModel entity push, pull, snapshot, and binary 3D blob signing', async () => {
  const store = createMemoryStorage()
  const sceneHex = 'c'.repeat(64)
  const modelPayload = {
    id: 'mri3d-aug-2025',
    schemaVersion: 1,
    title: '2025-08 联合 3D 重建',
    scope: 'combined',
    linkedRecordIds: ['rec-head', 'rec-spine'],
    assets: {
      scene: {
        assetId: `sha256:${sceneHex}`,
        sha256: sceneHex,
        name: 'scene.json.gz',
        mimeType: 'application/gzip',
        role: 'scene',
      },
    },
  }

  const pushRes = await pushChangeBatch(store.adapter, 'dev-cli', [
    { opId: 'op-mri3d-1', kind: 'mriModel', id: 'mri3d-aug-2025', updatedAt: '2025-08-20T10:00:00.000Z', payload: modelPayload },
  ])
  assert.equal(pushRes.serverCursor, 1)

  const pulled = await pullJournalChanges(store.adapter, { cursor: 0, limit: 10, compact: true, includePayload: true })
  assert.equal(pulled.changes.length, 1)
  assert.equal(pulled.changes[0].kind, 'mriModel')
  assert.deepEqual(pulled.changes[0].payload.linkedRecordIds, ['rec-head', 'rec-spine'])

  const snap = await pullSnapshotPage(store.adapter, { limit: 10, includePayload: true, includeDeleted: false })
  assert.equal(snap.items.length, 1)
  assert.equal(snap.items[0].kind, 'mriModel')
  assert.equal(snap.items[0].id, 'mri3d-aug-2025')

  const uploadBatch = await prepareBatchUploadUrls(store.adapter, [
    { assetId: `sha256:${sceneHex}`, mimeType: 'application/gzip' },
  ])
  assert.equal(uploadBatch.items[`sha256:${sceneHex}`].exists, false)
  assert.match(uploadBatch.items[`sha256:${sceneHex}`].url, /write=1/)
})

test('share links lifecycle in Table Storage is isolated from journal/snapshot and enforces expiry & revocation', async () => {
  const store = createMemoryStorage()

  const created = await createShareLink(store.adapter, 3, '家人查看')
  assert.equal(created.days, 3)
  assert.equal(created.label, '家人查看')
  assert.match(created.shareCode, /^cjsh1\.[0-9a-f]{16}\.[A-Za-z0-9_-]+$/)

  // Must NOT pollute journal or snapshot queries
  const snap = await pullSnapshotPage(store.adapter, { limit: 50, includePayload: true, includeDeleted: false })
  assert.equal(snap.items.length, 0)
  const pulled = await pullJournalChanges(store.adapter, { cursor: 0, limit: 50, compact: true, includePayload: true })
  assert.equal(pulled.changes.length, 0)

  // Verify valid code & active status within window
  const ok = await verifyShareCode(store.adapter, created.shareCode)
  assert.equal(ok.status, 'valid')
  assert.equal(ok.share.id, created.id)
  assert.equal(await isShareActive(store.adapter, created.id), true)

  // Wrong secret -> invalid
  const bad = await verifyShareCode(store.adapter, `${created.shareCode.slice(0, -4)}zzzz`)
  assert.equal(bad.status, 'invalid')

  // List reports active before revocation
  const listBefore = await listShareLinks(store.adapter)
  assert.equal(listBefore.length, 1)
  assert.equal(listBefore[0].status, 'active')

  // Simulate expired row -> verifyShareCode returns 'expired' and isShareActive is false
  const expiredCreated = await createShareLink(store.adapter, 1, '已过期测试')
  const expiredRow = store.rows.get(`share:${expiredCreated.id}`)
  store.rows.set(`share:${expiredCreated.id}`, { ...expiredRow, expiresAt: '2020-01-01T00:00:00.000Z' })
  assert.equal((await verifyShareCode(store.adapter, expiredCreated.shareCode)).status, 'expired')
  assert.equal(await isShareActive(store.adapter, expiredCreated.id), false)

  // Revoke active link -> immediately inactive and verifyShareCode returns 'revoked'
  const revoked = await revokeShareLink(store.adapter, created.id)
  assert.ok(revoked)
  assert.equal(revoked.id, created.id)
  assert.ok(revoked.revokedAt)
  assert.equal(await isShareActive(store.adapter, created.id), false)
  const verifyRevoked = await verifyShareCode(store.adapter, created.shareCode)
  assert.equal(verifyRevoked.status, 'revoked')
})
