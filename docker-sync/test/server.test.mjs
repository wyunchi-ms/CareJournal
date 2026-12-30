import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { loadConfig } from '../dist/config.js'
import { createSyncServer } from '../dist/server.js'
import { DataStore, INLINE_PAYLOAD_MAX_BYTES } from '../dist/store.js'

const BASE_ENV = {
  SYNC_USERNAME: 'alice',
  SYNC_PASSWORD: 'super-secret-password-2026',
  SYNC_JWT_SECRET: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
  PORT: '0',
  HOST: '127.0.0.1',
}

async function startTestServer(extraEnv = {}, existingDataDir) {
  const ownTemp = !existingDataDir
  const dataDir = existingDataDir ?? await mkdtemp(join(tmpdir(), 'carejournal-docker-sync-'))
  const webDir = resolve(import.meta.dirname, '..', 'web')
  const config = loadConfig({ ...BASE_ENV, DATA_DIR: dataDir, WEB_DIR: webDir, ...extraEnv })
  const store = new DataStore(config.dataDir, config.maxJsonBytes)
  const server = createSyncServer(config, store)

  await new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen))
  const address = server.address()
  const baseUrl = `http://127.0.0.1:${address.port}`

  return {
    baseUrl,
    dataDir,
    async close(cleanup = ownTemp) {
      await new Promise((resolveClose) => server.close(resolveClose))
      store.close()
      if (cleanup) await rm(dataDir, { recursive: true, force: true })
    },
  }
}

