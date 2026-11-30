import { webcrypto } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { browserDatabaseName, browserProfiles, lockBrowserCloud, openBrowserProfile, rememberBrowserProfile, verifyBrowserCloud } from '../services/browserCloudProfile'
import { clearRememberedBrowserLogin, readRememberedBrowserPassword, readRememberedBrowserProfile, saveRememberedBrowserLogin } from '../services/rememberedBrowserLogin'
import { LocalRepository, repository } from '../db/repository'
import { createCloudAssetSession, readDicomBytes, synchronizeCloud } from '../services/cloudSync'
import type { StoredImage } from '../types'

afterEach(() => {
  localStorage.clear()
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

  it('caches previously synced DICOM originals, retries only missing files, and reopens them offline', async () => {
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
    const fetch = vi.fn(async (url: string) => {
      if (url.includes('/sync?')) return Response.json({ changes: [], serverCursor: 8, hasMore: false })
      if (url.includes('/blobs/')) return Response.json({ url: `${profile.endpoint}/raw/${decodeURIComponent(url.split('/').pop()!)}` })
      return originals(url)
    })
    vi.stubGlobal('fetch', fetch)
    await repository.setCloudSyncState({ cursor: 8, cloudMergeVersion: 2, bootstrapped: true, deviceId: 'test' })
    await repository.put('asset', first.assetId!, { ...first, id: first.assetId, pendingSync: true })
    await repository.put('asset', second.assetId!, { ...second, id: second.assetId, pendingSync: true })
    await repository.put('record', 'dicom-record', { images: [first, second, first] })

    await expect(synchronizeCloud()).resolves.toMatchObject({ cursor: 8, dicom: { ready: 1, failed: 1 } })
    expect(originals).toHaveBeenCalledTimes(2)
    fail = false
    await expect(synchronizeCloud()).resolves.toMatchObject({ cursor: 8, dicom: { ready: 2, failed: 0 } })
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
})
