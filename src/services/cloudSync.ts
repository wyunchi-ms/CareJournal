import { Capacitor } from '@capacitor/core'
import { fetchHarmonyCloud, isHarmonyPlatform } from '../platform/harmonyBridge'
import type { CloudSyncKind } from '../db/repository'
import { repository } from '../db/repository'
import type {
  ChartPin,
  ChemotherapyTemplate,
  ExamRecord,
  LanSyncSnapshot,
  MediaAsset,
  ReimbursementPlan,
  SyncTombstone,
  TreatmentEvent,
} from '../types'
import { newId } from '../types'
import { materializeStoredImage } from './folderImport'
import { persistStoredImage } from './imageStorage'
import { mergeLanSyncSnapshot } from './lanSync'
import { getSecureCloudCredentials } from './secureCloudCredentials'

interface CloudCredentials {
  endpoint: string
  username: string
  password: string
}

interface CloudOutboxChange {
  id: string
  kind: CloudSyncKind
  entityId: string
  updatedAt: string
  deletedAt?: string
  payload?: unknown
}

interface CloudPointer {
  seq: number
  kind: CloudSyncKind
  id: string
  deleted: boolean
  updatedAt: string
  payloadUrl?: string
}

interface CloudState {
  cursor: number
  bootstrapped: boolean
  deviceId: string
  cloudMergeVersion?: number
  recoveringLegacy?: boolean
}

interface SyncBatchResult {
  committed: Array<{ opId: string; seq: number }>
}

const BASE64_BYTES_PER_BLOCK = 8 * 1024 * 1024
const PUSH_BATCH_SIZE = 50
const PULL_BATCH_SIZE = 100

function normalizedEndpoint(endpoint: string) {
  let url: URL
  try {
    url = new URL(endpoint.trim())
  } catch {
    throw new Error('请输入有效的云同步服务器地址')
  }
  if (url.protocol !== 'https:' && url.hostname !== 'localhost' && url.hostname !== '127.0.0.1') {
    throw new Error('云同步服务器必须使用 HTTPS')
  }
  return url.toString().replace(/\/+$/, '')
}

async function requestJson<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetchHarmonyCloud(url, init)
  if (!response.ok) {
    const body = await response.json().catch(() => undefined) as { error?: string } | undefined
    throw new Error(body?.error || `云同步请求失败（HTTP ${response.status}）`)
  }
  if (response.status === 204) return undefined as T
  return response.json() as Promise<T>
}

