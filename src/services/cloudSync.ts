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
  StoredImage,
  SyncTombstone,
  TreatmentEvent,
} from '../types'
import { newId } from '../types'
import { materializeStoredImage } from './folderImport'
import { persistStoredImage } from './imageStorage'
import { mergeLanSyncSnapshot } from './lanSync'
import { getSecureCloudCredentials } from './secureCloudCredentials'
import { getBrowserCloudProfile, getBrowserCloudToken, lockBrowserCloud, resumeBrowserCloud } from './browserCloudProfile'
import { normalizedEndpoint } from './cloudEndpoint'
import { isDicomImage } from './dicomImage'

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

export interface CloudSyncProgress {
  message: string
  detail?: string
  count?: { done: number; total: number }
}

type ReportCloudProgress = (progress: CloudSyncProgress) => void

const BASE64_BYTES_PER_BLOCK = 8 * 1024 * 1024
const PUSH_BATCH_SIZE = 50
const PULL_BATCH_SIZE = 100
export const DICOM_READ_CONCURRENCY = 4

async function requestJson<T>(url: string, init?: RequestInit): Promise<T> {
  return responseJson<T>(await fetchHarmonyCloud(url, init))
}

async function responseJson<T>(response: Response): Promise<T> {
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

async function cloudSession(onConnect?: () => void) {
  const browserProfile = getBrowserCloudProfile()
  if (browserProfile) {
    const token = await resumeBrowserCloud()
    if (!token) throw new Error('请在「个人云同步」登录后再访问云端')
    return { endpoint: browserProfile.endpoint, token }
  }
  const raw = await getSecureCloudCredentials()
  if (!raw) throw new Error('请先配置云同步服务器')
  let credentials: CloudCredentials
  try {
    credentials = JSON.parse(raw) as CloudCredentials
  } catch {
    throw new Error('云同步服务器配置无效，请重新保存')
  }
  const endpoint = normalizedEndpoint(credentials.endpoint)
  onConnect?.()
  const { token } = await login({ ...credentials, endpoint })
  return { endpoint, token }
}

type CloudAssetSession = () => ReturnType<typeof cloudSession>

export function createCloudAssetSession(initial?: Awaited<ReturnType<typeof cloudSession>>): CloudAssetSession {
  let session = initial && Promise.resolve(initial)
  return () => getBrowserCloudProfile()
    ? cloudSession()
    : session ??= cloudSession().catch((error) => {
      session = undefined
      throw error
    })
}

async function authenticatedJson<T>(endpoint: string, token: string, path: string, init?: RequestInit) {
  const browser = Boolean(getBrowserCloudProfile())
  const send = (accessToken: string) => fetchHarmonyCloud(`${endpoint}/api/v1/${path}`, {
    cache: 'no-store',
    ...(browser ? { credentials: 'omit', redirect: 'error' } : {}),
    ...init,
    headers: {
      authorization: `Bearer ${accessToken}`,
      ...(init?.body ? { 'content-type': 'application/json' } : {}),
      ...init?.headers,
    },
  })
  const response = await send(token)
  if (browser && response.status === 401) {
    if (getBrowserCloudToken() === token) lockBrowserCloud()
    const renewed = await resumeBrowserCloud()
    if (renewed) {
      const retry = await send(renewed)
      if (retry.status !== 401) return responseJson<T>(retry)
      if (getBrowserCloudToken() === renewed) lockBrowserCloud()
      throw new Error('服务器不接受续登后的凭据，请检查云同步账号')
    }
    throw new Error('云同步登录已过期，请重新登录')
  }
  return responseJson<T>(response)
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
  onBlocks: (done: number, total: number) => void,
) {
  const { url } = await authenticatedJson<{ url: string }>(endpoint, token, 'blobs/upload', {
    method: 'POST',
    body: JSON.stringify({ assetId: asset.id, mimeType: asset.mimeType }),
  })
  const payload = base64ImageBytes(dataUrl)
  const totalBlocks = Math.ceil(payload.length / BASE64_BYTES_PER_BLOCK)
  if (totalBlocks) onBlocks(0, totalBlocks)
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
    onBlocks(blockIds.length, totalBlocks)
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
  onBlocks: (done: number, total: number) => void,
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
    await uploadAsset(endpoint, token, asset, materialized.dataUrl, onBlocks)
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

async function seedInitialOutbox(report: ReportCloudProgress) {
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
  const total = collections.reduce((sum, [, entries]) => sum + entries.length, 0)
  let done = 0
  const show = () => report({
    message: '正在整理本机数据',
    detail: `已检查 ${done} / ${total} 项`,
    ...(total > 0 && { count: { done, total } }),
  })
  show()
  for (const [kind, entries] of collections) {
    for (const entry of entries) {
      const id = `${kind}:${entry.id}`
      if (!existing.has(id)) {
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
      done += 1
      if (done % 10 === 0 || done === total) show()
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

async function pushOutbox(endpoint: string, token: string, deviceId: string, report: ReportCloudProgress, previouslySent = 0) {
  let total = 0
  while (true) {
    const changes = await repository.listCloudOutbox()
    if (!changes.length) break
    const batch = changes.slice(0, PUSH_BATCH_SIZE)
    const wireChanges = []
    const sent = previouslySent + total
    const queued = sent + changes.length
    for (const [index, change] of batch.entries()) {
      const current = `正在处理第 ${sent + index + 1} 项，共 ${queued} 项；已提交 ${sent} 项`
      const attachment = change.kind === 'asset' && !change.deletedAt
      report({ message: attachment ? '正在读取并准备上传附件' : '正在准备上传本机变更', detail: current })
      wireChanges.push(await makeOutboxChange(endpoint, token, change, (done, total) => {
        report({
          message: done === total ? '正在确认附件已保存' : '正在上传附件',
          detail: `${current} · 已上传 ${done} / ${total} 个分块`,
          count: { done, total },
        })
      }))
    }
    report({ message: '正在向服务器提交本批变更', detail: `本批 ${batch.length} 项；已提交 ${sent} / ${queued} 项` })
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
    report({ message: '已提交本批变更', detail: `本次已提交 ${previouslySent + total} 项` })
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
  onPhase: (phase: string) => void,
  report: ReportCloudProgress,
) {
  let cursor = state.cursor
  let total = 0
  while (true) {
    onPhase(`获取云端索引（${cursor}）`)
    report({ message: '正在获取云端变更列表', detail: `已合并 ${total} 项` })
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
    const showDownload = (done: number) => report({
      message: '正在下载本批云端条目',
      detail: `本批已读取 ${done} / ${pageChanges.length} 项；已合并 ${total} 项`,
      count: { done, total: pageChanges.length },
    })
    showDownload(0)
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
        showDownload(index + chunk.length)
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
    report({ message: '正在合并到本机', detail: `本批 ${pageChanges.length} 项；已合并 ${total} 项` })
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
    report({ message: '正在保存同步进度', detail: `已合并 ${total + pageChanges.length} 项` })
    await repository.setCloudSyncState({ ...state, cursor })
    total += pageChanges.length
    if (!page.hasMore) break
  }
  return { cursor, received: total }
}

export async function synchronizeCloud(
  mergeSnapshot: (snapshot: LanSyncSnapshot) => Promise<unknown> = (snapshot) => mergeLanSyncSnapshot(snapshot, { fromCloud: true }),
  report: ReportCloudProgress = () => undefined,
) {
  const browserProfile = getBrowserCloudProfile()
  if (browserProfile && navigator.locks) {
    const key = JSON.stringify([browserProfile.endpoint, browserProfile.username])
    return navigator.locks.request(`carejournal-sync:${key}`, { ifAvailable: true }, (lock) => {
      if (!lock) throw new Error('此档案正在另一个标签页同步')
      return synchronizeCloudOnce(mergeSnapshot, report)
    })
  }
  return synchronizeCloudOnce(mergeSnapshot, report)
}

async function synchronizeCloudOnce(
  mergeSnapshot: (snapshot: LanSyncSnapshot) => Promise<unknown>,
  report: ReportCloudProgress,
) {
  if (!getBrowserCloudProfile() && Capacitor.getPlatform() !== 'android' && !isHarmonyPlatform()) {
    throw new Error('云同步目前支持 Android、鸿蒙和网页版')
  }
  let phase = '读取配置'
  try {
    report({ message: '正在读取同步配置' })
    const session = await cloudSession(() => {
      phase = '登录'
      report({ message: '正在连接个人服务器' })
    })
    const { endpoint, token } = session
    phase = '初始化本机数据'
    report({ message: '正在检查本机同步状态' })
    let state = await syncDeviceId()
    if (state.cloudMergeVersion !== 2) {
      phase = '检查旧版待上传变更'
      report({ message: '正在核对旧版待上传变更' })
      const pending = state.bootstrapped ? await repository.listCloudOutbox() : []
      state = { ...state, cursor: 0, cloudMergeVersion: 2, recoveringLegacy: pending.length > 0 }
      await repository.setCloudSyncState(state)
    }
    if (!state.bootstrapped) {
      await seedInitialOutbox(report)
      state = { ...state, bootstrapped: true }
      await repository.setCloudSyncState(state)
    }
    phase = '上传本机变更'
    if (!state.recoveringLegacy) report({ message: '正在检查待上传变更' })
    const sent = state.recoveringLegacy ? 0 : await pushOutbox(endpoint, token, state.deviceId, report)
    phase = '拉取云端变更'
    const pulled = await pullPages(endpoint, token, state, mergeSnapshot, (step) => { phase = step }, report)
    if (state.recoveringLegacy) {
      const pending = await repository.listCloudOutbox()
      if (pending.some((item) => item.kind === 'asset' && (item.deletedAt || (item.payload as MediaAsset | undefined)?.pendingSync))) {
        throw new Error('旧版同步仍有无法核对的素材待上传变更；为避免误删云端数据，已暂停上传')
      }
      state = { ...state, cursor: pulled.cursor, recoveringLegacy: false }
      await repository.setCloudSyncState(state)
    }
    phase = '提交合并变更'
    report({ message: '正在检查合并后的待提交变更', detail: `已提交 ${sent} 项，已合并 ${pulled.received} 项` })
    const mergedSent = await pushOutbox(endpoint, token, state.deviceId, report, sent)
    phase = '下载 DICOM 原图'
    const dicom = await cacheReferencedDicom(createCloudAssetSession(session), report)
    return { sent: sent + mergedSent, received: pulled.received, cursor: pulled.cursor, dicom }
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

async function fetchCloudAsset(assetId: string, session: CloudAssetSession) {
  if (!/^sha256:[a-f0-9]{64}$/.test(assetId)) throw new Error('无效的云端素材标识')
  const { endpoint, token } = await session()
  const result = await authenticatedJson<{ url: string }>(
    endpoint,
    token,
    `blobs/${encodeURIComponent(assetId)}`,
  )
  const response = await fetchHarmonyCloud(result.url)
  if (!response.ok) throw new Error(`下载云端影像失败（HTTP ${response.status}）`)
  return response
}

function blobDataUrl(blob: Blob) {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => typeof reader.result === 'string' ? resolve(reader.result) : reject(new Error('无法读取下载素材'))
    reader.onerror = () => reject(new Error('无法读取下载素材'))
    reader.readAsDataURL(blob)
  })
}

async function persistCloudAsset(assetId: string, blob: Blob) {
  if (!blob.size) throw new Error('云端影像文件为空')
  const asset = await repository.get<MediaAsset>('asset', assetId)
  if (!asset) throw new Error('本地找不到对应的影像记录')
  const dataUrl = await blobDataUrl(blob.slice(0, blob.size, asset.mimeType))
  const stored = await persistStoredImage({ ...asset, dataUrl, storagePath: undefined, localUri: undefined })
  const durable = { ...asset, ...stored, id: asset.id }
  delete durable.pendingSync
  await repository.cacheAsset(assetId, durable)
  return { ...durable, dataUrl }
}

async function localAsset(image?: StoredImage) {
  if (!image) return undefined
  if (image.dataUrl) return image
  if (!image.storagePath && !image.localUri && !image.sourceUri) return undefined
  try {
    const local = await materializeStoredImage(image)
    return local.dataUrl ? local : undefined
  } catch {
    return undefined
  }
}

export async function downloadCloudAsset(assetId: string) {
  const asset = await repository.get<MediaAsset>('asset', assetId)
  const local = await localAsset(asset)
  if (local) return local
  const cached = await repository.getDicomFile(assetId)
  if (cached && asset) return { ...asset, dataUrl: await blobDataUrl(cached) }
  const response = await fetchCloudAsset(assetId, createCloudAssetSession())
  return persistCloudAsset(assetId, await response.blob())
}

function dicomBlob(dataUrl: string) {
  const bytes = Uint8Array.from(atob(base64ImageBytes(dataUrl)), (character) => character.charCodeAt(0))
  if (!bytes.length) throw new Error('DICOM 文件为空')
  return new Blob([bytes], { type: 'application/dicom' })
}

const dicomDownloads = new Map<string, Promise<{ blob: Blob; cached: boolean }>>()

async function resolveDicom(image: StoredImage, session: CloudAssetSession) {
  const local = await localAsset(image)
  if (local) return { blob: dicomBlob(local.dataUrl), cached: true }
  const id = image.assetId
  if (!id) throw new Error('DICOM 内容不可用，请重新导入原文件')
  const pending = dicomDownloads.get(id)
  if (pending) return pending
  const work = (async () => {
    const cached = await repository.getDicomFile(id)
    if (cached) return { blob: cached, cached: true }
    const asset = await repository.get<MediaAsset>('asset', id)
    const stored = await localAsset(asset)
    if (stored) return { blob: dicomBlob(stored.dataUrl), cached: true }
    if (!asset) throw new Error('本地找不到对应的影像记录')
    const response = await fetchCloudAsset(id, session)
    const bytes = await response.arrayBuffer()
    if (!bytes.byteLength) throw new Error('云端影像文件为空')
    const blob = new Blob([bytes], { type: 'application/dicom' })
    try {
      if (repository.native) await persistCloudAsset(id, blob)
      else await repository.cacheDicomFile(id, bytes)
      return { blob, cached: true }
    } catch {
      // Bytes can still be viewed when storage is full; manual sync reports the cache miss.
      return { blob, cached: false }
    }
  })().finally(() => dicomDownloads.delete(id))
  dicomDownloads.set(id, work)
  return work
}

export async function readDicomBytes(image: StoredImage, session: CloudAssetSession) {
  return (await resolveDicom(image, session)).blob
}

async function cacheReferencedDicom(session: CloudAssetSession, report: ReportCloudProgress) {
  const records = await repository.list<ExamRecord>('record')
  const unique = new Map<string, StoredImage>()
  for (const { images } of records) {
    for (const image of images) {
      if (image.assetId && isDicomImage(image)) unique.set(image.assetId, image)
    }
  }
  const images = [...unique.values()]
  let next = 0
  let ready = 0
  let failed = 0
  const update = () => report({
    message: '正在同步 DICOM 原图',
    detail: `离线可用 ${ready} 张${failed ? `，未缓存 ${failed} 张` : ''}`,
    count: { done: ready + failed, total: images.length },
  })
  if (images.length) update()
  await Promise.all(Array.from({ length: Math.min(DICOM_READ_CONCURRENCY, images.length) }, async () => {
    while (next < images.length) {
      const image = images[next++]
      const result = await resolveDicom(image, session).catch(() => undefined)
      if (result?.cached) ready += 1
      else failed += 1
      update()
    }
  }))
  return { ready, failed }
}