async function login(baseUrl) {
  const res = await fetch(`${baseUrl}/api/v1/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: BASE_ENV.SYNC_USERNAME, password: BASE_ENV.SYNC_PASSWORD }),
  })
  assert.equal(res.status, 200)
  return res.json()
}

test('serves health, OpenAPI YAML, Swagger docs, auth, full sync lifecycle, and persistence across restart', async () => {
  const srv = await startTestServer()
  try {
    // 1. Health & Docs
    const healthRes = await fetch(`${srv.baseUrl}/api/v1/health`)
    assert.equal(healthRes.status, 200)
    const health = await healthRes.json()
    assert.equal(health.status, 'ok')
    assert.equal(health.protocol, 1)
    assert.equal(health.capabilities.transferDescriptor, true)

    const specRes = await fetch(`${srv.baseUrl}/api/v1/openapi.yaml`)
    assert.equal(specRes.status, 200)
    assert.match(await specRes.text(), /^openapi:\s*3\.0\.3/m)

    const docsRes = await fetch(`${srv.baseUrl}/api/v1/docs`)
    assert.equal(docsRes.status, 200)
    assert.match(await docsRes.text(), /SwaggerUIBundle/)

    // 2. Auth failure & success
    const badLogin = await fetch(`${srv.baseUrl}/api/v1/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'alice', password: 'wrong-password-12345' }),
    })
    assert.equal(badLogin.status, 401)

    const { token } = await login(srv.baseUrl)
    const authHeaders = { authorization: `Bearer ${token}`, 'content-type': 'application/json' }

    // 3. Push records (including one oversized entity that forces payloadUrl fallback)
    const hugeNote = 'M'.repeat(INLINE_PAYLOAD_MAX_BYTES + 2048)
    const push1 = await fetch(`${srv.baseUrl}/api/v1/sync`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        deviceId: 'dev-phone',
        lastCursor: 0,
        changes: [
          {
            opId: 'op-1',
            kind: 'record',
            id: 'rec-mri-1',
            updatedAt: '2026-08-01T10:00:00.000Z',
            payload: {
              id: 'rec-mri-1',
              sampleDate: '2026-08-01',
              reportType: '头颅核磁共振',
              hospital: '北京协和医院',
              department: '放射科',
              images: [{ name: 'slice01.dcm', mimeType: 'application/dicom' }],
              indicators: [{ rawName: '海马体积' }],
            },
          },
          {
            opId: 'op-2',
            kind: 'record',
            id: 'rec-big',
            updatedAt: '2026-08-02T10:00:00.000Z',
            payload: {
              id: 'rec-big',
              sampleDate: '2026-08-02',
              reportType: '血常规',
              hospital: '协和医院',
              images: [],
              indicators: [],
              hugeNote,
            },
          },
        ],
      }),
    })
    assert.equal(push1.status, 200)
    const push1Json = await push1.json()
    assert.equal(push1Json.serverCursor, 2)
    assert.equal(push1Json.hasRemoteChanges, false)
    assert.deepEqual(push1Json.committed, [{ opId: 'op-1', seq: 1 }, { opId: 'op-2', seq: 2 }])

    // Idempotent retry returns exact same seq
    const retry = await fetch(`${srv.baseUrl}/api/v1/sync`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        deviceId: 'dev-phone',
        lastCursor: 2,
        changes: [
          {
            opId: 'op-1',
            kind: 'record',
            id: 'rec-mri-1',
            updatedAt: '2026-08-01T10:00:00.000Z',
            payload: { id: 'rec-mri-1' },
          },
        ],
      }),
    })
    assert.equal(retry.status, 200)
    assert.deepEqual(await retry.json(), {
      committed: [{ opId: 'op-1', seq: 1 }],
      serverCursor: 2,
      hasRemoteChanges: false,
    })

    // 4. Status + Snapshot + Oversized payloadUrl download
    const statusRes = await fetch(`${srv.baseUrl}/api/v1/sync/status?cursor=1`, { headers: { authorization: `Bearer ${token}` } })
    assert.deepEqual(await statusRes.json(), { serverCursor: 2, hasChanges: true, behindCount: 1 })

    const snap1Res = await fetch(`${srv.baseUrl}/api/v1/sync/snapshot?limit=1&includePayload=true`, {
      headers: { authorization: `Bearer ${token}` },
    })
    const snap1 = await snap1Res.json()
    assert.equal(snap1.hasMore, true)
    assert.equal(snap1.items.length, 1)
    assert.ok(snap1.nextCursor)

    const snap2Res = await fetch(`${srv.baseUrl}/api/v1/sync/snapshot?limit=10&includePayload=true&cursorToken=${encodeURIComponent(snap1.nextCursor)}`, {
      headers: { authorization: `Bearer ${token}` },
    })
    const snap2 = await snap2Res.json()
    assert.equal(snap2.hasMore, false)
    assert.equal(snap2.nextCursor, null)

    const allSnap = [...snap1.items, ...snap2.items]
    const smallItem = allSnap.find((item) => item.id === 'rec-mri-1')
    const bigItem = allSnap.find((item) => item.id === 'rec-big')
    assert.equal(smallItem.payload.hospital, '北京协和医院')
    assert.equal(bigItem.payload, undefined)
    assert.ok(bigItem.payloadUrl.startsWith('/api/v1/entities/raw/'))
    const bigEntityRes = await fetch(new URL(bigItem.payloadUrl, srv.baseUrl))
    assert.equal(bigEntityRes.status, 200)
    const bigEntity = await bigEntityRes.json()
    assert.equal(bigEntity.hugeNote.length, hugeNote.length)

    // 5. Incremental pull with excludeDeviceId skips own echo
    const pullOwnRes = await fetch(`${srv.baseUrl}/api/v1/sync?cursor=0&includePayload=true&compact=true&excludeDeviceId=dev-phone`, {
      headers: { authorization: `Bearer ${token}` },
    })
    const pullOwn = await pullOwnRes.json()
    assert.equal(pullOwn.changes.length, 0)
    assert.equal(pullOwn.lastSeq, 2)

    // 6. Live record search query (immediately 200 OK!)
    const queryRes = await fetch(`${srv.baseUrl}/api/v1/records/query`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ modality: 'MRI', hasDicom: true, keyword: '协和 海马' }),
    })
    assert.equal(queryRes.status, 200)
    const queryJson = await queryRes.json()
    assert.equal(queryJson.records.length, 1)
    assert.equal(queryJson.records[0].id, 'rec-mri-1')
    assert.equal(queryJson.records[0].modality, 'MRI')
    assert.equal(queryJson.records[0].hasDicom, true)

    // 7. Restart persistence check on same DATA_DIR
    const preservedDir = srv.dataDir
    await srv.close(false)

    const restarted = await startTestServer({}, preservedDir)
    try {
      const { token: token2 } = await login(restarted.baseUrl)
      const statusAfter = await fetch(`${restarted.baseUrl}/api/v1/sync/status?cursor=0`, {
        headers: { authorization: `Bearer ${token2}` },
      })
      assert.deepEqual(await statusAfter.json(), { serverCursor: 2, hasChanges: true, behindCount: 2 })
    } finally {
      await restarted.close(true)
    }
  } catch (err) {
    await srv.close(true)
    throw err
  }
})