async function login(credentials: CloudCredentials) {
  return requestJson<{ token: string }>(`${normalizedEndpoint(credentials.endpoint)}/api/v1/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: credentials.username, password: credentials.password }),
  })
}

export async function testCloudConnection(credentials: CloudCredentials) {
  const endpoint = normalizedEndpoint(credentials.endpoint)
  await login({ ...credentials, endpoint })
}

async function authenticatedJson<T>(endpoint: string, token: string, path: string, init?: RequestInit) {
  return requestJson<T>(`${endpoint}/api/v1/${path}`, {
    cache: 'no-store',
    ...init,
    headers: {
      authorization: `Bearer ${token}`,
      ...(init?.body ? { 'content-type': 'application/json' } : {}),
      ...init?.headers,
    },
  })
}

function base64ImageBytes(dataUrl: string) {
  const comma = dataUrl.indexOf(',')
  if (comma < 0 || !/;base64$/i.test(dataUrl.slice(0, comma))) {
    throw new Error('素材内容格式无效，请重新选择原文件')
  }
  return dataUrl.slice(comma + 1)
}

function blockIdentifier(index: number) {
  return btoa(`cj-${index.toString().padStart(10, '0')}`)
}

async function uploadAsset(
  endpoint: string,
  token: string,
  asset: MediaAsset,
  dataUrl: string,
) {
  const { url } = await authenticatedJson<{ url: string }>(endpoint, token, 'blobs/upload', {
    method: 'POST',
    body: JSON.stringify({ assetId: asset.id, mimeType: asset.mimeType }),
  })
  const payload = base64ImageBytes(dataUrl)
  const blockIds: string[] = []
  for (let offset = 0, index = 0; offset < payload.length; offset += BASE64_BYTES_PER_BLOCK, index += 1) {
    const chunk = payload.slice(offset, Math.min(payload.length, offset + BASE64_BYTES_PER_BLOCK))
    const binary = atob(chunk)
    const bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0))
    const blockId = blockIdentifier(index)
    const blockUrl = new URL(url)
    blockUrl.searchParams.set('comp', 'block')
    blockUrl.searchParams.set('blockid', blockId)
    const response = await fetchHarmonyCloud(blockUrl.toString(), {
      method: 'PUT',
      headers: { 'x-ms-version': '2023-11-03' },
      body: bytes,
    })
    if (!response.ok) throw new Error(`核磁/报告素材上传失败（HTTP ${response.status}），可安全重试`)
    blockIds.push(blockId)
  }
  if (blockIds.length === 0) throw new Error('不能上传空素材')
  const list = blockIds.map((id) => `<Latest>${id}</Latest>`).join('')
  const xml = `<?xml version="1.0" encoding="utf-8"?><BlockList>${list}</BlockList>`
  const commitUrl = new URL(url)
  commitUrl.searchParams.set('comp', 'blocklist')
  const committed = await fetchHarmonyCloud(commitUrl.toString(), {
    method: 'PUT',
    headers: {
      'x-ms-version': '2023-11-03',
      'x-ms-blob-content-type': asset.mimeType || 'application/octet-stream',
      'content-type': 'application/xml',
    },
    body: xml,
  })
  if (!committed.ok) throw new Error(`无法完成素材上传（HTTP ${committed.status}），可安全重试`)
}

function jsonWithoutLocalFileFields(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(jsonWithoutLocalFileFields)
  if (!value || typeof value !== 'object') return value
  const result: Record<string, unknown> = {}
  for (const [key, item] of Object.entries(value)) {
    if (['dataUrl', 'storagePath', 'localUri', 'sourceUri', 'relativePath'].includes(key)) continue
    result[key] = jsonWithoutLocalFileFields(item)
  }
  return result
}

async function makeOutboxChange(
  endpoint: string,
  token: string,
  change: CloudOutboxChange,
) {
  let payload = change.payload
  if (!change.deletedAt && change.kind === 'asset') {
    const asset = change.payload as MediaAsset
    let materialized = await materializeStoredImage(asset)
    if (!materialized.dataUrl && materialized.storagePath) {
      materialized = await materializeStoredImage(materialized)
    }
    if (!materialized.dataUrl) {
      throw new Error(`素材“${asset.name}”在本机不可用，无法上传云端`)
    }
    await uploadAsset(endpoint, token, asset, materialized.dataUrl)
    payload = {
      ...asset,
      dataUrl: '',
      storagePath: undefined,
      localUri: undefined,
      sourceUri: undefined,
      sourceKey: undefined,
      pendingSync: undefined,
    }
  }
  const canonical = change.deletedAt ? undefined : jsonWithoutLocalFileFields(payload)
  const body = JSON.stringify({
    id: change.entityId,
    kind: change.kind,
    updatedAt: change.updatedAt,
    ...(change.deletedAt ? { deletedAt: change.deletedAt } : {}),
    ...(canonical !== undefined ? { payload: canonical } : {}),
  })
  const opId = await digestHex(`${change.kind}:${change.entityId}:${change.updatedAt}:${change.deletedAt ?? ''}:${body}`)
  return { opId, kind: change.kind, id: change.entityId, updatedAt: change.updatedAt, deletedAt: change.deletedAt, payload: canonical }
}

async function digestHex(value: string) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('')
}

async function seedInitialOutbox() {
  const [events, templates, records, pins, plans, assets] = await Promise.all([
    repository.list<TreatmentEvent>('event'),
    repository.list<ChemotherapyTemplate>('chemotherapyTemplate'),
    repository.list<ExamRecord>('record'),
    repository.list<ChartPin>('pin'),
    repository.list<ReimbursementPlan>('reimbursementPlan'),
    repository.list<MediaAsset>('asset'),
  ])
  const collections: Array<[CloudSyncKind, { id: string; updatedAt?: string; createdAt?: string }[]]> = [
    ['event', events],
    ['chemotherapyTemplate', templates],
    ['record', records],
    ['pin', pins],
    ['reimbursementPlan', plans],
    ['asset', assets],
  ]
  const existing = new Set((await repository.listCloudOutbox()).map((item) => item.id))
  for (const [kind, entries] of collections) {
    for (const entry of entries) {
      const id = `${kind}:${entry.id}`
      if (existing.has(id)) continue
      const updatedAt = entry.updatedAt ?? entry.createdAt ?? new Date().toISOString()
      await repository.put('cloudOutbox', id, {
        id,
        kind,
        entityId: entry.id,
        updatedAt,
        payload: entry,
      })
      existing.add(id)
    }
  }
}

async function syncDeviceId() {
  let state = await repository.getCloudSyncState<CloudState>()
  if (!state?.deviceId) {
    state = { cursor: 0, bootstrapped: false, deviceId: newId() }
    await repository.setCloudSyncState(state)
  }
  return state
}

async function pushOutbox(endpoint: string, token: string, deviceId: string) {
  let total = 0
  while (true) {
    const changes = await repository.listCloudOutbox()
    if (!changes.length) break
    const batch = changes.slice(0, PUSH_BATCH_SIZE)
    const wireChanges = []
    for (const change of batch) wireChanges.push(await makeOutboxChange(endpoint, token, change))
    const result = await authenticatedJson<SyncBatchResult>(endpoint, token, 'sync', {
      method: 'POST',
      body: JSON.stringify({ deviceId, changes: wireChanges }),
    })
    const committedIds = new Set(result.committed.map(({ opId }) => opId))
    for (const change of batch) {
      const wire = wireChanges.find((item) => item.kind === change.kind && item.id === change.entityId)
      if (wire && committedIds.has(wire.opId)) {
        const latest = (await repository.listCloudOutbox()).find((item) => item.id === change.id)
        if (latest?.updatedAt === change.updatedAt && latest.deletedAt === change.deletedAt) {
          await repository.removeCloudOutbox(change.id)
        }
      }
    }
    total += result.committed.length
  }
  return total
}

function emptySnapshot(): LanSyncSnapshot {
  return {
    version: 1,
    deviceName: 'CareJournal 云端',
    createdAt: new Date().toISOString(),
    events: [],
    chemotherapyTemplates: [],
    records: [],
    pins: [],
    reimbursementPlans: [],
    assets: [],
    tombstones: [],
  }
}

async function pullPages(
  endpoint: string,
  token: string,
  state: CloudState,
  mergeSnapshot: (snapshot: LanSyncSnapshot) => Promise<unknown>,
  onPhase: (phase: string) => void = () => undefined,
) {
  let cursor = state.cursor
  let total = 0
  while (true) {
    onPhase(`获取云端索引（${cursor}）`)
    const page = await authenticatedJson<{
      changes: CloudPointer[]
      serverCursor: number
      hasMore: boolean
    }>(endpoint, token, `sync?cursor=${cursor}&limit=${PULL_BATCH_SIZE}`)
    if (!page.changes.length) {
      cursor = Math.max(cursor, page.serverCursor)
      break
    }
    const snapshot = emptySnapshot()
    const tombstones = new Map<string, SyncTombstone>()
    const byKind = {
      event: new Map<string, TreatmentEvent>(),
      chemotherapyTemplate: new Map<string, ChemotherapyTemplate>(),
      record: new Map<string, ExamRecord>(),
      pin: new Map<string, ChartPin>(),
      reimbursementPlan: new Map<string, ReimbursementPlan>(),
      asset: new Map<string, MediaAsset>(),
    }
    const pageChanges = page.changes.sort((a, b) => a.seq - b.seq)
    onPhase(`下载云端条目（${cursor}）`)
    for (let index = 0; index < pageChanges.length; index += 8) {
      const chunk = pageChanges.slice(index, index + 8)
      const payloads = await Promise.all(chunk.map(async (change) => {
        if (change.deleted) return { change }
        if (!change.payloadUrl) throw new Error('云端变更缺少数据地址')
        return { change, payload: await requestJson<unknown>(change.payloadUrl) }
      }))
      for (const { change, payload } of payloads) {
        if (change.deleted) {
          const id = `${change.kind}:${change.id}`
          tombstones.set(id, {
            id,
            entityKind: change.kind,
            entityId: change.id,
            deletedAt: change.updatedAt,
            updatedAt: change.updatedAt,
          })
          continue
        }
        const value = payload as { id?: string }
        if (!value || value.id !== change.id) throw new Error('云端记录标识不匹配')
        switch (change.kind) {
          case 'event': byKind.event.set(change.id, payload as TreatmentEvent); break
          case 'chemotherapyTemplate': byKind.chemotherapyTemplate.set(change.id, payload as ChemotherapyTemplate); break
          case 'record': byKind.record.set(change.id, payload as ExamRecord); break
          case 'pin': byKind.pin.set(change.id, payload as ChartPin); break
          case 'reimbursementPlan': byKind.reimbursementPlan.set(change.id, payload as ReimbursementPlan); break
          case 'asset':
            byKind.asset.set(change.id, {
              ...(payload as MediaAsset),
              dataUrl: '',
              pendingSync: true,
            })
            break
        }
      }
    }
    snapshot.events = [...byKind.event.values()]
    snapshot.chemotherapyTemplates = [...byKind.chemotherapyTemplate.values()]
    snapshot.records = [...byKind.record.values()]
    snapshot.pins = [...byKind.pin.values()]
    snapshot.reimbursementPlans = [...byKind.reimbursementPlan.values()]
    snapshot.assets = [...byKind.asset.values()]
    snapshot.tombstones = [...tombstones.values()]
    onPhase(`合并云端条目（${cursor}）`)
    await mergeSnapshot(snapshot)
    if (state.recoveringLegacy) {
      const outbox = await repository.listCloudOutbox()
      for (const change of pageChanges) {
        if (change.deleted) continue
        const queued = outbox.find((item) => item.id === `${change.kind}:${change.id}`)
        if (!queued || queued.deletedAt || queued.updatedAt !== change.updatedAt) continue
        if (change.kind === 'asset') {
          const asset = queued.payload as MediaAsset
          if (!asset.pendingSync || asset.dataUrl || asset.storagePath || asset.localUri || asset.sourceUri) continue
        }
        await repository.removeCloudOutbox(queued.id)
      }
    }
    cursor = pageChanges.at(-1)!.seq
    onPhase(`保存同步进度（${cursor}）`)
    await repository.setCloudSyncState({ ...state, cursor })
    total += pageChanges.length
    if (!page.hasMore) break
  }
  return { cursor, received: total }
}

export async function synchronizeCloud(
  mergeSnapshot: (snapshot: LanSyncSnapshot) => Promise<unknown> = (snapshot) => mergeLanSyncSnapshot(snapshot, { fromCloud: true }),
) {
  if (Capacitor.getPlatform() !== 'android' && !isHarmonyPlatform()) {
    throw new Error('云同步目前仅支持 Android 与鸿蒙')
  }
  let phase = '读取配置'
  try {
    const raw = await getSecureCloudCredentials()
    if (!raw) throw new Error('请先配置云同步服务器')
    let credentials: CloudCredentials
    try {
      credentials = JSON.parse(raw) as CloudCredentials
    } catch {
      throw new Error('云同步服务器配置无效，请重新保存')
    }
    const endpoint = normalizedEndpoint(credentials.endpoint)
    phase = '登录'
    const { token } = await login({ ...credentials, endpoint })
    phase = '初始化本机数据'
    let state = await syncDeviceId()
    if (state.cloudMergeVersion !== 2) {
      phase = '检查旧版待上传变更'
      const pending = state.bootstrapped ? await repository.listCloudOutbox() : []
      state = { ...state, cursor: 0, cloudMergeVersion: 2, recoveringLegacy: pending.length > 0 }
      await repository.setCloudSyncState(state)
    }
    if (!state.bootstrapped) {
      await seedInitialOutbox()
      state = { ...state, bootstrapped: true }
      await repository.setCloudSyncState(state)
    }
    phase = '上传本机变更'
    const sent = state.recoveringLegacy ? 0 : await pushOutbox(endpoint, token, state.deviceId)
    phase = '拉取云端变更'
    const pulled = await pullPages(endpoint, token, state, mergeSnapshot, (step) => { phase = step })
    if (state.recoveringLegacy) {
      const pending = await repository.listCloudOutbox()
      if (pending.some((item) => item.kind === 'asset' && (item.deletedAt || (item.payload as MediaAsset | undefined)?.pendingSync))) {
        throw new Error('旧版同步仍有无法核对的素材待上传变更；为避免误删云端数据，已暂停上传')
      }
      state = { ...state, cursor: pulled.cursor, recoveringLegacy: false }
      await repository.setCloudSyncState(state)
    }
    phase = '提交合并变更'
    const mergedSent = await pushOutbox(endpoint, token, state.deviceId)
    return { sent: sent + mergedSent, received: pulled.received, cursor: pulled.cursor }
  } catch (error) {
    if (!isHarmonyPlatform()) throw error
    if (error instanceof Error && error.message.startsWith('旧版同步仍有无法核对的素材')) throw error
    const code = error && typeof error === 'object' && 'code' in error && typeof error.code === 'number'
      ? `（代码 ${error.code}）`
      : error instanceof Error
        ? `（${/HTTP (\d{3})/.exec(error.message)?.[0] ?? '未知错误'}）`
        : ''
    throw new Error(`云同步${phase}失败${code}`)
  }
}

export async function downloadCloudAsset(assetId: string) {
  if (!/^sha256:[a-f0-9]{64}$/.test(assetId)) throw new Error('无效的云端素材标识')
  const [cachedAsset] = (await repository.list<MediaAsset>('asset')).filter((item) => item.id === assetId)
  if (cachedAsset && !cachedAsset.pendingSync) {
    try {
      const local = await materializeStoredImage(cachedAsset)
      if (local.dataUrl) return local
    } catch {
      // The reference can outlive a removed local file; fetch its cloud copy below.
    }
  }
  const raw = await getSecureCloudCredentials()
  if (!raw) throw new Error('请先配置云同步服务器')
  const credentials = JSON.parse(raw) as CloudCredentials
  const endpoint = normalizedEndpoint(credentials.endpoint)
  const { token } = await login({ ...credentials, endpoint })
  const result = await authenticatedJson<{ url: string }>(
    endpoint,
    token,
    `blobs/${encodeURIComponent(assetId)}`,
  )
  const response = await fetchHarmonyCloud(result.url)
  if (!response.ok) throw new Error(`下载云端影像失败（HTTP ${response.status}）`)
  const downloaded = await response.blob()
  const blob = downloaded.type || !cachedAsset
    ? downloaded
    : new Blob([downloaded], { type: cachedAsset.mimeType })
  const dataUrl = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => typeof reader.result === 'string' ? resolve(reader.result) : reject(new Error('无法读取下载素材'))
    reader.onerror = () => reject(new Error('无法读取下载素材'))
    reader.readAsDataURL(blob)
  })
  const [asset] = await repository.list<MediaAsset>('asset')
    .then((items) => items.filter((item) => item.id === assetId))
  if (!asset) throw new Error('本地找不到对应的影像记录')
  const stored = await persistStoredImage({ ...asset, dataUrl })
  const durable = { ...asset, ...stored, id: asset.id }
  delete durable.pendingSync
  await repository.put('asset', assetId, durable)
  await repository.removeCloudOutbox(`asset:${assetId}`)
  return materializeStoredImage(durable)
}
