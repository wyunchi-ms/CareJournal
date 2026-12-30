import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  addHarmonyEventListener,
  fetchHarmonyCloud,
  getHarmonyBridge,
  isHarmonyPlatform,
  parseHarmonyResult,
  type HarmonyBridgeApi,
} from '../platform/harmonyBridge'
import { lanSyncTransport } from '../services/lanSyncTransport'
import { repository } from '../db/repository'
import { getSecureCloudCredentials, removeSecureCloudCredentials, setSecureCloudCredentials } from '../services/secureCloudCredentials'
import { clearCloudSessionCache, downloadCloudAsset, synchronizeCloud, testCloudConnection } from '../services/cloudSync'

function mockBridge(): HarmonyBridgeApi {
  return {
    getPlatformInfo: vi.fn(),
    appReady: vi.fn(async () => undefined),
    exitApp: vi.fn(async () => undefined),
    listEntities: vi.fn(async () => '[]'),
    putEntity: vi.fn(async () => undefined),
    putEntities: vi.fn(async () => undefined),
    removeEntity: vi.fn(async () => undefined),
    replaceEntities: vi.fn(async () => undefined),
    removeCompletedOcrJobs: vi.fn(async () => undefined),
    persistImage: vi.fn(async () => '{}'),
    readImage: vi.fn(async () => '{}'),
    garbageCollectImages: vi.fn(async () => 0),
    pickFiles: vi.fn(async () => '[]'),
    saveFile: vi.fn(async () => ''),
    httpPost: vi.fn(async () => '{}'),
    cloudCredentialsGet: vi.fn(async () => ''),
    cloudCredentialsSet: vi.fn(async () => undefined),
    cloudCredentialsRemove: vi.fn(async () => undefined),
    cloudRequest: vi.fn(async () => JSON.stringify({ status: 200, bodyBase64: '' })),
    lanStart: vi.fn(async () => '{}'),
    lanStop: vi.fn(async () => undefined),
    lanRefresh: vi.fn(async () => undefined),
    lanListPeers: vi.fn(async () => '{"peers":[]}'),
    lanSendSync: vi.fn(async () => '{}'),
    lanSetTransferActive: vi.fn(async () => undefined),
    lanCompleteSync: vi.fn(async () => undefined),
    lanRejectSync: vi.fn(async () => undefined),
  }
}

afterEach(async () => {
  await lanSyncTransport.stop().catch(() => undefined)
  clearCloudSessionCache()
  vi.unstubAllGlobals()
  delete window.CareJournalHarmony
})