test('supports storage-agnostic blob streaming upload/download, SHA-256 check, Range 206, dedup, and bearer/signed modes', async () => {
  const srv = await startTestServer({ BLOB_URL_MODE: 'relative', BLOB_AUTH_MODE: 'signed' })
  try {
    const { token } = await login(srv.baseUrl)
    const authHeaders = { authorization: `Bearer ${token}`, 'content-type': 'application/json' }

    const bytes = Buffer.from('DICOM-TEST-PAYLOAD-0123456789abcdef')
    const sha256 = createHash('sha256').update(bytes).digest('hex')
    const assetId = `sha256:${sha256}`

    // Single upload negotiate
    const prepRes = await fetch(`${srv.baseUrl}/api/v1/blobs/upload`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ assetId, mimeType: 'application/dicom' }),
    })
    assert.equal(prepRes.status, 200)
    const prep = await prepRes.json()
    assert.equal(prep.alreadyExists, false)
    assert.equal(prep.uploadMode, 'put')
    assert.equal(prep.method, 'PUT')
    assert.equal(prep.auth, 'none')
    assert.ok(prep.url.startsWith(`/api/v1/blobs/raw/${sha256}?exp=`))

    // Wrong digest rejected with 400
    const badPut = await fetch(new URL(prep.url, srv.baseUrl), {
      method: 'PUT',
      headers: { 'content-type': 'application/dicom' },
      body: Buffer.from('corrupted-bytes'),
    })
    assert.equal(badPut.status, 400)

    // Valid raw streaming PUT succeeds with 201
    const goodPut = await fetch(new URL(prep.url, srv.baseUrl), {
      method: 'PUT',
      headers: { 'content-type': 'application/dicom' },
      body: bytes,
    })
    assert.equal(goodPut.status, 201)
    assert.deepEqual(await goodPut.json(), { assetId, size: bytes.byteLength, mimeType: 'application/dicom' })

    // Batch upload dedup detects existing blob and returns upload target only for missing blob
    const missingHex = 'f'.repeat(64)
    const batchUploadRes = await fetch(`${srv.baseUrl}/api/v1/blobs/upload-batch`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        assets: [
          { assetId, mimeType: 'application/dicom' },
          { assetId: `sha256:${missingHex}`, mimeType: 'image/jpeg' },
        ],
      }),
    })
    const batchUpload = await batchUploadRes.json()
    assert.equal(batchUpload.items[assetId].exists, true)
    assert.equal(batchUpload.items[`sha256:${missingHex}`].exists, false)
    assert.equal(batchUpload.items[`sha256:${missingHex}`].uploadMode, 'put')

    // Batch download URLs with checkExists=true
    const batchDlRes = await fetch(`${srv.baseUrl}/api/v1/blobs/download-urls`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ assetIds: [assetId, `sha256:${missingHex}`], checkExists: true }),
    })
    const batchDl = await batchDlRes.json()
    assert.deepEqual(batchDl.missing, [`sha256:${missingHex}`])
    assert.equal(batchDl.urls[assetId].size, bytes.byteLength)
    assert.equal(batchDl.urls[assetId].mimeType, 'application/dicom')

    // Full download without Bearer header (uses signed query URL)
    const fullRes = await fetch(new URL(batchDl.urls[assetId].url, srv.baseUrl))
    assert.equal(fullRes.status, 200)
    assert.equal(fullRes.headers.get('content-type'), 'application/dicom')
    assert.deepEqual(Buffer.from(await fullRes.arrayBuffer()), bytes)

    // Partial HTTP Range download (206)
    const rangeRes = await fetch(new URL(batchDl.urls[assetId].url, srv.baseUrl), {
      headers: { range: 'bytes=0-4' },
    })
    assert.equal(rangeRes.status, 206)
    assert.equal(rangeRes.headers.get('content-range'), `bytes 0-4/${bytes.byteLength}`)
    assert.equal(await rangeRes.text(), 'DICOM')
  } finally {
    await srv.close(true)
  }

  // Also test BLOB_AUTH_MODE=bearer (clean URLs without ?exp&sig)
  const bearerSrv = await startTestServer({ BLOB_URL_MODE: 'relative', BLOB_AUTH_MODE: 'bearer' })
  try {
    const { token } = await login(bearerSrv.baseUrl)
    const payload = Buffer.from('hello-bearer-blob')
    const sha256 = createHash('sha256').update(payload).digest('hex')
    const assetId = `sha256:${sha256}`

    const prepRes = await fetch(`${bearerSrv.baseUrl}/api/v1/blobs/upload`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ assetId, mimeType: 'text/plain' }),
    })
    const prep = await prepRes.json()
    assert.equal(prep.url, `/api/v1/blobs/raw/${sha256}`)
    assert.equal(prep.auth, 'bearer')

    // Unauthorized PUT rejected with 401
    const unauth = await fetch(new URL(prep.url, bearerSrv.baseUrl), { method: 'PUT', body: payload })
    assert.equal(unauth.status, 401)

    // Authorized PUT succeeds
    const authPut = await fetch(new URL(prep.url, bearerSrv.baseUrl), {
      method: 'PUT',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'text/plain' },
      body: payload,
    })
    assert.equal(authPut.status, 201)

    const dlMetaRes = await fetch(`${bearerSrv.baseUrl}/api/v1/blobs/${encodeURIComponent(assetId)}`, {
      headers: { authorization: `Bearer ${token}` },
    })
    const dlMeta = await dlMetaRes.json()
    assert.equal(dlMeta.url, `/api/v1/blobs/raw/${sha256}`)
    assert.equal(dlMeta.auth, 'bearer')

    const dlRes = await fetch(new URL(dlMeta.url, bearerSrv.baseUrl), {
      headers: { authorization: `Bearer ${token}` },
    })
    assert.equal(dlRes.status, 200)
    assert.equal(await dlRes.text(), 'hello-bearer-blob')
  } finally {
    await bearerSrv.close(true)
  }
})

