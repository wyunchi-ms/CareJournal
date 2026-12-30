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
  Mri3dModel,
  ReimbursementPlan,
  StoredImage,
  SyncTombstone,
  TreatmentEvent,
} from '../types'
import { newId } from '../types'
import { materializeStoredImage } from './folderImport'
import { persistStoredImage } from './imageStorage'
import { mergeLanSyncSnapshot } from './lanSync'
import { collectModelAssetRefs } from './mri3dProtocol'
import { readLocalModelBlob } from './mri3dLocalBlob'
import { getSecureCloudCredentials } from './secureCloudCredentials'
import {
  getBrowserCloudProfile,
  getBrowserCloudToken,
  isBrowserShareExpired,
  isBrowserShareMode,
  lockBrowserCloud,
  resumeBrowserCloud,
} from './browserCloudProfile'
import { normalizedEndpoint } from './cloudEndpoint'
import { isDicomImage } from './dicomImage'

export const CURRENT_CLOUD_MERGE_VERSION = 3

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

type TransferAuthMode = 'none' | 'bearer'
type BlobUploadMode = 'put' | 'azure-block'

interface BlobUploadTarget {
  url: string
  method?: 'PUT' | 'POST'
  headers?: Record<string, string>
  uploadMode?: BlobUploadMode
  auth?: TransferAuthMode
  expiresAt?: string
}

interface BlobDownloadTarget {
  url: string
  headers?: Record<string, string>
  auth?: TransferAuthMode
  expiresAt?: string
}

interface BatchUploadItem extends Partial<BlobUploadTarget> {
  exists: boolean
  blobName?: string
}

interface CloudPointer {
  seq: number
  kind: CloudSyncKind
  id: string
  deleted: boolean
  updatedAt: string
  payload?: unknown
  payloadUrl?: string
  payloadHeaders?: Record<string, string>
  payloadAuth?: TransferAuthMode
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
  serverCursor?: number
  hasRemoteChanges?: boolean
}

interface PullPageResponse {
  changes: CloudPointer[]
  serverCursor: number
  lastSeq?: number
  hasMore: boolean
}

interface SnapshotPageResponse {
  items: CloudPointer[]
  serverCursor: number
  headCursor?: number
  totalItems?: number
  hasMore: boolean
  nextCursor: string | null
}

export interface CloudSyncStatus {
  localCursor: number
  serverCursor: number
  hasChanges: boolean
  behindCount: number
}

export interface CloudSyncProgress {
  message: string
  detail?: string
  count?: { done: number; total: number }
  processed?: number
}

export interface CloudSyncOptions {
  prefetchDicom?: boolean
}

export type CloudShareLinkStatus = 'active' | 'expired' | 'revoked'

export interface CloudShareLink {
  id: string
  label: string
  createdAt: string
  expiresAt: string
  revokedAt?: string
  status: CloudShareLinkStatus
}

export interface CreatedCloudShareLink {
  id: string
  label: string
  days: number
  createdAt: string
  expiresAt: string
  shareCode: string
  shareUrl: string
}

type ReportCloudProgress = (progress: CloudSyncProgress) => void

const BASE64_BYTES_PER_BLOCK = 8 * 1024 * 1024
const PUSH_BATCH_SIZE = 50
const PULL_BATCH_SIZE = 100
const UPLOAD_CONCURRENCY = 4
const DOWNLOAD_URL_BATCH_SIZE = 200
export const DICOM_READ_CONCURRENCY = 4

const nativeTokenCache = new Map<string, { token: string; expiresAt: number }>()
const blobDownloadTargetCache = new Map<string, { target: BlobDownloadTarget; expiresAt: number }>()
const unsupportedSnapshotEndpoints = new Set<string>()
const unsupportedBatchDownloadEndpoints = new Set<string>()
const unsupportedBatchUploadEndpoints = new Set<string>()
const unsupportedMriModelEndpoints = new Set<string>()

class CloudHttpError extends Error {
  status: number

  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}

export class CloudBlobAuthError extends Error {
  readonly status: number

  constructor(status: number, message = '云端登录状态已失效，请重新登录后查看') {
    super(message)
    this.name = 'CloudBlobAuthError'
    this.status = status
  }
}

export function clearCloudSessionCache() {
  nativeTokenCache.clear()
  blobDownloadTargetCache.clear()
  unsupportedSnapshotEndpoints.clear()
  unsupportedBatchDownloadEndpoints.clear()
  unsupportedBatchUploadEndpoints.clear()
  unsupportedMriModelEndpoints.clear()
}

function parseExpiry(expiresAt: unknown, fallbackMs: number) {
  if (typeof expiresAt === 'string') {
    const parsed = Date.parse(expiresAt)
    if (Number.isFinite(parsed) && parsed > Date.now()) return parsed
  }
  return Date.now() + fallbackMs
}

function sanitizeTransferHeaders(headers?: Record<string, string>) {
  const result: Record<string, string> = {}
  if (!headers || typeof headers !== 'object') return result
  for (const [key, value] of Object.entries(headers)) {
    if (typeof key === 'string' && key.trim() && typeof value === 'string') {
      result[key] = value
    }
  }
  return result
}

function resolveTransferUrl(endpoint: string, rawUrl: string) {
  let resolved: URL
  try {
    resolved = new URL(rawUrl, `${endpoint}/`)
  } catch {
    throw new Error('云端返回的文件地址无效')
  }
  if (resolved.protocol !== 'https:' && resolved.protocol !== 'http:') {
    throw new Error('云端返回的文件地址协议不受支持')
  }
  if (isHarmonyPlatform() && resolved.protocol === 'http:' && resolved.origin !== new URL(endpoint).origin) {
    throw new Error('鸿蒙云同步仅允许从已配置的服务器通过 HTTP 传输文件')
  }
  return resolved.toString()
}

function shouldAttachBearer(endpoint: string, resolvedUrl: string, auth?: TransferAuthMode) {
  if (auth !== 'bearer') return false
  try {
    return new URL(resolvedUrl).origin === new URL(endpoint).origin
  } catch {
    return false
  }
}

function isLegacyAzureBlockBlobUrl(resolvedUrl: string) {
  try {
    const parsed = new URL(resolvedUrl)
    if (/\.(?:blob\.core\.(?:windows\.net|chinacloudapi\.cn|usgovcloudapi\.net)|blob\.storage\.azure\.net)$/i.test(parsed.hostname)) {
      return true
    }
    return parsed.searchParams.has('sig')
      && parsed.searchParams.has('se')
      && parsed.searchParams.has('sp')
      && parsed.searchParams.get('sr') === 'b'
  } catch {
    return false
  }
}

function resolveUploadMode(resolvedUrl: string, uploadMode?: BlobUploadMode): BlobUploadMode {
  if (uploadMode === 'put' || uploadMode === 'azure-block') return uploadMode
  return isLegacyAzureBlockBlobUrl(resolvedUrl) ? 'azure-block' : 'put'
}

function cachedDownloadTarget(endpoint: string, assetId: string) {
  const key = `${endpoint}\n${assetId}`
  const entry = blobDownloadTargetCache.get(key)
  if (!entry) return undefined
  if (entry.expiresAt <= Date.now() + 30_000) {
    blobDownloadTargetCache.delete(key)
    return undefined
  }
  return entry.target
}

function rememberDownloadTarget(endpoint: string, assetId: string, target: BlobDownloadTarget) {
  blobDownloadTargetCache.set(`${endpoint}\n${assetId}`, {
    target,
    expiresAt: parseExpiry(target.expiresAt, 50 * 60 * 1000),
  })
}

async function requestJson<T>(url: string, init?: RequestInit): Promise<T> {
  return responseJson<T>(await fetchHarmonyCloud(url, init))
}

