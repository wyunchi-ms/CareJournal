import { webcrypto } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  browserDatabaseName,
  browserProfiles,
  browserShareDatabaseName,
  getBrowserShareMeta,
  isBrowserShareMode,
  lockBrowserCloud,
  openBrowserProfile,
  openBrowserShareProfile,
  parseShareLinkFromLocation,
  redeemBrowserShare,
  rememberBrowserProfile,
  resetBrowserCloudStateForTests,
  verifyBrowserCloud,
} from '../services/browserCloudProfile'
import { clearRememberedBrowserLogin, readRememberedBrowserPassword, readRememberedBrowserProfile, saveRememberedBrowserLogin } from '../services/rememberedBrowserLogin'
import { LocalRepository, repository } from '../db/repository'
import {
  buildShareLinkUrl,
  cacheAllReferencedDicom,
  clearCloudSessionCache,
  createCloudAssetSession,
  readDicomBytes,
  synchronizeCloud,
} from '../services/cloudSync'
import type { StoredImage } from '../types'

afterEach(() => {
  localStorage.clear()
  sessionStorage.clear()
  resetBrowserCloudStateForTests()
  clearCloudSessionCache()
  vi.unstubAllGlobals()
})

describe('browser cloud profiles', () => {
  it('uses the normalized endpoint and account to isolate offline databases', async () => {
    vi.stubGlobal('crypto', webcrypto)
    const profile = { endpoint: 'https://clinic.example/path/', username: ' case-a ' }
    const name = await browserDatabaseName(profile)
    expect(await browserDatabaseName({ endpoint: 'https://CLINIC.example/path', username: 'case-a' })).toBe(name)
    expect(await browserDatabaseName({ ...profile, username: 'case-b' })).not.toBe(name)
    expect(await browserDatabaseName({ ...profile, endpoint: 'https://another.example/path' })).not.toBe(name)
  })

  it('never sends cookies, follows login redirects, or saves secrets from a profile', async () => {
    const profile = { endpoint: 'https://clinic.example', username: 'case-a', password: 'synthetic-only' }
    const fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({ token: 'test-token', expiresIn: 100 })))
    vi.stubGlobal('fetch', fetch)
    expect(await verifyBrowserCloud(profile, profile.password)).toEqual({ value: 'test-token', expiresAt: expect.any(Number) })
    expect(fetch).toHaveBeenCalledWith('https://clinic.example/api/v1/login', expect.objectContaining({
      credentials: 'omit', redirect: 'error', body: JSON.stringify({ username: 'case-a', password: 'synthetic-only' }),
    }))
    rememberBrowserProfile(profile)
    expect(browserProfiles()).toEqual([{ endpoint: 'https://clinic.example', username: 'case-a' }])
    const stored = JSON.stringify(Object.values(localStorage))
    expect(stored).not.toContain('synthetic-only')
    expect(stored).not.toContain('test-token')
  })

  it('only unlocks the remembered account and removes its secret on sign-out', async () => {
    vi.stubGlobal('crypto', webcrypto)
    const profile = { endpoint: 'https://clinic.example', username: 'case-a' }
    try {
      await saveRememberedBrowserLogin(profile, 'synthetic-only')
      expect(await readRememberedBrowserProfile()).toEqual(profile)
      expect(await readRememberedBrowserPassword(profile)).toBe('synthetic-only')
      expect(await readRememberedBrowserPassword({ ...profile, username: 'case-b' })).toBeUndefined()
    } finally {
      await clearRememberedBrowserLogin()
    }
    expect(await readRememberedBrowserProfile()).toBeUndefined()
    expect(await readRememberedBrowserPassword(profile)).toBeUndefined()
  })

  it('keeps default cloud sync fast without downloading DICOMs, and caches originals on demand or via explicit offline cache using batch SAS URLs', async () => {
    vi.stubGlobal('crypto', webcrypto)
    const profile = { endpoint: 'https://clinic.example', username: 'dicom-cache' }
    await openBrowserProfile(profile, { value: 'test-token', expiresAt: Date.now() + 60_000 })
    const [first, second] = ['a', 'b'].map((digit): StoredImage => ({
      id: digit, assetId: `sha256:${digit.repeat(64)}`, name: `${digit}.dcm`,
      mimeType: 'application/dicom', dataUrl: '', sha256: digit.repeat(64),
    }))
    let fail = true
    const originals = vi.fn(async (url: string) => new Response('DICM', {
      status: url.endsWith(second.assetId!) && fail ? 503 : 200,
    }))
    const batchUrls = vi.fn()
    const fetch = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.includes('/sync?')) return Response.json({ changes: [], serverCursor: 8, hasMore: false })
      if (url.endsWith('/blobs/download-urls')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as { assetIds: string[] }
        batchUrls(body.assetIds)
        return Response.json({
          urls: Object.fromEntries(body.assetIds.map((id) => [id, { url: `${profile.endpoint}/raw/${id}`, expiresAt: new Date(Date.now() + 60 * 60_000).toISOString() }])),
          missing: [],
        })
      }
      if (url.includes('/blobs/')) return Response.json({ url: `${profile.endpoint}/raw/${decodeURIComponent(url.split('/').pop()!)}` })
      return originals(url)
    })
    vi.stubGlobal('fetch', fetch)
    await repository.setCloudSyncState({ cursor: 8, cloudMergeVersion: 3, bootstrapped: true, deviceId: 'test' })
    await repository.put('asset', first.assetId!, { ...first, id: first.assetId, pendingSync: true })
    await repository.put('asset', second.assetId!, { ...second, id: second.assetId, pendingSync: true })
    await repository.put('record', 'dicom-record', { images: [first, second, first] })

    await expect(synchronizeCloud()).resolves.toMatchObject({ cursor: 8, dicom: { ready: 0, failed: 0 } })
    expect(originals).not.toHaveBeenCalled()

    await expect(cacheAllReferencedDicom()).resolves.toEqual({ ready: 1, failed: 1 })
    expect(batchUrls).toHaveBeenCalledTimes(1)
    expect(originals).toHaveBeenCalledTimes(2)
    fail = false
    await expect(cacheAllReferencedDicom()).resolves.toEqual({ ready: 2, failed: 0 })
    expect(originals).toHaveBeenCalledTimes(3)
    expect(originals.mock.calls[2][0]).toContain(second.assetId)
    expect(await repository.get('asset', first.assetId!)).toMatchObject({ dataUrl: '' })
    expect(await repository.listCloudOutbox()).toEqual([])

    lockBrowserCloud()
    fetch.mockRejectedValue(new Error('Offline'))
    const reopened = new LocalRepository()
    expect((await reopened.getDicomFile(first.assetId!))?.size).toBe(4)
    expect((await readDicomBytes(second, createCloudAssetSession())).size).toBe(4)
    await repository.replaceKind('asset', [], { fromCloud: true })
    expect(await reopened.getDicomFile(second.assetId!)).toBeUndefined()
  })

  it('parses share links from hash, hash-route query, and search params, and always embeds endpoint in built URLs', () => {
    const shareCode = 'cjsh1.0123456789abcdef.SecretTokenValue_1234'
    expect(buildShareLinkUrl('https://sync.example/base/', shareCode)).toBe(
      `https://sync.example/base/api/v1/app/#share=${encodeURIComponent(shareCode)}&endpoint=${encodeURIComponent('https://sync.example/base')}`,
    )
    expect(parseShareLinkFromLocation({
      origin: 'https://sync.example',
      search: '',
      hash: `#share=${shareCode}`,
    })).toEqual({ shareCode, endpoint: 'https://sync.example' })

    expect(parseShareLinkFromLocation({
      origin: 'https://portal.example',
      search: '',
      hash: `#share=${shareCode}&endpoint=${encodeURIComponent('https://custom-user-sync.example/base')}`,
    })).toEqual({ shareCode, endpoint: 'https://custom-user-sync.example/base' })

    expect(parseShareLinkFromLocation({
      origin: 'https://static.example',
      search: `?share=${shareCode}&endpoint=https%3A%2F%2Fsync.example`,
      hash: '',
    })).toEqual({ shareCode, endpoint: 'https://sync.example' })

    expect(parseShareLinkFromLocation({
      origin: 'https://sync.example',
      search: '',
      hash: '#/records',
    })).toBeUndefined()
  })

  it('redeems share links into an isolated read-only database and never pushes outbox changes', async () => {
    vi.stubGlobal('crypto', webcrypto)
    const shareCode = 'cjsh1.abcdef0123456789.ValidSecretValue_0001'
    const shareExpiresAt = new Date(Date.now() + 3 * 24 * 60 * 60 * 1000).toISOString()
    const pushSpy = vi.fn()
    const fetch = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith('/api/v1/shares/redeem')) {
        return Response.json({
          token: 'share-jwt-token',
          expiresIn: 3600,
          role: 'share',
          shareId: 'abcdef0123456789',
          label: '主治医生',
          shareExpiresAt,
          username: 'alice',
          protocol: 1,
        })
      }
      if (url.includes('/api/v1/sync') && init?.method === 'POST') {
        pushSpy(url)
        return Response.json({ error: 'forbidden' }, { status: 403 })
      }
      if (url.includes('/api/v1/sync/status')) {
        return Response.json({ serverCursor: 2, hasChanges: true, behindCount: 2 })
      }
      if (url.includes('/api/v1/sync/snapshot')) {
        return Response.json({ items: [], serverCursor: 2, nextCursor: null, hasMore: false })
      }
      if (url.includes('/api/v1/sync?')) {
        return Response.json({ changes: [], serverCursor: 2, hasMore: false })
      }
      return new Response('not found', { status: 404 })
    })
    vi.stubGlobal('fetch', fetch)

    const redeemed = await redeemBrowserShare('https://sync.example', shareCode)
    expect(redeemed.shareId).toBe('abcdef0123456789')
    expect(redeemed.label).toBe('主治医生')

    const ownerDb = await browserDatabaseName({ endpoint: 'https://sync.example', username: 'owner' })
    const shareDb = await browserShareDatabaseName('https://sync.example', redeemed.shareId)
    expect(shareDb).not.toBe(ownerDb)
    expect(shareDb.startsWith('carejournal-share-v1-')).toBe(true)

    await openBrowserShareProfile('https://sync.example', shareCode, redeemed)
    expect(isBrowserShareMode()).toBe(true)
    expect(getBrowserShareMeta()?.label).toBe('主治医生')

    // Even if local outbox somehow has a pending write, share mode strictly pulls and never POSTs /sync
    await repository.setCloudSyncState({ cursor: 0, cloudMergeVersion: 3, bootstrapped: true, deviceId: 'share-test' })
    await repository.setCloudSyncEnabled(true)
    await repository.put('event', 'local-temp', { id: 'local-temp', title: 'should-not-push' })
    await repository.setCloudSyncEnabled(false)

    const synced = await synchronizeCloud()
    expect(synced.sent).toBe(0)
    expect(synced.cursor).toBe(2)
    expect(pushSpy).not.toHaveBeenCalled()
  })
})