test('advertises mriModels capability and syncs mriModel metadata + gzip/glb binary assets', async () => {
  const srv = await startTestServer({ BLOB_URL_MODE: 'relative', BLOB_AUTH_MODE: 'signed' })
  try {
    const health = await (await fetch(`${srv.baseUrl}/api/v1/health`)).json()
    assert.equal(health.capabilities.mriModels, true)

    const { token } = await login(srv.baseUrl)
    const authHeaders = { authorization: `Bearer ${token}`, 'content-type': 'application/json' }

    const gzipBytes = Buffer.from('synthetic-gzip-scene-payload')
    const sha256 = createHash('sha256').update(gzipBytes).digest('hex')
    const assetId = `sha256:${sha256}`

    const prep = await (await fetch(`${srv.baseUrl}/api/v1/blobs/upload`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ assetId, mimeType: 'application/gzip' }),
    })).json()
    assert.equal(prep.alreadyExists, false)
    const putRes = await fetch(new URL(prep.url, srv.baseUrl), {
      method: 'PUT',
      headers: { 'content-type': 'application/gzip' },
      body: gzipBytes,
    })
    assert.equal(putRes.status, 201)

    const pushRes = await fetch(`${srv.baseUrl}/api/v1/sync`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        deviceId: 'dev-publish-cli',
        lastCursor: 0,
        changes: [{
          opId: 'op-mri3d-pub-1',
          kind: 'mriModel',
          id: 'mri3d-2025-08',
          updatedAt: '2025-08-20T12:00:00.000Z',
          payload: {
            id: 'mri3d-2025-08',
            schemaVersion: 1,
            title: '2025-08 联合 3D 重建',
            scope: 'combined',
            linkedRecordIds: ['rec-head', 'rec-spine'],
            assets: {
              scene: { assetId, sha256, name: 'scene.json.gz', mimeType: 'application/gzip', role: 'scene' },
            },
          },
        }],
      }),
    })
    assert.equal(pushRes.status, 200)

    const snap = await (await fetch(`${srv.baseUrl}/api/v1/sync/snapshot?limit=50&includePayload=true`, {
      headers: { authorization: `Bearer ${token}` },
    })).json()
    const item = snap.items.find((entry) => entry.kind === 'mriModel' && entry.id === 'mri3d-2025-08')
    assert.ok(item)
    assert.deepEqual(item.payload.linkedRecordIds, ['rec-head', 'rec-spine'])
  } finally {
    await srv.close(true)
  }
})