async function responseJson<T>(response: Response): Promise<T> {
  if (!response.ok) {
    const body = await response.json().catch(() => undefined) as { error?: string } | undefined
    throw new CloudHttpError(response.status, body?.error || `云同步请求失败（HTTP ${response.status}）`)
  }
  if (response.status === 204) return undefined as T
  return response.json() as Promise<T>
}

async function login(credentials: CloudCredentials) {
  return requestJson<{ token: string; expiresIn?: number; expiresAt?: string }>(`${normalizedEndpoint(credentials.endpoint)}/api/v1/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: credentials.username, password: credentials.password }),
  })
}

export async function testCloudConnection(credentials: CloudCredentials) {
  const endpoint = normalizedEndpoint(credentials.endpoint)
  const cacheKey = `${endpoint}\n${credentials.username ?? ''}`
  nativeTokenCache.delete(cacheKey)
  const result = await login({ ...credentials, endpoint })
  const expiresAt = typeof result.expiresAt === 'string' && Number.isFinite(Date.parse(result.expiresAt))
    ? Date.parse(result.expiresAt)
    : Date.now() + Math.min(typeof result.expiresIn === 'number' && result.expiresIn > 0 ? result.expiresIn : 3600, 30 * 24 * 3600) * 1000
  nativeTokenCache.set(cacheKey, { token: result.token, expiresAt })
}

async function readNativeCredentials(): Promise<{ endpoint: string; credentials: CloudCredentials }> {
  const raw = await getSecureCloudCredentials()
  if (!raw) throw new Error('请先配置云同步服务器')
  let credentials: CloudCredentials
  try {
    credentials = JSON.parse(raw) as CloudCredentials
  } catch {
    throw new Error('云同步服务器配置无效，请重新保存')
  }
  return { endpoint: normalizedEndpoint(credentials.endpoint), credentials }
}

async function cloudSession(onConnect?: () => void, forceRefresh = false) {
  const browserProfile = getBrowserCloudProfile()
  if (browserProfile) {
    const token = await resumeBrowserCloud()
    if (!token) throw new Error('请在「云同步」登录后再访问云端')
    return { endpoint: browserProfile.endpoint, token }
  }
  const { endpoint, credentials } = await readNativeCredentials()
  const cacheKey = `${endpoint}\n${credentials.username}`
  const cached = !forceRefresh ? nativeTokenCache.get(cacheKey) : undefined
  if (cached && cached.expiresAt > Date.now() + 60_000) {
    return { endpoint, token: cached.token }
  }
  onConnect?.()
  const result = await login({ ...credentials, endpoint })
  const expiresAt = typeof result.expiresAt === 'string' && Number.isFinite(Date.parse(result.expiresAt))
    ? Date.parse(result.expiresAt)
    : Date.now() + Math.min(typeof result.expiresIn === 'number' && result.expiresIn > 0 ? result.expiresIn : 3600, 30 * 24 * 3600) * 1000
  nativeTokenCache.set(cacheKey, { token: result.token, expiresAt })
  return { endpoint, token: result.token }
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
  if (response.status === 401) {
    if (browser) {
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
    const refreshed = await cloudSession(undefined, true)
    const retry = await send(refreshed.token)
    if (retry.status !== 401) return responseJson<T>(retry)
    throw new Error('服务器不接受续登后的凭据，请检查云同步账号')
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

function decodeBase64Bytes(base64: string): Uint8Array<ArrayBuffer> {
  if (!base64) return new Uint8Array(new ArrayBuffer(0))
  const chunkSize = 4 * 1024 * 1024
  const chunks: Uint8Array<ArrayBuffer>[] = []
  let totalLength = 0
  for (let offset = 0; offset < base64.length; offset += chunkSize) {
    const binary = atob(base64.slice(offset, Math.min(base64.length, offset + chunkSize)))
    const chunk = new Uint8Array(new ArrayBuffer(binary.length))
    for (let i = 0; i < binary.length; i += 1) chunk[i] = binary.charCodeAt(i)
    chunks.push(chunk)
    totalLength += chunk.byteLength
  }
  if (chunks.length === 1) return chunks[0]
  const bytes = new Uint8Array(new ArrayBuffer(totalLength))
  let position = 0
  for (const chunk of chunks) {
    bytes.set(chunk, position)
    position += chunk.byteLength
  }
  return bytes
}

async function renewBearerToken(currentToken: string): Promise<string | undefined> {
  if (getBrowserCloudProfile()) {
    if (getBrowserCloudToken() === currentToken) lockBrowserCloud()
    return resumeBrowserCloud()
  }
  return (await cloudSession(undefined, true)).token
}

async function sendTransferRequest(
  endpoint: string,
  token: string,
  resolvedUrl: string,
  auth: TransferAuthMode | undefined,
  buildInit: (accessToken?: string) => RequestInit,
) {
  const useBearer = shouldAttachBearer(endpoint, resolvedUrl, auth)
  const response = await fetchHarmonyCloud(resolvedUrl, buildInit(useBearer ? token : undefined))
  if (response.status === 401 && useBearer) {
    const renewed = await renewBearerToken(token)
    if (renewed) {
      return fetchHarmonyCloud(resolvedUrl, buildInit(renewed))
    }
  }
  return response
}

async function uploadDirectToUrl(
  endpoint: string,
  token: string,
  target: BlobUploadTarget,
  resolvedUrl: string,
  mimeType: string,
  dataUrl: string,
  onBlocks: (done: number, total: number) => void,
) {
  const payload = base64ImageBytes(dataUrl)
  const bytes = decodeBase64Bytes(payload)
  if (bytes.byteLength === 0) throw new Error('不能上传空素材')
  onBlocks(0, 1)
  const baseHeaders = sanitizeTransferHeaders(target.headers)
  const hasContentType = Object.keys(baseHeaders).some((key) => key.toLowerCase() === 'content-type')
  const method = target.method === 'POST' ? 'POST' : 'PUT'
  const response = await sendTransferRequest(endpoint, token, resolvedUrl, target.auth, (accessToken) => ({
    method,
    headers: {
      ...(!hasContentType ? { 'content-type': mimeType || 'application/octet-stream' } : {}),
      ...baseHeaders,
      ...(accessToken ? { authorization: `Bearer ${accessToken}` } : {}),
    },
    body: bytes,
  }))
  if (!response.ok) throw new Error(`核磁/报告素材上传失败（HTTP ${response.status}），可安全重试`)
  onBlocks(1, 1)
}

async function uploadBlocksToUrl(
  endpoint: string,
  token: string,
  target: BlobUploadTarget,
  resolvedUrl: string,
  mimeType: string,
  dataUrl: string,
  onBlocks: (done: number, total: number) => void,
) {
  const payload = base64ImageBytes(dataUrl)
  const totalBlocks = Math.ceil(payload.length / BASE64_BYTES_PER_BLOCK)
  if (totalBlocks) onBlocks(0, totalBlocks)
  const baseHeaders = sanitizeTransferHeaders(target.headers)
  const blockIds: string[] = []
  for (let offset = 0, index = 0; offset < payload.length; offset += BASE64_BYTES_PER_BLOCK, index += 1) {
    const chunk = payload.slice(offset, Math.min(payload.length, offset + BASE64_BYTES_PER_BLOCK))
    const binary = atob(chunk)
    const bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0))
    const blockId = blockIdentifier(index)
    const blockUrl = new URL(resolvedUrl)
    blockUrl.searchParams.set('comp', 'block')
    blockUrl.searchParams.set('blockid', blockId)
    const response = await sendTransferRequest(endpoint, token, blockUrl.toString(), target.auth, (accessToken) => ({
      method: 'PUT',
      headers: {
        ...baseHeaders,
        'x-ms-version': '2023-11-03',
        ...(accessToken ? { authorization: `Bearer ${accessToken}` } : {}),
      },
      body: bytes,
    }))
    if (!response.ok) throw new Error(`核磁/报告素材上传失败（HTTP ${response.status}），可安全重试`)
    blockIds.push(blockId)
    onBlocks(blockIds.length, totalBlocks)
  }
  if (blockIds.length === 0) throw new Error('不能上传空素材')
  const list = blockIds.map((id) => `<Latest>${id}</Latest>`).join('')
  const xml = `<?xml version="1.0" encoding="utf-8"?><BlockList>${list}</BlockList>`
  const commitUrl = new URL(resolvedUrl)
  commitUrl.searchParams.set('comp', 'blocklist')
  const committed = await sendTransferRequest(endpoint, token, commitUrl.toString(), target.auth, (accessToken) => ({
    method: 'PUT',
    headers: {
      ...baseHeaders,
      'x-ms-version': '2023-11-03',
      'x-ms-blob-content-type': mimeType || 'application/octet-stream',
      'content-type': 'application/xml',
      ...(accessToken ? { authorization: `Bearer ${accessToken}` } : {}),
    },
    body: xml,
  }))
  if (!committed.ok) throw new Error(`无法完成素材上传（HTTP ${committed.status}），可安全重试`)
}

async function uploadAsset(
  endpoint: string,
  token: string,
  asset: MediaAsset,
  onBlocks: (done: number, total: number) => void,
  prefetched?: BatchUploadItem,
): Promise<{ skipped: boolean }> {
  if (prefetched?.exists) return { skipped: true }
  let target: BlobUploadTarget | undefined = prefetched?.url
    ? {
      url: prefetched.url,
      method: prefetched.method,
      headers: prefetched.headers,
      uploadMode: prefetched.uploadMode,
      auth: prefetched.auth,
      expiresAt: prefetched.expiresAt,
    }
    : undefined
  if (!target) {
    const result = await authenticatedJson<BlobUploadTarget & { alreadyExists?: boolean }>(endpoint, token, 'blobs/upload', {
      method: 'POST',
      body: JSON.stringify({ assetId: asset.id, mimeType: asset.mimeType }),
    })
    if (result.alreadyExists) return { skipped: true }
    target = result
  }
  if (!target.url) throw new Error('服务器未返回有效的附件上传地址')
  let materialized = await materializeStoredImage(asset)
  if (!materialized.dataUrl && materialized.storagePath) {
    materialized = await materializeStoredImage(materialized)
  }
  if (!materialized.dataUrl) {
    throw new Error(`素材“${asset.name}”在本机不可用，无法上传云端`)
  }
  const resolvedUrl = resolveTransferUrl(endpoint, target.url)
  const mode = resolveUploadMode(resolvedUrl, target.uploadMode)
  if (mode === 'azure-block') {
    await uploadBlocksToUrl(endpoint, token, target, resolvedUrl, asset.mimeType, materialized.dataUrl, onBlocks)
  } else {
    await uploadDirectToUrl(endpoint, token, target, resolvedUrl, asset.mimeType, materialized.dataUrl, onBlocks)
  }
  return { skipped: false }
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

async function uploadRawBytesDirect(
  endpoint: string,
  token: string,
  target: BlobUploadTarget,
  resolvedUrl: string,
  mimeType: string,
  bytes: Uint8Array,
) {
  if (bytes.byteLength === 0) throw new Error('不能上传空模型资源')
  const baseHeaders = sanitizeTransferHeaders(target.headers)
  const hasContentType = Object.keys(baseHeaders).some((key) => key.toLowerCase() === 'content-type')
  const method = target.method === 'POST' ? 'POST' : 'PUT'
  const response = await sendTransferRequest(endpoint, token, resolvedUrl, target.auth, (accessToken) => ({
    method,
    headers: {
      ...(!hasContentType ? { 'content-type': mimeType || 'application/octet-stream' } : {}),
      ...baseHeaders,
      ...(accessToken ? { authorization: `Bearer ${accessToken}` } : {}),
    },
    body: bytes.slice().buffer as ArrayBuffer,
  }))
  if (!response.ok) throw new Error(`3D 模型资源上传失败（HTTP ${response.status}），可安全重试`)
}

async function uploadRawBytesBlocks(
  endpoint: string,
  token: string,
  target: BlobUploadTarget,
  resolvedUrl: string,
  mimeType: string,
  bytes: Uint8Array,
) {
  const rawBlockSize = 6 * 1024 * 1024
  const baseHeaders = sanitizeTransferHeaders(target.headers)
  const blockIds: string[] = []
  for (let offset = 0, index = 0; offset < bytes.byteLength; offset += rawBlockSize, index += 1) {
    const chunk = bytes.subarray(offset, Math.min(bytes.byteLength, offset + rawBlockSize))
    const blockId = blockIdentifier(index)
    const blockUrl = new URL(resolvedUrl)
    blockUrl.searchParams.set('comp', 'block')
    blockUrl.searchParams.set('blockid', blockId)
    const response = await sendTransferRequest(endpoint, token, blockUrl.toString(), target.auth, (accessToken) => ({
      method: 'PUT',
      headers: {
        ...baseHeaders,
        'x-ms-version': '2023-11-03',
        ...(accessToken ? { authorization: `Bearer ${accessToken}` } : {}),
      },
      body: chunk.slice().buffer as ArrayBuffer,
    }))
    if (!response.ok) throw new Error(`3D 模型资源上传失败（HTTP ${response.status}），可安全重试`)
    blockIds.push(blockId)
  }
  if (blockIds.length === 0) throw new Error('不能上传空模型资源')
  const list = blockIds.map((id) => `<Latest>${id}</Latest>`).join('')
  const xml = `<?xml version="1.0" encoding="utf-8"?><BlockList>${list}</BlockList>`
  const commitUrl = new URL(resolvedUrl)
  commitUrl.searchParams.set('comp', 'blocklist')
  const committed = await sendTransferRequest(endpoint, token, commitUrl.toString(), target.auth, (accessToken) => ({
    method: 'PUT',
    headers: {
      ...baseHeaders,
      'x-ms-version': '2023-11-03',
      'x-ms-blob-content-type': mimeType || 'application/octet-stream',
      'content-type': 'application/xml',
      ...(accessToken ? { authorization: `Bearer ${accessToken}` } : {}),
    },
    body: xml,
  }))
  if (!committed.ok) throw new Error(`无法完成 3D 模型资源上传（HTTP ${committed.status}），可安全重试`)
}

async function uploadModelBlobsIfLocal(endpoint: string, token: string, model: Mri3dModel) {
  const refs = collectModelAssetRefs(model)
  for (const ref of refs) {
    const local = await readLocalModelBlob(ref.assetId)
    if (!local) continue
    const result = await authenticatedJson<BlobUploadTarget & { alreadyExists?: boolean }>(endpoint, token, 'blobs/upload', {
      method: 'POST',
      body: JSON.stringify({ assetId: ref.assetId, mimeType: ref.mimeType }),
    })
    if (result.alreadyExists || !result.url) continue
    const resolvedUrl = resolveTransferUrl(endpoint, result.url)
    const mode = resolveUploadMode(resolvedUrl, result.uploadMode)
    if (mode === 'azure-block') {
      await uploadRawBytesBlocks(endpoint, token, result, resolvedUrl, ref.mimeType, local.bytes)
    } else {
      await uploadRawBytesDirect(endpoint, token, result, resolvedUrl, ref.mimeType, local.bytes)
    }
  }
}

async function makeOutboxChange(
  endpoint: string,
  token: string,
  change: CloudOutboxChange,
  onBlocks: (done: number, total: number) => void,
  prefetched?: BatchUploadItem,
) {
  let payload = change.payload
  let skippedAsset = false
  if (!change.deletedAt && change.kind === 'asset') {
    const asset = change.payload as MediaAsset
    const uploaded = await uploadAsset(endpoint, token, asset, onBlocks, prefetched)
    skippedAsset = uploaded.skipped
    payload = {
      ...asset,
      dataUrl: '',
      storagePath: undefined,
      localUri: undefined,
      sourceUri: undefined,
      sourceKey: undefined,
      pendingSync: undefined,
    }
  } else if (!change.deletedAt && change.kind === 'mriModel') {
    await uploadModelBlobsIfLocal(endpoint, token, change.payload as Mri3dModel)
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
  return {
    wire: { opId, kind: change.kind, id: change.entityId, updatedAt: change.updatedAt, deletedAt: change.deletedAt, payload: canonical },
    skippedAsset,
  }
}

async function digestHex(value: string) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('')
}

async function prefetchUploadBatch(
  endpoint: string,
  token: string,
  assets: MediaAsset[],
): Promise<Record<string, BatchUploadItem> | undefined> {
  if (assets.length < 2 || unsupportedBatchUploadEndpoints.has(endpoint)) return undefined
  const unique = new Map<string, string>()
  for (const asset of assets) {
    if (/^sha256:[a-f0-9]{64}$/.test(asset.id) && !unique.has(asset.id)) {
      unique.set(asset.id, asset.mimeType || 'application/octet-stream')
    }
  }
  if (unique.size < 2) return undefined
  try {
    const result = await authenticatedJson<{ items?: Record<string, BatchUploadItem> }>(
      endpoint,
      token,
      'blobs/upload-batch',
      {
        method: 'POST',
        body: JSON.stringify({
          assets: [...unique.entries()].map(([assetId, mimeType]) => ({ assetId, mimeType })),
        }),
      },
    )
    if (!result || typeof result.items !== 'object' || result.items === null) {
      unsupportedBatchUploadEndpoints.add(endpoint)
      return undefined
    }
    return result.items
  } catch (error) {
    if (error instanceof CloudHttpError && (error.status === 404 || error.status === 405)) {
      unsupportedBatchUploadEndpoints.add(endpoint)
      return undefined
    }
    throw error
  }
}

async function seedInitialOutbox(report: ReportCloudProgress) {
  const [events, templates, records, pins, plans, assets, mriModels] = await Promise.all([
    repository.list<TreatmentEvent>('event'),
    repository.list<ChemotherapyTemplate>('chemotherapyTemplate'),
    repository.list<ExamRecord>('record'),
    repository.list<ChartPin>('pin'),
    repository.list<ReimbursementPlan>('reimbursementPlan'),
    repository.list<MediaAsset>('asset'),
    repository.list<Mri3dModel>('mriModel'),
  ])
  const collections: Array<[CloudSyncKind, { id: string; updatedAt?: string; createdAt?: string }[]]> = [
    ['event', events],
    ['chemotherapyTemplate', templates],
    ['record', records],
    ['pin', pins],
    ['reimbursementPlan', plans],
    ['asset', assets],
    ['mriModel', mriModels],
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

async function pushOutbox(
  endpoint: string,
  token: string,
  deviceId: string,
  initialCursor: number,
  report: ReportCloudProgress,
  previouslySent = 0,
) {
  let total = 0
  let skippedAssets = 0
  let currentCursor = initialCursor
  let sawPush = false
  let canSkipPull = true

  while (true) {
    const allChanges = await repository.listCloudOutbox()
    const changes = unsupportedMriModelEndpoints.has(endpoint)
      ? allChanges.filter((change) => change.kind !== 'mriModel')
      : allChanges
    if (!changes.length) break
    sawPush = true
    const batch = changes.slice(0, PUSH_BATCH_SIZE)
    const sent = previouslySent + total
    const queued = sent + changes.length

    const batchAssets = batch
      .filter((change) => change.kind === 'asset' && !change.deletedAt)
      .map((change) => change.payload as MediaAsset)
    if (batchAssets.length >= 2) {
      report({
        message: '正在核对云端已有附件',
        detail: `本批待检查 ${batchAssets.length} 个附件（已提交 ${sent} / ${queued} 条记录与索引）`,
        count: { done: sent, total: queued },
      })
    }
    const prefetchedUploads = await prefetchUploadBatch(endpoint, token, batchAssets)

    const wireChanges = new Array<Awaited<ReturnType<typeof makeOutboxChange>>['wire']>(batch.length)
    if (batchAssets.length <= 1) {
      for (const [index, change] of batch.entries()) {
        const current = `正在处理第 ${sent + index + 1} / ${queued} 条记录与索引（已提交 ${sent} 条）`
        const attachment = change.kind === 'asset' && !change.deletedAt
        report({
          message: attachment ? '正在读取并准备上传附件' : '正在准备上传本机变更',
          detail: current,
          count: { done: sent + index, total: queued },
        })
        const prepared = await makeOutboxChange(
          endpoint,
          token,
          change,
          (done, blockTotal) => {
            report({
              message: done === blockTotal ? '正在确认附件已保存' : '正在上传附件',
              detail: `${current} · 已上传 ${done} / ${blockTotal} 个分块`,
              count: { done, total: blockTotal },
            })
          },
          attachment ? prefetchedUploads?.[change.entityId] : undefined,
        )
        if (prepared.skippedAsset) skippedAssets += 1
        wireChanges[index] = prepared.wire
      }
    } else {
      let preparedCount = 0
      let next = 0
      const updateBatchProgress = () => report({
        message: '正在并发准备与上传附件',
        detail: `已完成 ${sent + preparedCount} / ${queued} 条记录与索引${skippedAssets ? `（秒传跳过 ${skippedAssets} 个）` : ''}`,
        count: { done: sent + preparedCount, total: queued },
      })
      updateBatchProgress()
      await Promise.all(Array.from({ length: Math.min(UPLOAD_CONCURRENCY, batch.length) }, async () => {
        while (next < batch.length) {
          const index = next++
          const change = batch[index]
          const attachment = change.kind === 'asset' && !change.deletedAt
          const prepared = await makeOutboxChange(
            endpoint,
            token,
            change,
            () => undefined,
            attachment ? prefetchedUploads?.[change.entityId] : undefined,
          )
          if (prepared.skippedAsset) skippedAssets += 1
          wireChanges[index] = prepared.wire
          preparedCount += 1
          updateBatchProgress()
        }
      }))
    }

    report({
      message: '正在向服务器提交本批变更',
      detail: `本批 ${batch.length} 条；已提交 ${sent} / ${queued} 条记录与索引`,
      count: { done: sent, total: queued },
    })
    let result: SyncBatchResult
    try {
      result = await authenticatedJson<SyncBatchResult>(endpoint, token, 'sync', {
        method: 'POST',
        body: JSON.stringify({ deviceId, lastCursor: currentCursor, changes: wireChanges }),
      })
    } catch (error) {
      if (error instanceof CloudHttpError && error.status === 400 && batch.some((change) => change.kind === 'mriModel')) {
        unsupportedMriModelEndpoints.add(endpoint)
        continue
      }
      throw error
    }
    const committedIds = new Set(result.committed.map(({ opId }) => opId))
    const latestOutbox = new Map((await repository.listCloudOutbox()).map((item) => [item.id, item]))
    for (const [index, change] of batch.entries()) {
      const wire = wireChanges[index]
      if (wire && committedIds.has(wire.opId)) {
        const latest = latestOutbox.get(change.id)
        if (latest?.updatedAt === change.updatedAt && latest.deletedAt === change.deletedAt) {
          await repository.removeCloudOutbox(change.id)
        }
      }
    }
    if (result.hasRemoteChanges === false && typeof result.serverCursor === 'number') {
      currentCursor = Math.max(currentCursor, result.serverCursor)
    } else {
      canSkipPull = false
    }
    total += result.committed.length
    report({
      message: '已提交本批变更',
      detail: `本次已提交 ${previouslySent + total} / ${queued} 条记录与索引`,
      count: { done: Math.min(previouslySent + total, queued), total: queued },
    })
  }

  return {
    sent: total,
    skippedAssets,
    serverCursor: currentCursor,
    canSkipPull: sawPush && canSkipPull,
  }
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
    mriModels: [],
    tombstones: [],
  }
}

async function applyPointersToLocal(
  endpoint: string,
  token: string,
  pointers: CloudPointer[],
  state: CloudState,
  mergeSnapshot: (snapshot: LanSyncSnapshot) => Promise<unknown>,
  onPhase: (phase: string) => void,
  report: ReportCloudProgress,
  cursorLabel: number,
  totalSoFar: number,
  overallCount?: { done: number; total: number },
) {
  const snapshot = emptySnapshot()
  const tombstones = new Map<string, SyncTombstone>()
  const byKind = {
    event: new Map<string, TreatmentEvent>(),
    chemotherapyTemplate: new Map<string, ChemotherapyTemplate>(),
    record: new Map<string, ExamRecord>(),
    pin: new Map<string, ChartPin>(),
    reimbursementPlan: new Map<string, ReimbursementPlan>(),
    asset: new Map<string, MediaAsset>(),
    mriModel: new Map<string, Mri3dModel>(),
  }

  const applyEntity = (change: CloudPointer, payload: unknown) => {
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
      case 'mriModel': byKind.mriModel.set(change.id, payload as Mri3dModel); break
    }
  }

  const remotePointers: CloudPointer[] = []
  for (const change of pointers) {
    if (change.deleted) {
      const id = `${change.kind}:${change.id}`
      tombstones.set(id, {
        id,
        entityKind: change.kind,
        entityId: change.id,
        deletedAt: change.updatedAt,
        updatedAt: change.updatedAt,
      })
    } else if (change.payload !== undefined) {
      applyEntity(change, change.payload)
    } else {
      remotePointers.push(change)
    }
  }

  if (remotePointers.length > 0) {
    onPhase(`下载云端条目（${cursorLabel}）`)
    const showDownload = (done: number) => report({
      message: '正在下载本批云端条目',
      detail: overallCount
        ? `已下载 ${Math.min(totalSoFar + done, overallCount.total)} / ${overallCount.total} 条记录与索引`
        : `本批已读取 ${done} / ${remotePointers.length} 条；累计 ${totalSoFar + done} 条`,
      count: overallCount
        ? { done: Math.min(totalSoFar + done, overallCount.total), total: overallCount.total }
        : { done, total: remotePointers.length },
      processed: totalSoFar + done,
    })
    showDownload(0)
    for (let index = 0; index < remotePointers.length; index += 8) {
      const chunk = remotePointers.slice(index, index + 8)
      const payloads = await Promise.all(chunk.map(async (change) => {
        if (!change.payloadUrl) throw new Error('云端变更缺少数据地址')
        const resolvedUrl = resolveTransferUrl(endpoint, change.payloadUrl)
        const baseHeaders = sanitizeTransferHeaders(change.payloadHeaders)
        const response = await sendTransferRequest(endpoint, token, resolvedUrl, change.payloadAuth, (accessToken) => ({
          ...(Object.keys(baseHeaders).length > 0 || accessToken
            ? {
              headers: {
                ...baseHeaders,
                ...(accessToken ? { authorization: `Bearer ${accessToken}` } : {}),
              },
            }
            : {}),
        }))
        return { change, payload: await responseJson<unknown>(response) }
      }))
      for (const { change, payload } of payloads) {
        applyEntity(change, payload)
      }
      showDownload(index + chunk.length)
    }
  }

  snapshot.events = [...byKind.event.values()]
  snapshot.chemotherapyTemplates = [...byKind.chemotherapyTemplate.values()]
  snapshot.records = [...byKind.record.values()]
  snapshot.pins = [...byKind.pin.values()]
  snapshot.reimbursementPlans = [...byKind.reimbursementPlan.values()]
  snapshot.assets = [...byKind.asset.values()]
  snapshot.mriModels = [...byKind.mriModel.values()]
  snapshot.tombstones = [...tombstones.values()]

  onPhase(`合并云端条目（${cursorLabel}）`)
  const mergedSoFar = totalSoFar + pointers.length
  report({
    message: '正在合并到本机',
    detail: overallCount
      ? `已合并 ${overallCount.done} / ${overallCount.total} 条记录与附件索引（核磁原图点开再缓存）`
      : `已下载 ${mergedSoFar} 条记录与附件索引（本批 ${pointers.length} 条）`,
    ...(overallCount ? { count: overallCount } : { processed: mergedSoFar }),
  })
  await mergeSnapshot(snapshot)

  if (state.recoveringLegacy) {
    const outbox = await repository.listCloudOutbox()
    for (const change of pointers) {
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
}

async function pullSnapshot(
  endpoint: string,
  token: string,
  state: CloudState,
  mergeSnapshot: (snapshot: LanSyncSnapshot) => Promise<unknown>,
  onPhase: (phase: string) => void,
  report: ReportCloudProgress,
): Promise<{ cursor: number; headCursor: number; received: number } | undefined> {
  if (unsupportedSnapshotEndpoints.has(endpoint)) return undefined
  let cursorToken: string | undefined
  let anchorCursor: number | undefined
  let latestHeadCursor = 0
  let knownTotalItems: number | undefined
  let total = 0

  while (true) {
    onPhase('获取云端快照')
    report({
      message: '正在拉取云端记录与索引',
      detail: knownTotalItems
        ? `已同步 ${total} / ${knownTotalItems} 条记录与附件索引（核磁原图点开再缓存）`
        : total > 0
          ? `已下载 ${total} 条记录与附件索引（核磁原图点开再缓存）`
          : '正在向服务器查询最新列表…',
      ...(knownTotalItems && knownTotalItems > 0
        ? { count: { done: Math.min(total, knownTotalItems), total: knownTotalItems } }
        : total > 0
          ? { processed: total }
          : {}),
    })
    const query = `sync/snapshot?limit=${PULL_BATCH_SIZE}&includePayload=true${cursorToken ? `&cursorToken=${encodeURIComponent(cursorToken)}` : ''}`
    let page: SnapshotPageResponse
    try {
      page = await authenticatedJson<SnapshotPageResponse>(endpoint, token, query)
    } catch (error) {
      if (!cursorToken && error instanceof CloudHttpError && (error.status === 404 || error.status === 405)) {
        unsupportedSnapshotEndpoints.add(endpoint)
        return undefined
      }
      throw error
    }
    if (!page || !Array.isArray(page.items) || typeof page.serverCursor !== 'number') {
      if (!cursorToken) {
        unsupportedSnapshotEndpoints.add(endpoint)
        return undefined
      }
      throw new Error('云端快照响应格式无效')
    }
    if (anchorCursor === undefined) anchorCursor = page.serverCursor
    if (typeof page.totalItems === 'number' && Number.isFinite(page.totalItems) && page.totalItems > 0) {
      knownTotalItems = page.totalItems
    }
    latestHeadCursor = Math.max(latestHeadCursor, page.headCursor ?? page.serverCursor)

    if (page.items.length > 0) {
      const nextTotal = total + page.items.length
      const overallCount = knownTotalItems
        ? { done: Math.min(nextTotal, knownTotalItems), total: knownTotalItems }
        : !page.hasMore
          ? { done: nextTotal, total: nextTotal }
          : undefined
      await applyPointersToLocal(endpoint, token, page.items, state, mergeSnapshot, onPhase, report, anchorCursor, total, overallCount)
      total = nextTotal
    }
    if (!page.hasMore || !page.nextCursor) break
    cursorToken = page.nextCursor
  }

  const cursor = anchorCursor ?? 0
  onPhase(`保存同步进度（${cursor}）`)
  report({
    message: '正在保存同步进度',
    detail: `已同步 ${total} 条记录与附件索引`,
    count: { done: Math.max(1, total), total: Math.max(1, total) },
  })
  await repository.setCloudSyncState({ ...state, cursor })
  return { cursor, headCursor: Math.max(cursor, latestHeadCursor), received: total }
}

async function pullPages(
  endpoint: string,
  token: string,
  state: CloudState,
  mergeSnapshot: (snapshot: LanSyncSnapshot) => Promise<unknown>,
  onPhase: (phase: string) => void,
  report: ReportCloudProgress,
) {
  const startCursor = state.cursor
  let cursor = state.cursor
  let targetCursor = state.cursor
  let total = 0
  const cursorCount = (currentCursor: number) => {
    const span = targetCursor - startCursor
    if (span <= 0) return undefined
    return { done: Math.min(span, Math.max(0, currentCursor - startCursor)), total: span }
  }
  while (true) {
    onPhase(`获取云端索引（${cursor}）`)
    const currentProgress = cursorCount(cursor)
    report({
      message: '正在获取云端变更列表',
      detail: total > 0 ? `已更新 ${total} 条记录与附件索引` : '正在向服务器查询最新变更…',
      ...(currentProgress ? { count: currentProgress } : total > 0 ? { processed: total } : {}),
    })
    const excludeParam = !state.recoveringLegacy && state.deviceId
      ? `&excludeDeviceId=${encodeURIComponent(state.deviceId)}`
      : ''
    const page = await authenticatedJson<PullPageResponse>(
      endpoint,
      token,
      `sync?cursor=${cursor}&limit=${PULL_BATCH_SIZE}&includePayload=true&compact=true${excludeParam}`,
    )
    if (typeof page.serverCursor === 'number') {
      targetCursor = Math.max(targetCursor, page.serverCursor)
    }
    if (!page.changes.length) {
      const prevCursor = cursor
      const nextCursor = Math.max(cursor, page.lastSeq ?? 0, page.hasMore ? 0 : page.serverCursor)
      if (nextCursor > cursor) {
        cursor = nextCursor
        await repository.setCloudSyncState({ ...state, cursor })
      }
      if (page.hasMore && nextCursor > prevCursor) continue
      break
    }
    const pageChanges = [...page.changes].sort((a, b) => a.seq - b.seq)
    const nextCursor = Math.max(cursor, page.lastSeq ?? pageChanges.at(-1)!.seq, page.hasMore ? 0 : page.serverCursor)
    const nextCount = cursorCount(nextCursor)
    await applyPointersToLocal(endpoint, token, pageChanges, state, mergeSnapshot, onPhase, report, cursor, total, nextCount)
    cursor = nextCursor
    total += pageChanges.length
    onPhase(`保存同步进度（${cursor}）`)
    report({
      message: '正在保存同步进度',
      detail: `已更新 ${total} 条记录与附件索引`,
      ...(nextCount && { count: nextCount }),
    })
    await repository.setCloudSyncState({ ...state, cursor })
    if (!page.hasMore) break
  }
  return { cursor, received: total }
}

export async function checkCloudSyncStatus(): Promise<CloudSyncStatus | undefined> {
  try {
    const state = await repository.getCloudSyncState<CloudState>()
    const needsMergeUpgrade = (state?.cloudMergeVersion ?? 0) < CURRENT_CLOUD_MERGE_VERSION
    const localCursor = needsMergeUpgrade ? 0 : (state?.cursor ?? 0)
    const { endpoint, token } = await cloudSession()
    const result = await authenticatedJson<{ serverCursor?: number; hasChanges?: boolean; behindCount?: number }>(
      endpoint,
      token,
      `sync/status?cursor=${localCursor}`,
    )
    if (typeof result?.serverCursor !== 'number') return undefined
    return {
      localCursor,
      serverCursor: result.serverCursor,
      hasChanges: Boolean(result.hasChanges ?? result.serverCursor > localCursor),
      behindCount: typeof result.behindCount === 'number'
        ? result.behindCount
        : Math.max(0, result.serverCursor - localCursor),
    }
  } catch {
    return undefined
  }
}

export async function synchronizeCloud(
  mergeSnapshot: (snapshot: LanSyncSnapshot) => Promise<unknown> = (snapshot) => mergeLanSyncSnapshot(snapshot, { fromCloud: true }),
  report: ReportCloudProgress = () => undefined,
  options: CloudSyncOptions = {},
) {
  const browserProfile = getBrowserCloudProfile()
  if (browserProfile && navigator.locks) {
    const key = JSON.stringify([browserProfile.endpoint, browserProfile.username])
    return navigator.locks.request(`carejournal-sync:${key}`, { ifAvailable: true }, (lock) => {
      if (!lock) throw new Error('此档案正在另一个标签页同步')
      return synchronizeCloudOnce(mergeSnapshot, report, options)
    })
  }
  return synchronizeCloudOnce(mergeSnapshot, report, options)
}

async function synchronizeCloudOnce(
  mergeSnapshot: (snapshot: LanSyncSnapshot) => Promise<unknown>,
  report: ReportCloudProgress,
  options: CloudSyncOptions,
) {
  if (!getBrowserCloudProfile() && Capacitor.getPlatform() !== 'android' && !isHarmonyPlatform()) {
    throw new Error('云同步目前支持 Android、鸿蒙和网页版')
  }
  const readOnlyShare = isBrowserShareMode()
  if (readOnlyShare && isBrowserShareExpired()) {
    throw new Error('此分享链接已过期，无法继续访问')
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
    if (readOnlyShare) {
      if (state.cloudMergeVersion !== CURRENT_CLOUD_MERGE_VERSION || !state.bootstrapped) {
        const needsBackfill = (state.cloudMergeVersion ?? 0) < CURRENT_CLOUD_MERGE_VERSION && state.cursor > 0
        state = {
          ...state,
          ...(needsBackfill ? { cursor: 0 } : {}),
          cloudMergeVersion: CURRENT_CLOUD_MERGE_VERSION,
          bootstrapped: true,
          recoveringLegacy: false,
        }
        await repository.setCloudSyncState(state)
      }
      phase = '拉取云端变更'
      let pulled = { cursor: state.cursor, received: 0 }
      if (state.cursor === 0) {
        const snapshotResult = await pullSnapshot(endpoint, token, state, mergeSnapshot, (step) => { phase = step }, report)
        if (snapshotResult) {
          state = { ...state, cursor: snapshotResult.cursor }
          if (snapshotResult.headCursor > snapshotResult.cursor) {
            const delta = await pullPages(endpoint, token, state, mergeSnapshot, (step) => { phase = step }, report)
            pulled = { cursor: delta.cursor, received: snapshotResult.received + delta.received }
          } else {
            pulled = { cursor: snapshotResult.cursor, received: snapshotResult.received }
          }
        } else {
          pulled = await pullPages(endpoint, token, state, mergeSnapshot, (step) => { phase = step }, report)
        }
      } else {
        pulled = await pullPages(endpoint, token, state, mergeSnapshot, (step) => { phase = step }, report)
      }
      state = { ...state, cursor: pulled.cursor }
      return {
        sent: 0,
        received: pulled.received,
        cursor: state.cursor,
        skippedAssets: 0,
        dicom: { ready: 0, failed: 0 },
      }
    }
    if (state.cloudMergeVersion !== CURRENT_CLOUD_MERGE_VERSION) {
      const fromLegacyV1 = (state.cloudMergeVersion ?? 0) < 2
      if (fromLegacyV1) {
        phase = '检查旧版待上传变更'
        report({ message: '正在核对旧版待上传变更' })
      }
      const pending = fromLegacyV1 && state.bootstrapped ? await repository.listCloudOutbox() : []
      state = { ...state, cursor: 0, cloudMergeVersion: CURRENT_CLOUD_MERGE_VERSION, recoveringLegacy: pending.length > 0 }
      await repository.setCloudSyncState(state)
    }
    if (!state.bootstrapped) {
      await seedInitialOutbox(report)
      state = { ...state, bootstrapped: true }
      await repository.setCloudSyncState(state)
    }

    phase = '上传本机变更'
    if (!state.recoveringLegacy) report({ message: '正在检查待上传变更' })
    const initialPush = state.recoveringLegacy
      ? { sent: 0, skippedAssets: 0, serverCursor: state.cursor, canSkipPull: false }
      : await pushOutbox(endpoint, token, state.deviceId, state.cursor, report)

    let pulled = { cursor: state.cursor, received: 0 }
    if (initialPush.canSkipPull) {
      state = { ...state, cursor: initialPush.serverCursor }
      await repository.setCloudSyncState(state)
      pulled = { cursor: state.cursor, received: 0 }
    } else {
      phase = '拉取云端变更'
      if (state.cursor === 0 && !state.recoveringLegacy) {
        const snapshotResult = await pullSnapshot(endpoint, token, state, mergeSnapshot, (step) => { phase = step }, report)
        if (snapshotResult) {
          state = { ...state, cursor: snapshotResult.cursor }
          if (snapshotResult.headCursor > snapshotResult.cursor) {
            const delta = await pullPages(endpoint, token, state, mergeSnapshot, (step) => { phase = step }, report)
            pulled = { cursor: delta.cursor, received: snapshotResult.received + delta.received }
          } else {
            pulled = { cursor: snapshotResult.cursor, received: snapshotResult.received }
          }
        } else {
          pulled = await pullPages(endpoint, token, state, mergeSnapshot, (step) => { phase = step }, report)
        }
      } else {
        pulled = await pullPages(endpoint, token, state, mergeSnapshot, (step) => { phase = step }, report)
      }
    }

    state = { ...state, cursor: pulled.cursor }
    if (state.recoveringLegacy) {
      const pending = await repository.listCloudOutbox()
      if (pending.some((item) => item.kind === 'asset' && (item.deletedAt || (item.payload as MediaAsset | undefined)?.pendingSync))) {
        throw new Error('旧版同步仍有无法核对的素材待上传变更；为避免误删云端数据，已暂停上传')
      }
      state = { ...state, cursor: pulled.cursor, recoveringLegacy: false }
      await repository.setCloudSyncState(state)
    }

    phase = '提交合并变更'
    report({ message: '正在检查合并后的待提交变更', detail: `已提交 ${initialPush.sent} 项，已合并 ${pulled.received} 项` })
    const mergedPush = await pushOutbox(endpoint, token, state.deviceId, state.cursor, report, initialPush.sent)
    if (mergedPush.canSkipPull) {
      state = { ...state, cursor: mergedPush.serverCursor }
      await repository.setCloudSyncState(state)
    }

    const dicom = options.prefetchDicom
      ? await (async () => {
        phase = '下载 DICOM 原图'
        return cacheReferencedDicom(createCloudAssetSession(session), report)
      })()
      : { ready: 0, failed: 0 }

    return {
      sent: initialPush.sent + mergedPush.sent,
      received: pulled.received,
      cursor: state.cursor,
      skippedAssets: initialPush.skippedAssets + mergedPush.skippedAssets,
      dicom,
    }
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

export async function prefetchCloudAssetUrls(
  assetIds: string[],
  session: CloudAssetSession = createCloudAssetSession(),
) {
  const validIds = [...new Set(assetIds.filter((id) => /^sha256:[a-f0-9]{64}$/.test(id)))]
  if (!validIds.length) return
  const { endpoint, token } = await session()
  if (unsupportedBatchDownloadEndpoints.has(endpoint)) return
  const missing = validIds.filter((id) => !cachedDownloadTarget(endpoint, id))
  if (!missing.length) return

  for (let offset = 0; offset < missing.length; offset += DOWNLOAD_URL_BATCH_SIZE) {
    const chunk = missing.slice(offset, offset + DOWNLOAD_URL_BATCH_SIZE)
    try {
      const result = await authenticatedJson<{ urls?: Record<string, BlobDownloadTarget> }>(
        endpoint,
        token,
        'blobs/download-urls',
        {
          method: 'POST',
          body: JSON.stringify({ assetIds: chunk }),
        },
      )
      if (!result || typeof result.urls !== 'object' || result.urls === null) {
        unsupportedBatchDownloadEndpoints.add(endpoint)
        return
      }
      for (const [assetId, entry] of Object.entries(result.urls)) {
        if (entry && typeof entry.url === 'string' && entry.url) {
          rememberDownloadTarget(endpoint, assetId, entry)
        }
      }
    } catch (error) {
      if (error instanceof CloudHttpError && (error.status === 404 || error.status === 405)) {
        unsupportedBatchDownloadEndpoints.add(endpoint)
        return
      }
      throw error
    }
  }
}

async function fetchDownloadTarget(endpoint: string, token: string, target: BlobDownloadTarget) {
  const resolvedUrl = resolveTransferUrl(endpoint, target.url)
  const baseHeaders = sanitizeTransferHeaders(target.headers)
  return sendTransferRequest(endpoint, token, resolvedUrl, target.auth, (accessToken) => ({
    ...(Object.keys(baseHeaders).length > 0 || accessToken
      ? {
        headers: {
          ...baseHeaders,
          ...(accessToken ? { authorization: `Bearer ${accessToken}` } : {}),
        },
      }
      : {}),
  }))
}

async function fetchCloudAsset(assetId: string, session: CloudAssetSession) {
  if (!/^sha256:[a-f0-9]{64}$/.test(assetId)) throw new Error('无效的云端素材标识')
  const { endpoint, token } = await session()
  const cached = cachedDownloadTarget(endpoint, assetId)
  if (cached) {
    const direct = await fetchDownloadTarget(endpoint, token, cached)
    if (direct.ok) return direct
    if (direct.status !== 401 && direct.status !== 403) {
      throw new Error(`下载云端影像失败（HTTP ${direct.status}）`)
    }
    blobDownloadTargetCache.delete(`${endpoint}\n${assetId}`)
  }
  const result = await authenticatedJson<BlobDownloadTarget>(
    endpoint,
    token,
    `blobs/${encodeURIComponent(assetId)}`,
  )
  rememberDownloadTarget(endpoint, assetId, result)
  const response = await fetchDownloadTarget(endpoint, token, result)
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

export async function isCloudSyncConfigured(): Promise<boolean> {
  if (getBrowserCloudProfile()) return true
  try {
    const raw = await getSecureCloudCredentials()
    if (!raw) return false
    const creds = JSON.parse(raw) as Partial<CloudCredentials>
    return Boolean(creds?.endpoint && creds?.username && creds?.password)
  } catch {
    return false
  }
}

export async function downloadCloudBinaryAsset(assetId: string, signal?: AbortSignal): Promise<Uint8Array> {
  if (!/^sha256:[a-f0-9]{64}$/.test(assetId)) throw new Error('无效的云端模型资源标识')
  if (signal?.aborted) throw new DOMException('已取消加载', 'AbortError')
  let sessionInfo: { endpoint: string; token: string }
  try {
    sessionInfo = await createCloudAssetSession()()
  } catch (error) {
    if (error instanceof CloudHttpError && (error.status === 401 || error.status === 403)) {
      throw new CloudBlobAuthError(error.status)
    }
    if (error instanceof Error && /登录已失效|重新登录|未登录|401|403/.test(error.message)) {
      throw new CloudBlobAuthError(401, error.message)
    }
    throw error
  }
  if (signal?.aborted) throw new DOMException('已取消加载', 'AbortError')
  const { endpoint, token } = sessionInfo
  let target = cachedDownloadTarget(endpoint, assetId)
  if (!target) {
    try {
      target = await authenticatedJson<BlobDownloadTarget>(
        endpoint,
        token,
        `blobs/${encodeURIComponent(assetId)}`,
      )
      rememberDownloadTarget(endpoint, assetId, target)
    } catch (error) {
      if (error instanceof CloudHttpError && (error.status === 401 || error.status === 403)) {
        throw new CloudBlobAuthError(error.status)
      }
      throw error
    }
  }
  if (signal?.aborted) throw new DOMException('已取消加载', 'AbortError')
  const resolvedUrl = resolveTransferUrl(endpoint, target.url)
  const baseHeaders = sanitizeTransferHeaders(target.headers)
  const response = await sendTransferRequest(endpoint, token, resolvedUrl, target.auth, (accessToken) => ({
    signal,
    ...(Object.keys(baseHeaders).length > 0 || accessToken
      ? {
        headers: {
          ...baseHeaders,
          ...(accessToken ? { authorization: `Bearer ${accessToken}` } : {}),
        },
      }
      : {}),
  }))
  if (response.status === 401 || response.status === 403) {
    blobDownloadTargetCache.delete(`${endpoint}\n${assetId}`)
    throw new CloudBlobAuthError(response.status)
  }
  if (!response.ok) throw new Error(`下载云端 3D 模型资源失败（HTTP ${response.status}）`)
  const buffer = await response.arrayBuffer()
  if (!buffer.byteLength) throw new Error('云端 3D 模型资源为空')
  return new Uint8Array(buffer)
}

function dicomBlob(dataUrl: string) {
  const bytes = Uint8Array.from(atob(base64ImageBytes(dataUrl)), (character) => character.charCodeAt(0))
  if (!bytes.length) throw new Error('DICOM 文件为空')
  return new Blob([bytes], { type: 'application/dicom' })
}

const dicomDownloads = new Map<string, Promise<{ blob: Blob; cached: boolean }>>()

async function resolveDicom(
  image: StoredImage,
  session: CloudAssetSession,
  onRemoteMiss?: () => Promise<void>,
) {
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
    await onRemoteMiss?.()
    const response = await fetchCloudAsset(id, session)
    const bytes = await response.arrayBuffer()
    if (!bytes.byteLength) throw new Error('云端影像文件为空')
    const blob = new Blob([bytes], { type: 'application/dicom' })
    try {
      if (repository.native) await persistCloudAsset(id, blob)
      else await repository.cacheDicomFile(id, bytes)
      return { blob, cached: true }
    } catch {
      // Bytes can still be viewed when storage is full; manual cache reports the cache miss.
      return { blob, cached: false }
    }
  })().finally(() => dicomDownloads.delete(id))
  dicomDownloads.set(id, work)
  return work
}

export async function readDicomBytes(
  image: StoredImage,
  session: CloudAssetSession,
  onRemoteMiss?: () => Promise<void>,
) {
  return (await resolveDicom(image, session, onRemoteMiss)).blob
}

async function cacheDicomList(
  images: StoredImage[],
  session: CloudAssetSession,
  report: ReportCloudProgress,
) {
  const unique = new Map<string, StoredImage>()
  for (const image of images) {
    if (image.assetId && isDicomImage(image)) unique.set(image.assetId, image)
  }
  const items = [...unique.values()]
  if (!items.length) return { ready: 0, failed: 0 }

  let prefetched: Promise<void> | undefined
  const ensurePrefetched = () => {
    prefetched ??= prefetchCloudAssetUrls(
      items.map((image) => image.assetId!).filter(Boolean),
      session,
    ).catch(() => undefined)
    return prefetched
  }

  let next = 0
  let ready = 0
  let failed = 0
  const update = () => report({
    message: '正在缓存 DICOM 原图',
    detail: `已处理 ${ready + failed} / ${items.length} 张 · 离线可用 ${ready} 张${failed ? `，未缓存 ${failed} 张` : ''}`,
    count: { done: ready + failed, total: items.length },
  })
  update()
  await Promise.all(Array.from({ length: Math.min(DICOM_READ_CONCURRENCY, items.length) }, async () => {
    while (next < items.length) {
      const image = items[next++]
      const result = await resolveDicom(image, session, ensurePrefetched).catch(() => undefined)
      if (result?.cached) ready += 1
      else failed += 1
      update()
    }
  }))
  return { ready, failed }
}

async function cacheReferencedDicom(session: CloudAssetSession, report: ReportCloudProgress) {
  const records = await repository.list<ExamRecord>('record')
  return cacheDicomList(records.flatMap((record) => record.images), session, report)
}

export async function cacheExamDicom(images: StoredImage[], report: ReportCloudProgress = () => undefined) {
  return cacheDicomList(images, createCloudAssetSession(), report)
}

export async function cacheAllReferencedDicom(report: ReportCloudProgress = () => undefined) {
  return cacheReferencedDicom(createCloudAssetSession(), report)
}

export function buildShareLinkUrl(endpoint: string, shareCode: string, sharePath?: string) {
  const normalized = normalizedEndpoint(endpoint)
  const hash = `#share=${encodeURIComponent(shareCode)}&endpoint=${encodeURIComponent(normalized)}`
  if (typeof window !== 'undefined' && import.meta.env.VITE_CAREJOURNAL_BROWSER === '1') {
    try {
      if (window.location.origin && /^https?:$/i.test(window.location.protocol)) {
        const basePath = window.location.pathname || '/'
        return `${window.location.origin}${basePath}${hash}`
      }
    } catch {
      // Fall back to server-hosted browser path.
    }
  }
  const basePath = sharePath && sharePath.startsWith('/')
    ? sharePath.split('#', 1)[0]
    : '/api/v1/app/'
  return `${normalized}${basePath}${hash}`
}

function mapShareEndpointError(error: unknown, fallback: string): never {
  if (error instanceof CloudHttpError) {
    if (error.status === 404 || error.status === 405) {
      throw new Error('当前云同步服务器版本暂不支持限时分享，请先升级服务端')
    }
    if (error.status === 403) {
      throw new Error('只读分享模式无权管理分享链接')
    }
    throw new Error(error.message || fallback)
  }
  if (error instanceof Error) throw error
  throw new Error(fallback)
}

export async function createCloudShareLink(options: { days: number; label?: string }): Promise<CreatedCloudShareLink> {
  if (isBrowserShareMode()) throw new Error('只读分享模式无权创建新的分享链接')
  const days = Math.floor(options.days)
  if (!Number.isInteger(days) || days < 1 || days > 365) {
    throw new Error('有效天数需为 1~365 之间的整数')
  }
  const label = (options.label ?? '').trim()
  const { endpoint, token } = await cloudSession()
  try {
    const result = await authenticatedJson<{
      id: string
      label: string
      days: number
      createdAt: string
      expiresAt: string
      shareCode: string
      sharePath?: string
    }>(endpoint, token, 'shares', {
      method: 'POST',
      body: JSON.stringify({ days, ...(label ? { label } : {}) }),
    })
    return {
      id: result.id,
      label: result.label ?? '',
      days: result.days ?? days,
      createdAt: result.createdAt,
      expiresAt: result.expiresAt,
      shareCode: result.shareCode,
      shareUrl: buildShareLinkUrl(endpoint, result.shareCode, result.sharePath),
    }
  } catch (error) {
    mapShareEndpointError(error, '创建分享链接失败')
  }
}

export async function listCloudShareLinks(): Promise<CloudShareLink[]> {
  if (isBrowserShareMode()) return []
  const { endpoint, token } = await cloudSession()
  try {
    const result = await authenticatedJson<{ shares?: CloudShareLink[] }>(endpoint, token, 'shares')
    return Array.isArray(result?.shares) ? result.shares : []
  } catch (error) {
    mapShareEndpointError(error, '读取分享列表失败')
  }
}

export async function revokeCloudShareLink(shareId: string): Promise<void> {
  if (isBrowserShareMode()) throw new Error('只读分享模式无权撤销分享链接')
  const { endpoint, token } = await cloudSession()
  try {
    await authenticatedJson(endpoint, token, `shares/${encodeURIComponent(shareId)}/revoke`, {
      method: 'POST',
    })
  } catch (error) {
    mapShareEndpointError(error, '撤销分享链接失败')
  }
}
