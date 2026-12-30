import { webcrypto } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { openBrowserProfile } from '../services/browserCloudProfile'
import { repository } from '../db/repository'
import { normalizedEndpoint } from '../services/cloudEndpoint'
import {
  checkCloudSyncStatus,
  clearCloudSessionCache,
  downloadCloudAsset,
  synchronizeCloud,
} from '../services/cloudSync'

afterEach(async () => {
  repository.setCloudSyncEnabled(false)
  clearCloudSessionCache()
  vi.unstubAllGlobals()
  for (const kind of ['record', 'asset', 'syncTombstone', 'cloudOutbox', 'cloudSyncState'] as const) {
    await repository.replaceKind(kind, [])
  }
})

function binaryResponse(bytes: Uint8Array<ArrayBuffer>, mimeType: string) {
  const response = new Response(bytes, { headers: { 'content-type': mimeType } })
  // Node's Response returns a Blob from a different realm than jsdom's FileReader.
  vi.spyOn(response, 'blob').mockResolvedValue(new Blob([bytes], { type: mimeType }))
  return response
}

describe('cloud sync protocol upgrades', () => {
  it('uses snapshot bootstrap, inline compact pull, status probe, generic PUT batch upload dedup, and push pull-skip', async () => {
    vi.stubGlobal('crypto', webcrypto)
    repository.setCloudSyncEnabled(true)
    const profile = { endpoint: 'https://clinic.example', username: 'fast-sync' }
    await openBrowserProfile(profile, { value: 'test-token', expiresAt: Date.now() + 60_000 })
    const timestamp = '2026-08-01T00:00:00.000Z'
    const remoteRecord = {
      id: 'rec-remote', reportType: 'MRI', sampleDate: '2026-08-01',
      images: [], indicators: [], linkedEventIds: [], fingerprint: 'fp-1',
      ocrStatus: 'completed', ocrAttempts: 1, createdAt: timestamp, updatedAt: timestamp,
    }
    const deltaRecord = { ...remoteRecord, id: 'rec-delta', updatedAt: '2026-08-02T00:00:00.000Z' }
    const calls: string[] = []
    let uploadedHeaders: Record<string, string> | undefined
    let uploadedBytes: Uint8Array | undefined
    let mode: 'snapshot' | 'delta' | 'push' | 'legacy-fallback' = 'snapshot'

    const fetch = vi.fn(async (url: string, init?: RequestInit) => {
      const parsed = new URL(url)
      calls.push(`${init?.method ?? 'GET'} ${parsed.pathname}${parsed.search}`)
      if (parsed.pathname.endsWith('/sync/snapshot')) {
        if (mode === 'legacy-fallback') return new Response('Not found', { status: 404 })
        return Response.json({
          serverCursor: 20,
          headCursor: 20,
          hasMore: false,
          items: [{ kind: 'record', id: remoteRecord.id, updatedAt: timestamp, payload: remoteRecord }],
        })
      }
      if (parsed.pathname.endsWith('/sync/status')) {
        return Response.json({ serverCursor: 23, protocol: 1 })
      }
      if (parsed.pathname.endsWith('/sync') && (init?.method ?? 'GET') === 'GET') {
        if (mode === 'push') throw new Error('Should skip follow-up GET /sync when hasRemoteChanges is false')
        expect(parsed.searchParams.get('includePayload')).toBe('true')
        expect(parsed.searchParams.get('compact')).toBe('true')
        expect(parsed.searchParams.get('excludeDeviceId')).toBeTruthy()
        if (mode === 'delta') {
          return Response.json({
            changes: [{ seq: 23, kind: 'record', id: deltaRecord.id, updatedAt: deltaRecord.updatedAt, deleted: false, payload: deltaRecord }],
            lastSeq: 23,
            serverCursor: 23,
            hasMore: false,
          })
        }
        return Response.json({
          changes: [{ seq: 1, kind: 'record', id: remoteRecord.id, updatedAt: timestamp, deleted: false, payload: remoteRecord }],
          lastSeq: 1,
          serverCursor: 1,
          hasMore: false,
        })
      }
      if (parsed.pathname.endsWith('/blobs/upload-batch')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as { assets: Array<{ assetId: string }> }
        return Response.json({
          items: Object.fromEntries(body.assets.map((item, idx) => [
            item.assetId,
            idx === 0
              ? { exists: true, size: 3 }
              : {
                exists: false,
                url: `https://storage.custom.example/bucket/${item.assetId}`,
                headers: { 'x-custom-token': 'abc' },
              },
          ])),
        })
      }
      if (parsed.hostname === 'storage.custom.example') {
        uploadedHeaders = Object.fromEntries(new Headers(init?.headers).entries())
        uploadedBytes = init?.body instanceof Uint8Array ? init.body : undefined
        return new Response('', { status: 200 })
      }
      if (parsed.pathname.endsWith('/sync') && init?.method === 'POST') {
        const body = JSON.parse(String(init.body ?? '{}')) as { lastCursor?: number; changes: Array<{ opId: string }> }
        expect(body.lastCursor).toBe(23)
        return Response.json({
          committed: body.changes.map(({ opId }, index) => ({ opId, seq: 24 + index })),
          serverCursor: 23 + body.changes.length,
          hasRemoteChanges: false,
        })
      }
      throw new Error(`Unexpected request: ${init?.method ?? 'GET'} ${url}`)
    })
    vi.stubGlobal('fetch', fetch)

    // 1. Fresh device (cursor 0) uses /sync/snapshot and skips per-entity blob fetches
    await expect(synchronizeCloud()).resolves.toMatchObject({ sent: 0, received: 1, cursor: 20, skippedAssets: 0 })
    expect(calls.some((call) => call.includes('/sync/snapshot'))).toBe(true)
    expect(calls.some((call) => call.includes('/sync?'))).toBe(false)
    expect(await repository.get('record', 'rec-remote')).toMatchObject({ id: 'rec-remote' })

    // 2. Lightweight status probe reports 3 pending remote changes
    await expect(checkCloudSyncStatus()).resolves.toEqual({
      localCursor: 20, serverCursor: 23, hasChanges: true, behindCount: 3,
    })

    // 3. Incremental pull uses inline=1&compact=1&excludeDeviceId and skips payload GETs
    calls.length = 0
    mode = 'delta'
    await expect(synchronizeCloud()).resolves.toMatchObject({ sent: 0, received: 1, cursor: 23 })
    expect(calls).toHaveLength(1)
    expect(await repository.get('record', 'rec-delta')).toMatchObject({ id: 'rec-delta' })

    // 4. Batch upload dedup skips existing blob and uses generic direct PUT to arbitrary external URL
    calls.length = 0
    mode = 'push'
    const [a1, a2] = ['1', '2'].map((d) => ({
      id: `sha256:${d.repeat(64)}`, name: `${d}.pdf`, mimeType: 'application/pdf',
      dataUrl: 'data:application/pdf;base64,AQID', sha256: d.repeat(64), createdAt: timestamp, updatedAt: timestamp,
    }))
    await repository.put('asset', a1.id, a1)
    await repository.put('asset', a2.id, a2)

    await expect(synchronizeCloud()).resolves.toMatchObject({ sent: 2, received: 0, cursor: 25, skippedAssets: 1 })
    expect(calls.some((call) => call.startsWith('POST /api/v1/blobs/upload-batch'))).toBe(true)
    expect(calls.filter((call) => call.includes('/bucket/sha256:1'))).toHaveLength(0)
    expect(calls.filter((call) => call.includes('/bucket/sha256:2'))).toEqual([`PUT /bucket/${a2.id}`])
    expect(uploadedHeaders?.['content-type']).toBe('application/pdf')
    expect(uploadedHeaders?.['x-custom-token']).toBe('abc')
    expect(uploadedHeaders?.['x-ms-version']).toBeUndefined()
    expect(uploadedHeaders?.authorization).toBeUndefined()
    expect(Array.from(uploadedBytes ?? [])).toEqual([1, 2, 3])
    expect(calls.some((call) => call.includes('/sync?'))).toBe(false)

    // 5. Older server returning 404 for /sync/snapshot transparently falls back to /sync
    calls.length = 0
    mode = 'legacy-fallback'
    await repository.setCloudSyncState({ cursor: 0, cloudMergeVersion: 3, bootstrapped: true, deviceId: 'dev-1' })
    await expect(synchronizeCloud()).resolves.toMatchObject({ sent: 0, received: 1, cursor: 1 })
    expect(calls.some((call) => call.includes('/sync/snapshot'))).toBe(true)
    expect(calls.some((call) => call.includes('/sync?'))).toBe(true)
  })

  it('supports relative backend-served URLs with bearer auth, cross-origin safety, and legacy Azure SAS compatibility', async () => {
    vi.stubGlobal('crypto', webcrypto)
    expect(normalizedEndpoint('http://192.168.1.50:8787/')).toBe('http://192.168.1.50:8787')
    expect(normalizedEndpoint('https://vm.example.com/sync/')).toBe('https://vm.example.com/sync')
    expect(() => normalizedEndpoint('ftp://vm.example.com')).toThrow()

    repository.setCloudSyncEnabled(true)
    const timestamp = '2026-08-05T00:00:00.000Z'
    const assetA = {
      id: `sha256:${'a'.repeat(64)}`, name: 'self-hosted.jpg', mimeType: 'image/jpeg',
      dataUrl: 'data:image/jpeg;base64,AQID', sha256: 'a'.repeat(64), createdAt: timestamp, updatedAt: timestamp,
    }
    const assetB = {
      id: `sha256:${'b'.repeat(64)}`, name: 'azure-legacy.dcm', mimeType: 'application/dicom',
      dataUrl: 'data:application/dicom;base64,BAUG', sha256: 'b'.repeat(64), createdAt: timestamp, updatedAt: timestamp,
    }
    const remoteRecord = {
      id: 'rec-rel', reportType: 'CT', sampleDate: '2026-08-05',
      images: [], indicators: [], linkedEventIds: [], fingerprint: 'fp-rel',
      ocrStatus: 'completed', ocrAttempts: 1, createdAt: timestamp, updatedAt: timestamp,
    }

    const seen: Array<{ method: string; url: string; auth?: string; contentType?: string }> = []
    const fetch = vi.fn(async (url: string, init?: RequestInit) => {
      const headers = new Headers(init?.headers)
      const method = init?.method ?? 'GET'
      seen.push({
        method,
        url,
        auth: headers.get('authorization') ?? undefined,
        contentType: headers.get('content-type') ?? undefined,
      })
      const parsed = new URL(url)
      if (parsed.pathname === '/api/v1/blobs/upload-batch') {
        return Response.json({
          items: {
            [assetA.id]: {
              exists: false,
              url: `/api/v1/blobs/raw/${'a'.repeat(64)}`,
              auth: 'bearer',
            },
            [assetB.id]: {
              exists: false,
              url: `https://acct.blob.core.windows.net/carejournal/assets/${'b'.repeat(64)}?sp=cw&sr=b&se=2027-01-01T00:00:00Z&sig=fake`,
            },
          },
        })
      }
      if (parsed.pathname === `/api/v1/blobs/raw/${'a'.repeat(64)}` && method === 'PUT') {
        return new Response('', { status: 201 })
      }
      if (parsed.hostname === 'acct.blob.core.windows.net') {
        return new Response('', { status: 201 })
      }
      if (parsed.pathname === '/api/v1/sync' && method === 'POST') {
        const body = JSON.parse(String(init?.body ?? '{}')) as { changes: Array<{ opId: string }> }
        return Response.json({
          committed: body.changes.map(({ opId }, idx) => ({ opId, seq: idx + 1 })),
          serverCursor: body.changes.length,
          hasRemoteChanges: true,
        })
      }
      if (parsed.pathname === '/api/v1/sync/snapshot') {
        return Response.json({
          serverCursor: 2,
          headCursor: 2,
          hasMore: false,
          nextCursor: null,
          items: [{
            seq: 2, kind: 'record', id: remoteRecord.id, deleted: false, updatedAt: timestamp,
            payloadUrl: '/api/v1/entities/raw/rec-rel',
            payloadAuth: 'bearer',
          }],
        })
      }
      if (parsed.pathname === '/api/v1/entities/raw/rec-rel') {
        return Response.json(remoteRecord)
      }
      if (parsed.pathname === `/api/v1/blobs/${encodeURIComponent(assetA.id)}`) {
        return Response.json({ url: `/api/v1/blobs/raw/${'a'.repeat(64)}`, auth: 'bearer' })
      }
      if (parsed.pathname === `/api/v1/blobs/raw/${'a'.repeat(64)}` && method === 'GET') {
        return binaryResponse(Uint8Array.of(9, 8, 7), 'image/jpeg')
      }
      if (parsed.pathname === `/api/v1/blobs/${encodeURIComponent(assetB.id)}`) {
        return Response.json({ url: 'https://thirdparty.example/files/b', auth: 'bearer' })
      }
      if (parsed.hostname === 'thirdparty.example') {
        return binaryResponse(Uint8Array.of(4, 5, 6), 'application/dicom')
      }
      throw new Error(`Unexpected request: ${method} ${url}`)
    })
    vi.stubGlobal('fetch', fetch)

    // Use existing active browser profile (openBrowserProfile only allows one open workspace per process)
    await repository.setCloudSyncState({ cursor: 0, cloudMergeVersion: 3, bootstrapped: true, deviceId: 'dev-rel' })
    await repository.put('asset', assetA.id, assetA)
    await repository.put('asset', assetB.id, assetB)

    await expect(synchronizeCloud()).resolves.toMatchObject({ sent: 2, received: 1, cursor: 2 })

    // Relative backend upload resolved against endpoint with Bearer auth & single PUT
    const relUpload = seen.find((entry) => entry.method === 'PUT' && entry.url.endsWith(`/api/v1/blobs/raw/${'a'.repeat(64)}`))
    expect(relUpload).toMatchObject({ auth: 'Bearer test-token', contentType: 'image/jpeg' })

    // Legacy Azure Blob SAS URL automatically used azure-block (comp=block + comp=blocklist)
    const azureCalls = seen.filter((entry) => entry.url.startsWith('https://acct.blob.core.windows.net/'))
    expect(azureCalls.map((entry) => new URL(entry.url).searchParams.get('comp'))).toEqual(['block', 'blocklist'])

    // Relative payloadUrl fetched with same-origin Bearer auth
    const payloadFetch = seen.find((entry) => entry.url.endsWith('/api/v1/entities/raw/rec-rel'))
    expect(payloadFetch?.auth).toBe('Bearer test-token')
    expect(await repository.get('record', 'rec-rel')).toMatchObject({ id: 'rec-rel' })

    // Relative backend download attaches Bearer auth on same-origin
    await repository.put('asset', assetA.id, { ...assetA, dataUrl: '', pendingSync: true })
    await downloadCloudAsset(assetA.id)
    const relDownload = seen.find((entry) => entry.method === 'GET' && entry.url.endsWith(`/api/v1/blobs/raw/${'a'.repeat(64)}`))
    expect(relDownload?.auth).toBe('Bearer test-token')

    // Cross-origin download NEVER leaks sync Bearer token even if auth: 'bearer' is set
    await repository.put('asset', assetB.id, { ...assetB, dataUrl: '', pendingSync: true })
    await downloadCloudAsset(assetB.id)
    const externalDownload = seen.find((entry) => entry.url === 'https://thirdparty.example/files/b')
    expect(externalDownload?.auth).toBeUndefined()
  })

  it('reports monotonic determinate progress across paginated pull and snapshot with totalItems', async () => {
    vi.stubGlobal('crypto', webcrypto)
    repository.setCloudSyncEnabled(true)
    const timestamp = '2026-08-05T00:00:00.000Z'
    const mkRecord = (id: string) => ({
      id, reportType: '血常规', sampleDate: '2026-08-05',
      images: [], indicators: [], linkedEventIds: [], fingerprint: id,
      ocrStatus: 'completed', ocrAttempts: 1, createdAt: timestamp, updatedAt: timestamp,
    })

    // 1. Paginated delta pull reports cursor-based determinate count across pages
    await repository.setCloudSyncState({ cursor: 10, cloudMergeVersion: 3, bootstrapped: true, deviceId: 'dev-prog' })
    const pullUpdates: Array<{ message: string; count?: { done: number; total: number } }> = []
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      const parsed = new URL(url)
      if (parsed.pathname.endsWith('/sync')) {
        const cursor = Number(parsed.searchParams.get('cursor'))
        if (cursor === 10) {
          return Response.json({
            changes: [{ seq: 12, kind: 'record', id: 'p1', updatedAt: timestamp, deleted: false, payload: mkRecord('p1') }],
            lastSeq: 12,
            serverCursor: 14,
            hasMore: true,
          })
        }
        return Response.json({
          changes: [{ seq: 14, kind: 'record', id: 'p2', updatedAt: timestamp, deleted: false, payload: mkRecord('p2') }],
          lastSeq: 14,
          serverCursor: 14,
          hasMore: false,
        })
      }
      throw new Error(`Unexpected request: ${url}`)
    }))
    await synchronizeCloud(undefined, (update) => pullUpdates.push(update))
    expect(pullUpdates).toEqual(expect.arrayContaining([
      expect.objectContaining({ message: '正在合并到本机', count: { done: 2, total: 4 } }),
      expect.objectContaining({ message: '正在保存同步进度', count: { done: 2, total: 4 } }),
      expect.objectContaining({ message: '正在合并到本机', count: { done: 4, total: 4 } }),
      expect.objectContaining({ message: '正在保存同步进度', count: { done: 4, total: 4 } }),
    ]))

    // 2. Snapshot pull uses backend totalItems for determinate progress
    await repository.setCloudSyncState({ cursor: 0, cloudMergeVersion: 3, bootstrapped: true, deviceId: 'dev-prog' })
    const snapUpdates: Array<{ message: string; count?: { done: number; total: number } }> = []
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      const parsed = new URL(url)
      if (parsed.pathname.endsWith('/sync/snapshot')) {
        if (!parsed.searchParams.get('cursorToken')) {
          return Response.json({
            items: [{ seq: 1, kind: 'record', id: 's1', updatedAt: timestamp, deleted: false, payload: mkRecord('s1') }],
            serverCursor: 2,
            headCursor: 2,
            totalItems: 2,
            hasMore: true,
            nextCursor: 'tok-1',
          })
        }
        return Response.json({
          items: [{ seq: 2, kind: 'record', id: 's2', updatedAt: timestamp, deleted: false, payload: mkRecord('s2') }],
          serverCursor: 2,
          headCursor: 2,
          hasMore: false,
          nextCursor: null,
        })
      }
      throw new Error(`Unexpected request: ${url}`)
    }))
    await synchronizeCloud(undefined, (update) => snapUpdates.push(update))
    expect(snapUpdates).toEqual(expect.arrayContaining([
      expect.objectContaining({ message: '正在合并到本机', count: { done: 1, total: 2 } }),
      expect.objectContaining({ message: '正在合并到本机', count: { done: 2, total: 2 } }),
    ]))

    // 3. Snapshot pull without backend totalItems still reports live processed count
    await repository.setCloudSyncState({ cursor: 0, cloudMergeVersion: 3, bootstrapped: true, deviceId: 'dev-prog' })
    const legacySnapUpdates: Array<{ message: string; processed?: number; count?: { done: number; total: number } }> = []
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      const parsed = new URL(url)
      if (parsed.pathname.endsWith('/sync/snapshot')) {
        if (!parsed.searchParams.get('cursorToken')) {
          return Response.json({
            items: [{ seq: 1, kind: 'record', id: 's1', updatedAt: timestamp, deleted: false, payload: mkRecord('s1') }],
            serverCursor: 2,
            headCursor: 2,
            hasMore: true,
            nextCursor: 'tok-1',
          })
        }
        return Response.json({
          items: [{ seq: 2, kind: 'record', id: 's2', updatedAt: timestamp, deleted: false, payload: mkRecord('s2') }],
          serverCursor: 2,
          headCursor: 2,
          hasMore: false,
          nextCursor: null,
        })
      }
      throw new Error(`Unexpected request: ${url}`)
    }))
    await synchronizeCloud(undefined, (update) => legacySnapUpdates.push(update))
    expect(legacySnapUpdates).toEqual(expect.arrayContaining([
      expect.objectContaining({ message: '正在合并到本机', processed: 1 }),
      expect.objectContaining({ message: '正在合并到本机', count: { done: 2, total: 2 } }),
    ]))
  })

  it('backfills mriModel entities via snapshot when upgrading from cloudMergeVersion 2', async () => {
    vi.stubGlobal('crypto', webcrypto)
    repository.setCloudSyncEnabled(true)
    const timestamp = '2026-12-30T00:00:00.000Z'
    const mriModel = {
      id: 'mri-backfill-1',
      schemaVersion: 1,
      title: '2026-11-27 头颅与脊柱 3D 核磁模型',
      studyDate: '2026-11-27',
      scope: 'combined',
      linkedRecordIds: ['rec-head-1'],
      assets: {},
      regions: [],
      createdAt: timestamp,
      updatedAt: timestamp,
    }
    await repository.setCloudSyncState({ cursor: 10305, cloudMergeVersion: 2, bootstrapped: true, deviceId: 'dev-upgrade' })
    const seenUrls: string[] = []
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      seenUrls.push(url)
      const parsed = new URL(url)
      if (parsed.pathname.endsWith('/sync/status')) {
        return Response.json({ serverCursor: 10305, hasChanges: Number(parsed.searchParams.get('cursor')) < 10305, behindCount: 1 })
      }
      if (parsed.pathname.endsWith('/sync/snapshot')) {
        return Response.json({
          items: [{ seq: 9001, kind: 'mriModel', id: mriModel.id, updatedAt: timestamp, deleted: false, payload: mriModel }],
          serverCursor: 10305,
          headCursor: 10305,
          totalItems: 1,
          hasMore: false,
          nextCursor: null,
        })
      }
      throw new Error(`Unexpected request: ${url}`)
    }))

    const { checkCloudSyncStatus } = await import('../services/cloudSync')
    const status = await checkCloudSyncStatus()
    expect(status?.localCursor).toBe(0)
    expect(status?.hasChanges).toBe(true)

    const result = await synchronizeCloud()
    expect(result.received).toBe(1)
    expect(result.cursor).toBe(10305)
    expect(seenUrls.some((u) => u.includes('/sync/snapshot'))).toBe(true)
    expect(await repository.get('mriModel', mriModel.id)).toMatchObject({ id: mriModel.id, title: mriModel.title })
    expect(await repository.getCloudSyncState()).toMatchObject({ cursor: 10305, cloudMergeVersion: 3 })
  })
})