test('time-limited read-only share links: create, list, redeem, enforce read-only 403, and revoke immediately', async () => {
  const srv = await startTestServer()
  try {
    const health = await (await fetch(`${srv.baseUrl}/api/v1/health`)).json()
    assert.equal(health.capabilities.shareLinks, true)

    const { token: ownerToken } = await login(srv.baseUrl)
    const ownerHeaders = { authorization: `Bearer ${ownerToken}`, 'content-type': 'application/json' }

    // Seed one record so guest has data to read
    const seedRes = await fetch(`${srv.baseUrl}/api/v1/sync`, {
      method: 'POST',
      headers: ownerHeaders,
      body: JSON.stringify({
        deviceId: 'owner-dev',
        lastCursor: 0,
        changes: [{
          opId: 'op-share-seed-1',
          kind: 'record',
          id: 'rec-shared-1',
          updatedAt: '2026-08-10T09:00:00.000Z',
          payload: { id: 'rec-shared-1', sampleDate: '2026-08-10', reportType: '血常规', hospital: '协和医院', images: [], indicators: [] },
        }],
      }),
    })
    assert.equal(seedRes.status, 200)

    // Invalid days rejected
    const badDays = await fetch(`${srv.baseUrl}/api/v1/shares`, {
      method: 'POST',
      headers: ownerHeaders,
      body: JSON.stringify({ days: 0 }),
    })
    assert.equal(badDays.status, 400)

    const tooManyDays = await fetch(`${srv.baseUrl}/api/v1/shares`, {
      method: 'POST',
      headers: ownerHeaders,
      body: JSON.stringify({ days: 400 }),
    })
    assert.equal(tooManyDays.status, 400)

    // Create a 3-day share link
    const createRes = await fetch(`${srv.baseUrl}/api/v1/shares`, {
      method: 'POST',
      headers: ownerHeaders,
      body: JSON.stringify({ days: 3, label: '给主治医生复查' }),
    })
    assert.equal(createRes.status, 201)
    const created = await createRes.json()
    assert.equal(created.days, 3)
    assert.equal(created.label, '给主治医生复查')
    assert.match(created.shareCode, /^cjsh1\.[0-9a-f]{16}\.[A-Za-z0-9_-]+$/)
    assert.ok(created.sharePath.includes('#share='))

    // List share links never leaks secret/code
    const listRes = await fetch(`${srv.baseUrl}/api/v1/shares`, { headers: { authorization: `Bearer ${ownerToken}` } })
    assert.equal(listRes.status, 200)
    const listed = await listRes.json()
    assert.equal(listed.shares.length, 1)
    assert.equal(listed.shares[0].id, created.id)
    assert.equal(listed.shares[0].status, 'active')
    assert.equal('shareCode' in listed.shares[0], false)
    assert.equal('secretHash' in listed.shares[0], false)

    // Wrong code -> 401
    const wrongCode = await fetch(`${srv.baseUrl}/api/v1/shares/redeem`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ shareCode: `${created.shareCode.slice(0, -4)}AAAA` }),
    })
    assert.equal(wrongCode.status, 401)

    // Redeem valid share code -> read-only share token
    const redeemRes = await fetch(`${srv.baseUrl}/api/v1/shares/redeem`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ shareCode: created.shareCode }),
    })
    assert.equal(redeemRes.status, 200)
    const redeemed = await redeemRes.json()
    assert.equal(redeemed.readonly, true)
    assert.equal(redeemed.shareId, created.id)
    assert.equal(redeemed.label, '给主治医生复查')
    assert.ok(redeemed.token)

    const shareHeaders = { authorization: `Bearer ${redeemed.token}`, 'content-type': 'application/json' }

    // Guest can read status, sync journal, and snapshot
    const guestStatus = await fetch(`${srv.baseUrl}/api/v1/sync/status?cursor=0`, { headers: shareHeaders })
    assert.equal(guestStatus.status, 200)
    assert.equal((await guestStatus.json()).serverCursor, 1)

    const guestSnap = await fetch(`${srv.baseUrl}/api/v1/sync/snapshot?limit=10&includePayload=true`, { headers: shareHeaders })
    assert.equal(guestSnap.status, 200)
    const guestSnapJson = await guestSnap.json()
    assert.equal(guestSnapJson.items.length, 1)
    assert.equal(guestSnapJson.items[0].id, 'rec-shared-1')

    // Guest CANNOT write or manage shares (all 403)
    const guestPush = await fetch(`${srv.baseUrl}/api/v1/sync`, {
      method: 'POST',
      headers: shareHeaders,
      body: JSON.stringify({ deviceId: 'guest', lastCursor: 1, changes: [] }),
    })
    assert.equal(guestPush.status, 403)

    const guestBlobUpload = await fetch(`${srv.baseUrl}/api/v1/blobs/upload`, {
      method: 'POST',
      headers: shareHeaders,
      body: JSON.stringify({ assetId: `sha256:${'a'.repeat(64)}`, mimeType: 'image/png' }),
    })
    assert.equal(guestBlobUpload.status, 403)

    const guestCreateShare = await fetch(`${srv.baseUrl}/api/v1/shares`, {
      method: 'POST',
      headers: shareHeaders,
      body: JSON.stringify({ days: 7 }),
    })
    assert.equal(guestCreateShare.status, 403)

    const guestListShares = await fetch(`${srv.baseUrl}/api/v1/shares`, { headers: shareHeaders })
    assert.equal(guestListShares.status, 403)

    const guestRevokeShare = await fetch(`${srv.baseUrl}/api/v1/shares/${created.id}/revoke`, {
      method: 'POST',
      headers: shareHeaders,
    })
    assert.equal(guestRevokeShare.status, 403)

    // Owner revokes share link -> immediate invalidation
    const revokeRes = await fetch(`${srv.baseUrl}/api/v1/shares/${created.id}/revoke`, {
      method: 'POST',
      headers: ownerHeaders,
    })
    assert.equal(revokeRes.status, 200)
    const revoked = await revokeRes.json()
    assert.equal(revoked.id, created.id)
    assert.ok(revoked.revokedAt)

    // Existing share token is immediately rejected
    const afterRevoke = await fetch(`${srv.baseUrl}/api/v1/sync/status?cursor=0`, { headers: shareHeaders })
    assert.equal(afterRevoke.status, 401)

    // Re-redeeming revoked share code returns 410 Gone
    const redeemRevoked = await fetch(`${srv.baseUrl}/api/v1/shares/redeem`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ shareCode: created.shareCode }),
    })
    assert.equal(redeemRevoked.status, 410)
  } finally {
    await srv.close(true)
  }
})