describe('HarmonyOS bridge', () => {
  it('detects the injected ArkWeb proxy without affecting a normal browser', () => {
    expect(isHarmonyPlatform()).toBe(false)
    const bridge = mockBridge()
    window.CareJournalHarmony = bridge
    expect(isHarmonyPlatform()).toBe(true)
    expect(getHarmonyBridge()).toBe(bridge)
  })

  it('parses native JSON results and forwards native events', () => {
    expect(parseHarmonyResult<{ count: number }>('{"count":2}')).toEqual({ count: 2 })
    const listener = vi.fn()
    const remove = addHarmonyEventListener(listener)
    window.dispatchEvent(new CustomEvent('carejournal:harmony', {
      detail: { type: 'foreground' },
    }))
    expect(listener).toHaveBeenCalledWith({ type: 'foreground' })
    remove()
  })

  it('cleans up the Harmony transport when lanStart fails so a later retry works', async () => {
    const bridge = mockBridge()
    window.CareJournalHarmony = bridge
    vi.mocked(bridge.lanStart)
      .mockRejectedValueOnce(new Error('socket bind failed'))
      .mockResolvedValueOnce(JSON.stringify({
        alias: 'Harmony',
        fingerprint: 'device-1',
        publicKey: 'key-1',
        port: 53318,
        transport: 'native',
      }))
    vi.mocked(bridge.lanListPeers).mockResolvedValue(JSON.stringify({ peers: [] }))

    await expect(lanSyncTransport.start('Harmony', 'key-1')).rejects.toThrow('socket bind failed')
    expect(bridge.lanStop).toHaveBeenCalledTimes(1)

    await expect(lanSyncTransport.start('Harmony', 'key-1')).resolves.toMatchObject({
      fingerprint: 'device-1',
      port: 53318,
    })
    expect(bridge.lanStart).toHaveBeenCalledTimes(2)
  })

  it('forwards transfer-active state to the Harmony bridge', async () => {
    const bridge = mockBridge()
    window.CareJournalHarmony = bridge
    await lanSyncTransport.setTransferActive(true)
    await lanSyncTransport.setTransferActive(false)
    expect(bridge.lanSetTransferActive).toHaveBeenNthCalledWith(1, true)
    expect(bridge.lanSetTransferActive).toHaveBeenNthCalledWith(2, false)
  })

  it('uses the native secure store for cloud credentials on HarmonyOS', async () => {
    const bridge = mockBridge()
    window.CareJournalHarmony = bridge
    vi.mocked(bridge.cloudCredentialsGet).mockResolvedValue('{"username":"example"}')
    expect(await getSecureCloudCredentials()).toBe('{"username":"example"}')
    await setSecureCloudCredentials('{"username":"updated"}')
    expect(bridge.cloudCredentialsSet).toHaveBeenCalledWith('{"username":"updated"}')
    await removeSecureCloudCredentials()
    expect(bridge.cloudCredentialsRemove).toHaveBeenCalledOnce()
  })

  it('routes cloud login and binary media through the native HTTP bridge', async () => {
    const bridge = mockBridge()
    window.CareJournalHarmony = bridge
    vi.stubGlobal('fetch', vi.fn(() => { throw new Error('Web fetch must not send cloud traffic') }))
    vi.mocked(bridge.cloudRequest).mockImplementation(async (method) => JSON.stringify({
      status: method === 'PUT' ? 201 : 200,
      bodyBase64: method === 'POST'
        ? btoa('{"token":"test-token"}')
        : method === 'GET' ? btoa('\x00\x80\xff') : '',
    }))
    await expect(testCloudConnection({
      endpoint: 'https://example.test', username: 'test-user', password: 'test-password',
    })).resolves.toBeUndefined()
    const response = await fetchHarmonyCloud('https://blob.example.test/assets/test', {
      method: 'PUT',
      headers: { 'x-ms-version': '2023-11-03' },
      body: Uint8Array.of(0, 127, 255),
    })
    expect(response.status).toBe(201)
    const calls = vi.mocked(bridge.cloudRequest).mock.calls
    expect(calls[0][0]).toBe('POST')
    expect(JSON.parse(atob(calls[0][3]))).toEqual({ username: 'test-user', password: 'test-password' })
    expect(calls[1][0]).toBe('PUT')
    expect(Array.from(atob(calls[1][3]), (character) => character.charCodeAt(0))).toEqual([0, 127, 255])
    const downloaded = await fetchHarmonyCloud('https://blob.example.test/assets/test')
    expect(Array.from(new Uint8Array(await downloaded.arrayBuffer()))).toEqual([0, 128, 255])
  })

  it('uses the configured Docker HTTP origin for login and relative attachment URLs', async () => {
    const bridge = mockBridge()
    window.CareJournalHarmony = bridge
    const endpoint = 'http://192.168.1.10:8787'
    const assetId = `sha256:${'a'.repeat(64)}`
    vi.mocked(bridge.cloudCredentialsGet).mockResolvedValue(JSON.stringify({ endpoint }))
    vi.mocked(bridge.cloudRequest).mockImplementation(async (_method, url) => {
      if (url.endsWith('/login')) return JSON.stringify({ status: 200, bodyBase64: btoa('{"token":"test-token"}') })
      if (url.includes('/blobs/raw/')) return JSON.stringify({ status: 404, bodyBase64: '' })
      return JSON.stringify({
        status: 200,
        bodyBase64: btoa(JSON.stringify({ url: '/api/v1/blobs/raw/test', auth: 'bearer' })),
      })
    })

    await expect(downloadCloudAsset(assetId)).rejects.toThrow('HTTP 404')
    const calls = vi.mocked(bridge.cloudRequest).mock.calls
    expect(calls[0].slice(0, 2)).toEqual(['POST', `${endpoint}/api/v1/login`])
    expect(calls[2].slice(0, 3)).toEqual([
      'GET', `${endpoint}/api/v1/blobs/raw/test`, '{"authorization":"Bearer test-token"}',
    ])
  })

  it('does not send an attachment request to an unrelated cleartext origin', async () => {
    const bridge = mockBridge()
    window.CareJournalHarmony = bridge
    vi.mocked(bridge.cloudCredentialsGet).mockResolvedValue(JSON.stringify({ endpoint: 'https://example.test' }))
    vi.mocked(bridge.cloudRequest).mockImplementation(async (_method, url) => JSON.stringify({
      status: 200,
      bodyBase64: btoa(url.endsWith('/login') ? '{"token":"test-token"}'
        : '{"url":"http://files.example.test/attachment"}'),
    }))

    await expect(downloadCloudAsset(`sha256:${'b'.repeat(64)}`)).rejects.toThrow('HTTP 传输文件')
    expect(bridge.cloudRequest).toHaveBeenCalledTimes(2)
  })

  it('replays an interrupted legacy pull and removes only matched cloud echo uploads', async () => {
    const bridge = mockBridge()
    window.CareJournalHarmony = bridge
    const timestamp = '2026-07-29T01:00:00.000Z'
    const asset = {
      id: 'sha256:replayed', name: 'scan.dcm', mimeType: 'application/dicom',
      dataUrl: '', pendingSync: true, sha256: 'replayed', createdAt: timestamp, updatedAt: timestamp,
    }
    const record = {
      id: 'record-replayed', reportType: 'MRI', sampleDate: '2026-07-29',
      images: [{ id: 'image-replayed', assetId: asset.id, name: asset.name, mimeType: asset.mimeType, dataUrl: '', sha256: asset.sha256 }],
      indicators: [], linkedEventIds: [], fingerprint: 'replayed', ocrStatus: 'completed',
      ocrAttempts: 1, createdAt: timestamp, updatedAt: timestamp,
    }
    vi.mocked(bridge.cloudCredentialsGet).mockResolvedValue(JSON.stringify({
      endpoint: 'https://example.test', username: 'test-user', password: 'test-password',
    }))
    vi.mocked(bridge.cloudRequest).mockImplementation(async (method, url) => {
      const body = method === 'POST' && url.endsWith('/login') ? { token: 'test-token' }
        : url.includes('/sync?') ? {
          changes: [
            { seq: 1, kind: 'asset', id: asset.id, updatedAt: timestamp, deleted: false, payloadUrl: 'https://example.test/asset-payload' },
            { seq: 2, kind: 'record', id: record.id, updatedAt: timestamp, deleted: false, payloadUrl: 'https://example.test/record-payload' },
          ],
          serverCursor: 2, hasMore: false,
        } : url.endsWith('/asset-payload') ? asset : record
      return JSON.stringify({ status: 200, bodyBase64: btoa(JSON.stringify(body)) })
    })
    try {
      await repository.setCloudSyncState({ cursor: 2, cloudMergeVersion: 1, bootstrapped: true, deviceId: 'old-device' })
      await repository.put('cloudOutbox', `asset:${asset.id}`, {
        id: `asset:${asset.id}`, kind: 'asset', entityId: asset.id, updatedAt: timestamp, payload: asset,
      })
      await repository.put('cloudOutbox', `record:${record.id}`, {
        id: `record:${record.id}`, kind: 'record', entityId: record.id, updatedAt: timestamp, payload: record,
      })
      const progress = vi.fn()
      await expect(synchronizeCloud(undefined, progress)).resolves.toMatchObject({ sent: 0, received: 2, cursor: 2 })
      expect(progress.mock.calls.map(([update]) => update)).toEqual(expect.arrayContaining([
        expect.objectContaining({ message: '正在获取云端变更列表' }),
        expect.objectContaining({ message: '正在下载本批云端条目', count: { done: 0, total: 2 } }),
        expect.objectContaining({ message: '正在下载本批云端条目', count: { done: 2, total: 2 } }),
        expect.objectContaining({ message: '正在合并到本机', count: { done: 2, total: 2 } }),
        expect.objectContaining({ message: '正在保存同步进度', count: { done: 2, total: 2 } }),
      ]))
      expect(await repository.listCloudOutbox()).toEqual([])
      expect((await repository.list<{ id: string; pendingSync?: boolean }>('asset'))[0]).toMatchObject({ id: asset.id, pendingSync: true })
      expect(vi.mocked(bridge.cloudRequest).mock.calls.filter(([method, url]) => method === 'POST' && url.endsWith('/sync'))).toHaveLength(0)
    } finally {
      for (const kind of ['record', 'asset', 'syncTombstone', 'cloudOutbox', 'cloudSyncState'] as const) {
        await repository.replaceKind(kind, [])
      }
    }
  })

  it('reports an uploaded attachment block before committing the record change', async () => {
    const bridge = mockBridge()
    window.CareJournalHarmony = bridge
    const timestamp = '2026-07-29T01:00:00.000Z'
    const asset = {
      id: 'sha256:fixture', name: 'fixture.pdf', mimeType: 'application/pdf',
      dataUrl: 'data:application/pdf;base64,AQID', sha256: 'fixture', createdAt: timestamp, updatedAt: timestamp,
    }
    const updates: string[] = []
    vi.mocked(bridge.cloudCredentialsGet).mockResolvedValue(JSON.stringify({ endpoint: 'https://example.test' }))
    vi.mocked(bridge.cloudRequest).mockImplementation(async (method, url, _headers, body) => {
      const path = new URL(url)
      const block = path.searchParams.get('comp')
      if (block) updates.push(`request:${block}`)
      const data = url.endsWith('/login') ? { token: 'test-token' }
        : url.endsWith('/blobs/upload') ? { url: 'https://blob.example.test/fixture', uploadMode: 'azure-block' }
        : method === 'POST' && url.endsWith('/sync') ? {
          committed: (JSON.parse(atob(body)).changes as { opId: string }[]).map(({ opId }) => ({ opId, seq: 1 })),
        } : { changes: [], serverCursor: 1, hasMore: false }
      return JSON.stringify({ status: 200, bodyBase64: btoa(JSON.stringify(data)) })
    })
    try {
      await repository.put('asset', asset.id, asset)
      await expect(synchronizeCloud(undefined, (progress) => {
        updates.push(progress.count ? `${progress.message}:${progress.count.done}/${progress.count.total}` : progress.message)
      })).resolves.toMatchObject({ sent: 1, received: 0 })
      const upload = updates.indexOf('正在上传附件:0/1')
      expect(upload).toBeGreaterThan(-1)
      expect(updates.slice(upload, upload + 6)).toEqual([
        '正在上传附件:0/1', 'request:block', '正在确认附件已保存:1/1',
        'request:blocklist', '正在向服务器提交本批变更:0/1', '已提交本批变更:1/1',
      ])
    } finally {
      for (const kind of ['asset', 'cloudOutbox', 'cloudSyncState'] as const) {
        await repository.replaceKind(kind, [])
      }
    }
  })
})
