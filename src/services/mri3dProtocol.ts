import type {
  Mri3dAssetRef,
  Mri3dCameraPreset,
  Mri3dMarkerData,
  Mri3dMeshData,
  Mri3dModel,
  Mri3dRegionSummary,
  Mri3dSceneBundle,
  Mri3dScope,
  Mri3dSeriesSummary,
  Mri3dSlicePack,
  Mri3dSliceProjection,
  Mri3dSliceSeriesData,
  Mri3dTraceData,
} from '../types'

export const MRI3D_SCHEMA_VERSION = 1 as const
export const MRI3D_SCENE_FORMAT = 'carejournal-mri3d-scene-v1' as const
export const MRI3D_SLICE_PACK_FORMAT = 'carejournal-mri3d-slices-v1' as const
export const MRI3D_BUNDLE_MANIFEST_FORMAT = 'carejournal-mri3d-bundle-v1' as const

export const DEFAULT_MRI3D_DISCLAIMER =
  '3D 重建模型与原片切片联动仅用于空间位置辅助对照查看，不代表确诊结论，请以医院正式影像报告和主治医生评估为准。'

const SHA256_HEX = /^[a-f0-9]{64}$/
const ASSET_ID_PATTERN = /^sha256:([a-f0-9]{64})$/
const HEX_COLOR_PATTERN = /^#[0-9a-fA-F]{6}$/
const SAFE_DATA_IMAGE_PREFIX = /^data:image\/(?:png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/
const RAW_BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/
const ALLOWED_SCOPES = new Set<Mri3dScope>(['combined', 'head', 'spine', 'other'])
const ALLOWED_ASSET_ROLES = new Set(['scene', 'slices', 'glb', 'extra'])
const ALLOWED_MIME_TYPES = new Set([
  'application/json',
  'application/gzip',
  'model/gltf-binary',
  'application/octet-stream',
])

export class Mri3dProtocolError extends Error {
  readonly code: 'invalid_schema' | 'unsupported_version' | 'corrupt_binary' | 'unsafe_payload'

  constructor(code: Mri3dProtocolError['code'], message: string) {
    super(message)
    this.name = 'Mri3dProtocolError'
    this.code = code
  }
}

export interface DecodedMri3dMesh {
  id: string
  label: string
  layer: 0 | 1
  color: [number, number, number]
  colorHex: string
  opacity: number
  translucent: boolean
  defaultVisible: boolean
  regionId?: string
  positions: Float32Array
  indices: Uint32Array
  ao?: Uint8Array
}

export interface SceneBounds {
  min: [number, number, number]
  max: [number, number, number]
  center: [number, number, number]
  radius: number
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

function isVec3(value: unknown): value is [number, number, number] {
  return Array.isArray(value) && value.length === 3 && value.every(isFiniteNumber)
}

function isVec2(value: unknown): value is [number, number] {
  return Array.isArray(value) && value.length === 2 && value.every(isFiniteNumber)
}

function cleanText(value: unknown, maxLen = 240): string {
  return typeof value === 'string' ? value.trim().slice(0, maxLen) : ''
}

export function hexToRgbNormalized(hex: string): [number, number, number] {
  const normalized = HEX_COLOR_PATTERN.test(hex) ? hex : '#60a5fa'
  return [
    parseInt(normalized.slice(1, 3), 16) / 255,
    parseInt(normalized.slice(3, 5), 16) / 255,
    parseInt(normalized.slice(5, 7), 16) / 255,
  ]
}

export function decodeBase64ToBytes(value: string, label = 'binary'): Uint8Array {
  if (typeof value !== 'string' || !value || value.length % 4 !== 0 || !RAW_BASE64_PATTERN.test(value)) {
    throw new Mri3dProtocolError('corrupt_binary', `3D 模型 ${label} 数据编码无效`)
  }
  try {
    const binary = atob(value)
    const bytes = new Uint8Array(binary.length)
    for (let index = 0; index < binary.length; index += 1) {
      bytes[index] = binary.charCodeAt(index)
    }
    return bytes
  } catch {
    throw new Mri3dProtocolError('corrupt_binary', `3D 模型 ${label} 解码失败`)
  }
}

export function decodeFloat32B64(value: string, label = 'pos'): Float32Array {
  const bytes = decodeBase64ToBytes(value, label)
  if (bytes.byteLength === 0 || bytes.byteLength % 12 !== 0) {
    throw new Mri3dProtocolError('corrupt_binary', `3D 网格顶点数据长度无效（${label}）`)
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const count = bytes.byteLength / 4
  const out = new Float32Array(count)
  for (let index = 0; index < count; index += 1) {
    const coordinate = view.getFloat32(index * 4, true)
    if (!Number.isFinite(coordinate)) {
      throw new Mri3dProtocolError('corrupt_binary', `3D 网格顶点包含无效数值（${label}）`)
    }
    out[index] = coordinate
  }
  return out
}

export function decodeUint32B64(value: string, vertexCount: number, label = 'idx'): Uint32Array {
  const bytes = decodeBase64ToBytes(value, label)
  if (bytes.byteLength === 0 || bytes.byteLength % 12 !== 0) {
    throw new Mri3dProtocolError('corrupt_binary', `3D 网格索引数据长度无效（${label}）`)
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const count = bytes.byteLength / 4
  const out = new Uint32Array(count)
  for (let index = 0; index < count; index += 1) {
    const vertexIndex = view.getUint32(index * 4, true)
    if (vertexIndex >= vertexCount) {
      throw new Mri3dProtocolError('corrupt_binary', `3D 网格索引越界（${label}）`)
    }
    out[index] = vertexIndex
  }
  return out
}

export function decodeUint8B64(value: string, expectedLength: number, label = 'ao'): Uint8Array {
  const bytes = decodeBase64ToBytes(value, label)
  if (bytes.byteLength !== expectedLength) {
    throw new Mri3dProtocolError('corrupt_binary', `3D 网格环境光遮蔽数据长度不匹配（${label}）`)
  }
  return bytes
}

export function validateAssetRef(raw: unknown): Mri3dAssetRef {
  if (!isRecord(raw)) throw new Mri3dProtocolError('invalid_schema', '3D 模型资源引用格式无效')
  const assetId = cleanText(raw.assetId, 128)
  const match = ASSET_ID_PATTERN.exec(assetId)
  if (!match) throw new Mri3dProtocolError('invalid_schema', '3D 模型资源 SHA-256 标识无效')
  const sha256 = cleanText(raw.sha256, 64) || match[1]
  if (!SHA256_HEX.test(sha256) || sha256 !== match[1]) {
    throw new Mri3dProtocolError('invalid_schema', '3D 模型资源摘要不一致')
  }
  const name = cleanText(raw.name, 160)
  if (!name || name.includes('..') || name.includes('/') || name.includes('\\')) {
    throw new Mri3dProtocolError('unsafe_payload', '3D 模型资源文件名无效')
  }
  const mimeType = cleanText(raw.mimeType, 128).toLowerCase()
  if (!ALLOWED_MIME_TYPES.has(mimeType)) {
    throw new Mri3dProtocolError('unsafe_payload', `不支持的 3D 模型资源类型：${mimeType || '未知'}`)
  }
  const role = cleanText(raw.role, 32)
  if (!ALLOWED_ASSET_ROLES.has(role)) {
    throw new Mri3dProtocolError('invalid_schema', '3D 模型资源用途无效')
  }
  const size = raw.size === undefined ? undefined : Number(raw.size)
  if (size !== undefined && (!Number.isInteger(size) || size < 0)) {
    throw new Mri3dProtocolError('invalid_schema', '3D 模型资源大小无效')
  }
  const seriesIds = Array.isArray(raw.seriesIds)
    ? raw.seriesIds.map((item) => cleanText(item, 64)).filter(Boolean)
    : undefined
  const encoding = raw.encoding === 'gzip' ? 'gzip' : raw.encoding === 'identity' ? 'identity' : undefined

  return {
    assetId,
    sha256,
    name,
    mimeType,
    role: role as Mri3dAssetRef['role'],
    ...(size !== undefined ? { size } : {}),
    ...(seriesIds && seriesIds.length > 0 ? { seriesIds } : {}),
    ...(encoding ? { encoding } : {}),
  }
}

function validateRegionSummary(raw: unknown): Mri3dRegionSummary {
  if (!isRecord(raw)) throw new Mri3dProtocolError('invalid_schema', '3D 关注区域描述格式无效')
  const id = cleanText(raw.id, 64)
  const label = cleanText(raw.label, 120)
  if (!id || !label) throw new Mri3dProtocolError('invalid_schema', '3D 关注区域缺少标识或名称')
  const category = raw.category === 'anatomy' || raw.category === 'sample' ? raw.category : 'highlight'
  const anatomyRegion = raw.anatomyRegion === 'head' || raw.anatomyRegion === 'spine' || raw.anatomyRegion === 'combined'
    ? raw.anatomyRegion
    : undefined
  const color = HEX_COLOR_PATTERN.test(cleanText(raw.color, 16)) ? cleanText(raw.color, 16) : '#ef4444'
  const opacity = isFiniteNumber(raw.opacity) ? Math.min(1, Math.max(0, raw.opacity)) : undefined
  const code = cleanText(raw.code, 16) || undefined
  const defaultSeriesId = cleanText(raw.defaultSeriesId, 64) || undefined
  const defaultSliceIndex = Number.isInteger(raw.defaultSliceIndex) && Number(raw.defaultSliceIndex) >= 0
    ? Number(raw.defaultSliceIndex)
    : undefined
  const note = cleanText(raw.note, 400) || undefined
  return {
    id,
    label,
    category,
    color,
    ...(code ? { code } : {}),
    ...(anatomyRegion ? { anatomyRegion } : {}),
    ...(opacity !== undefined ? { opacity } : {}),
    ...(defaultSeriesId ? { defaultSeriesId } : {}),
    ...(defaultSliceIndex !== undefined ? { defaultSliceIndex } : {}),
    ...(note ? { note } : {}),
  }
}

export function validateMri3dModel(raw: unknown): Mri3dModel {
  if (!isRecord(raw)) throw new Mri3dProtocolError('invalid_schema', '3D 模型实体格式无效')
  if (raw.schemaVersion !== MRI3D_SCHEMA_VERSION) {
    throw new Mri3dProtocolError('unsupported_version', `不支持的 3D 模型协议版本：${String(raw.schemaVersion ?? '未知')}`)
  }
  const id = cleanText(raw.id, 128)
  const title = cleanText(raw.title, 160)
  if (!id || !title) throw new Mri3dProtocolError('invalid_schema', '3D 模型缺少 ID 或标题')
  const scopeRaw = cleanText(raw.scope, 32) as Mri3dScope
  const scope: Mri3dScope = ALLOWED_SCOPES.has(scopeRaw) ? scopeRaw : 'other'
  const linkedRecordIds = Array.isArray(raw.linkedRecordIds)
    ? [...new Set(raw.linkedRecordIds.map((item) => cleanText(item, 128)).filter(Boolean))]
    : []
  const regions = Array.isArray(raw.regions) ? raw.regions.map(validateRegionSummary) : []

  if (!isRecord(raw.assets)) throw new Mri3dProtocolError('invalid_schema', '3D 模型缺少资源清单')
  const scene = raw.assets.scene ? validateAssetRef(raw.assets.scene) : undefined
  const glb = raw.assets.glb ? validateAssetRef(raw.assets.glb) : undefined
  const slicePacks = Array.isArray(raw.assets.slicePacks)
    ? raw.assets.slicePacks.map(validateAssetRef)
    : undefined

  if (!scene && !glb) {
    throw new Mri3dProtocolError('invalid_schema', '3D 模型至少需要包含场景数据或 GLB 资源')
  }

  const now = new Date().toISOString()
  const stats = isRecord(raw.stats)
    ? {
      ...(Number.isInteger(raw.stats.meshCount) ? { meshCount: Number(raw.stats.meshCount) } : {}),
      ...(Number.isInteger(raw.stats.seriesCount) ? { seriesCount: Number(raw.stats.seriesCount) } : {}),
      ...(Number.isInteger(raw.stats.sliceCount) ? { sliceCount: Number(raw.stats.sliceCount) } : {}),
      ...(Number.isInteger(raw.stats.totalBytes) ? { totalBytes: Number(raw.stats.totalBytes) } : {}),
    }
    : undefined

  return {
    id,
    schemaVersion: MRI3D_SCHEMA_VERSION,
    title,
    ...(cleanText(raw.subtitle, 200) ? { subtitle: cleanText(raw.subtitle, 200) } : {}),
    ...(cleanText(raw.studyDate, 32) ? { studyDate: cleanText(raw.studyDate, 32) } : {}),
    ...(cleanText(raw.roundKey, 64) ? { roundKey: cleanText(raw.roundKey, 64) } : {}),
    scope,
    linkedRecordIds,
    ...(cleanText(raw.summary, 600) ? { summary: cleanText(raw.summary, 600) } : {}),
    ...(cleanText(raw.disclaimer, 400) ? { disclaimer: cleanText(raw.disclaimer, 400) } : {}),
    regions,
    assets: {
      ...(scene ? { scene } : {}),
      ...(slicePacks && slicePacks.length > 0 ? { slicePacks } : {}),
      ...(glb ? { glb } : {}),
    },
    ...(stats && Object.keys(stats).length > 0 ? { stats } : {}),
    ...(Number.isInteger(raw.version) && Number(raw.version) > 0 ? { version: Number(raw.version) } : {}),
    createdAt: cleanText(raw.createdAt, 64) || now,
    updatedAt: cleanText(raw.updatedAt, 64) || now,
  }
}

export function normalizeSliceFrameSrc(frame: string): string {
  const trimmed = typeof frame === 'string' ? frame.trim() : ''
  if (!trimmed) throw new Mri3dProtocolError('corrupt_binary', '切片图像帧为空')
  if (trimmed.startsWith('data:')) {
    if (!SAFE_DATA_IMAGE_PREFIX.test(trimmed)) {
      throw new Mri3dProtocolError('unsafe_payload', '切片图像仅允许安全位图格式（PNG/JPEG/WebP）')
    }
    return trimmed
  }
  if (!RAW_BASE64_PATTERN.test(trimmed) || trimmed.length % 4 !== 0) {
    throw new Mri3dProtocolError('corrupt_binary', '切片图像 Base64 编码无效')
  }
  // Detect JPEG (/9j/) or WebP (UklGR) vs PNG (iVBORw0)
  if (trimmed.startsWith('/9j/')) return `data:image/jpeg;base64,${trimmed}`
  if (trimmed.startsWith('UklGR')) return `data:image/webp;base64,${trimmed}`
  return `data:image/png;base64,${trimmed}`
}

function validateCameraPreset(raw: unknown): Mri3dCameraPreset | undefined {
  if (!isRecord(raw)) return undefined
  if (!isVec3(raw.target) || !isFiniteNumber(raw.distance) || raw.distance <= 0) return undefined
  if (!isFiniteNumber(raw.yaw) || !isFiniteNumber(raw.pitch)) return undefined
  return {
    target: [raw.target[0], raw.target[1], raw.target[2]],
    distance: raw.distance,
    yaw: raw.yaw,
    pitch: raw.pitch,
  }
}

function validateSliceProjection(raw: unknown): Mri3dSliceProjection | null {
  if (!isRecord(raw)) return null
  const regionId = cleanText(raw.regionId, 64)
  if (!regionId || !isFiniteNumber(raw.x) || !isFiniteNumber(raw.y) || !Number.isInteger(raw.sliceIndex) || Number(raw.sliceIndex) < 0) {
    return null
  }
  const contour = Array.isArray(raw.contour)
    ? raw.contour.filter(isVec2).map(([x, y]): [number, number] => [x, y])
    : undefined
  return {
    regionId,
    ...(cleanText(raw.code, 16) ? { code: cleanText(raw.code, 16) } : {}),
    ...(cleanText(raw.label, 120) ? { label: cleanText(raw.label, 120) } : {}),
    ...(HEX_COLOR_PATTERN.test(cleanText(raw.color, 16)) ? { color: cleanText(raw.color, 16) } : {}),
    x: raw.x,
    y: raw.y,
    sliceIndex: Number(raw.sliceIndex),
    ...(contour && contour.length >= 2 ? { contour } : {}),
  }
}

export function validateSliceSeriesData(id: string, raw: unknown): Mri3dSliceSeriesData {
  if (!isRecord(raw)) throw new Mri3dProtocolError('invalid_schema', `切片序列 ${id} 格式无效`)
  const width = Number(raw.width)
  const height = Number(raw.height)
  if (!Number.isInteger(width) || width <= 0 || !Number.isInteger(height) || height <= 0) {
    throw new Mri3dProtocolError('invalid_schema', `切片序列 ${id} 尺寸无效`)
  }
  if (!isVec2(raw.spacing) || raw.spacing[0] <= 0 || raw.spacing[1] <= 0) {
    throw new Mri3dProtocolError('invalid_schema', `切片序列 ${id} 像素间距无效`)
  }
  if (!isVec3(raw.origin) || !isVec3(raw.u) || !isVec3(raw.v) || !isVec3(raw.dz)) {
    throw new Mri3dProtocolError('invalid_schema', `切片序列 ${id} 空间坐标参数无效`)
  }
  if (!Array.isArray(raw.frames) || raw.frames.length === 0) {
    throw new Mri3dProtocolError('invalid_schema', `切片序列 ${id} 缺少图像帧`)
  }
  const frames = raw.frames.map((frame) => normalizeSliceFrameSrc(String(frame)))
  const pairedHeadFrames = Array.isArray(raw.pairedHeadFrames) && raw.pairedHeadFrames.length === frames.length
    ? raw.pairedHeadFrames.map((frame) => normalizeSliceFrameSrc(String(frame)))
    : undefined
  const pairedSpineFrames = Array.isArray(raw.pairedSpineFrames) && raw.pairedSpineFrames.length === frames.length
    ? raw.pairedSpineFrames.map((frame) => normalizeSliceFrameSrc(String(frame)))
    : undefined
  const pairedLines = Array.isArray(raw.pairedLines)
    ? raw.pairedLines.filter((item): item is { x1: number; y1: number; x2: number; y2: number; label?: string; color?: string } => (
      isRecord(item)
      && isFiniteNumber(item.x1)
      && isFiniteNumber(item.y1)
      && isFiniteNumber(item.x2)
      && isFiniteNumber(item.y2)
    )).map((item) => ({
      x1: item.x1,
      y1: item.y1,
      x2: item.x2,
      y2: item.y2,
      ...(cleanText(item.label, 64) ? { label: cleanText(item.label, 64) } : {}),
      ...(HEX_COLOR_PATTERN.test(cleanText(item.color, 16)) ? { color: cleanText(item.color, 16) } : {}),
    }))
    : undefined
  const projections = Array.isArray(raw.projections)
    ? raw.projections.map(validateSliceProjection).filter((item): item is Mri3dSliceProjection => item !== null)
    : undefined
  const region = raw.region === 'head' || raw.region === 'spine' ? raw.region : 'combined'
  const plane = raw.plane === 'axial' || raw.plane === 'sagittal' || raw.plane === 'coronal' || raw.plane === 'paired'
    ? raw.plane
    : undefined

  return {
    id: cleanText(raw.id, 64) || id,
    name: cleanText(raw.name, 120) || id,
    region,
    ...(plane ? { plane } : {}),
    width,
    height,
    spacing: [raw.spacing[0], raw.spacing[1]],
    origin: [raw.origin[0], raw.origin[1], raw.origin[2]],
    u: [raw.u[0], raw.u[1], raw.u[2]],
    v: [raw.v[0], raw.v[1], raw.v[2]],
    dz: [raw.dz[0], raw.dz[1], raw.dz[2]],
    frames,
    ...(pairedHeadFrames ? { pairedHeadFrames } : {}),
    ...(pairedSpineFrames ? { pairedSpineFrames } : {}),
    ...(pairedLines && pairedLines.length > 0 ? { pairedLines } : {}),
    ...(projections && projections.length > 0 ? { projections } : {}),
  }
}

export function validateSceneBundle(raw: unknown): Mri3dSceneBundle {
  if (!isRecord(raw)) throw new Mri3dProtocolError('invalid_schema', '3D 场景文件格式无效')
  if (raw.format !== MRI3D_SCENE_FORMAT) {
    throw new Mri3dProtocolError('invalid_schema', '3D 场景文件格式标识不匹配')
  }
  if (raw.schemaVersion !== MRI3D_SCHEMA_VERSION) {
    throw new Mri3dProtocolError('unsupported_version', `不支持的 3D 场景版本：${String(raw.schemaVersion ?? '未知')}`)
  }
  if (raw.coordinateSpace !== 'unified-mm') {
    throw new Mri3dProtocolError('invalid_schema', '3D 场景坐标系必须为 unified-mm')
  }
  if (!Array.isArray(raw.meshes) || raw.meshes.length === 0) {
    throw new Mri3dProtocolError('invalid_schema', '3D 场景未包含任何网格')
  }

  const meshes: Mri3dMeshData[] = raw.meshes.map((item, idx) => {
    if (!isRecord(item)) throw new Mri3dProtocolError('invalid_schema', `第 ${idx + 1} 个网格格式无效`)
    const id = cleanText(item.id, 64)
    const label = cleanText(item.label, 120) || id
    if (!id) throw new Mri3dProtocolError('invalid_schema', `第 ${idx + 1} 个网格缺少 ID`)
    const layer = item.layer === 1 ? 1 : 0
    const color = HEX_COLOR_PATTERN.test(cleanText(item.color, 16)) ? cleanText(item.color, 16) : '#cbd5e1'
    const opacity = isFiniteNumber(item.opacity) ? Math.min(1, Math.max(0, item.opacity)) : 1
    if (typeof item.posB64 !== 'string' || typeof item.idxB64 !== 'string') {
      throw new Mri3dProtocolError('invalid_schema', `网格 ${id} 缺少顶点或索引数据`)
    }
    return {
      id,
      label,
      layer,
      color,
      opacity,
      ...(typeof item.translucent === 'boolean' ? { translucent: item.translucent } : {}),
      ...(typeof item.defaultVisible === 'boolean' ? { defaultVisible: item.defaultVisible } : {}),
      ...(cleanText(item.regionId, 64) ? { regionId: cleanText(item.regionId, 64) } : {}),
      posB64: item.posB64,
      idxB64: item.idxB64,
      ...(typeof item.aoB64 === 'string' && item.aoB64 ? { aoB64: item.aoB64 } : {}),
    }
  })

  const traces: Mri3dTraceData[] = Array.isArray(raw.traces)
    ? raw.traces.filter(isRecord).map((item, idx): Mri3dTraceData | null => {
      const points = Array.isArray(item.points) ? item.points.filter(isVec3).map((p): [number, number, number] => [p[0], p[1], p[2]]) : []
      if (points.length < 2) return null
      return {
        id: cleanText(item.id, 64) || `trace-${idx}`,
        ...(cleanText(item.label, 120) ? { label: cleanText(item.label, 120) } : {}),
        ...(cleanText(item.regionId, 64) ? { regionId: cleanText(item.regionId, 64) } : {}),
        layer: item.layer === 1 ? 1 : 0,
        color: HEX_COLOR_PATTERN.test(cleanText(item.color, 16)) ? cleanText(item.color, 16) : '#94a3b8',
        ...(item.dashed ? { dashed: true } : {}),
        points,
      }
    }).filter((item): item is Mri3dTraceData => item !== null)
    : []

  const markers: Mri3dMarkerData[] = Array.isArray(raw.markers)
    ? raw.markers.filter(isRecord).map((item, idx): Mri3dMarkerData | null => {
      if (!isVec3(item.point)) return null
      const regionId = cleanText(item.regionId, 64)
      if (!regionId) return null
      return {
        id: cleanText(item.id, 64) || `marker-${idx}`,
        regionId,
        ...(cleanText(item.code, 16) ? { code: cleanText(item.code, 16) } : {}),
        label: cleanText(item.label, 120) || regionId,
        point: [item.point[0], item.point[1], item.point[2]],
        color: HEX_COLOR_PATTERN.test(cleanText(item.color, 16)) ? cleanText(item.color, 16) : '#ef4444',
      }
    }).filter((item): item is Mri3dMarkerData => item !== null)
    : []

  const series: Mri3dSeriesSummary[] = Array.isArray(raw.series)
    ? raw.series.filter(isRecord).map((item): Mri3dSeriesSummary | null => {
      const id = cleanText(item.id, 64)
      const count = Number(item.count)
      if (!id || !Number.isInteger(count) || count <= 0) return null
      const region = item.region === 'head' || item.region === 'spine' ? item.region : 'combined'
      const plane = item.plane === 'axial' || item.plane === 'sagittal' || item.plane === 'coronal' || item.plane === 'paired'
        ? item.plane
        : undefined
      return {
        id,
        name: cleanText(item.name, 120) || id,
        region,
        ...(plane ? { plane } : {}),
        count,
        ...(item.paired ? { paired: true } : {}),
        ...(Number.isInteger(item.defaultIndex) && Number(item.defaultIndex) >= 0 ? { defaultIndex: Number(item.defaultIndex) } : {}),
      }
    }).filter((item): item is Mri3dSeriesSummary => item !== null)
    : []

  const inlineSlices: Record<string, Mri3dSliceSeriesData> = {}
  if (isRecord(raw.inlineSlices)) {
    for (const [seriesId, value] of Object.entries(raw.inlineSlices)) {
      inlineSlices[seriesId] = validateSliceSeriesData(seriesId, value)
    }
  }

  const defaultViews = isRecord(raw.defaultViews)
    ? {
      ...(validateCameraPreset(raw.defaultViews.overview) ? { overview: validateCameraPreset(raw.defaultViews.overview) } : {}),
      ...(validateCameraPreset(raw.defaultViews.detail) ? { detail: validateCameraPreset(raw.defaultViews.detail) } : {}),
      ...(isRecord(raw.defaultViews.byRegion)
        ? {
          byRegion: Object.fromEntries(
            Object.entries(raw.defaultViews.byRegion)
              .map(([key, value]) => [key, validateCameraPreset(value)] as const)
              .filter((entry): entry is [string, Mri3dCameraPreset] => Boolean(entry[1])),
          ),
        }
        : {}),
    }
    : undefined

  const bounds = isRecord(raw.bounds) && isVec3(raw.bounds.min) && isVec3(raw.bounds.max)
    ? {
      min: [raw.bounds.min[0], raw.bounds.min[1], raw.bounds.min[2]] as [number, number, number],
      max: [raw.bounds.max[0], raw.bounds.max[1], raw.bounds.max[2]] as [number, number, number],
    }
    : undefined

  return {
    format: MRI3D_SCENE_FORMAT,
    schemaVersion: MRI3D_SCHEMA_VERSION,
    coordinateSpace: 'unified-mm',
    ...(bounds ? { bounds } : {}),
    ...(defaultViews ? { defaultViews } : {}),
    meshes,
    ...(traces.length > 0 ? { traces } : {}),
    ...(markers.length > 0 ? { markers } : {}),
    series,
    ...(Object.keys(inlineSlices).length > 0 ? { inlineSlices } : {}),
  }
}

export function validateSlicePack(raw: unknown): Mri3dSlicePack {
  if (!isRecord(raw)) throw new Mri3dProtocolError('invalid_schema', '切片包格式无效')
  if (raw.format !== MRI3D_SLICE_PACK_FORMAT) {
    throw new Mri3dProtocolError('invalid_schema', '切片包格式标识不匹配')
  }
  if (raw.schemaVersion !== MRI3D_SCHEMA_VERSION) {
    throw new Mri3dProtocolError('unsupported_version', `不支持的切片包版本：${String(raw.schemaVersion ?? '未知')}`)
  }
  if (raw.coordinateSpace !== 'unified-mm') {
    throw new Mri3dProtocolError('invalid_schema', '切片包坐标系必须为 unified-mm')
  }
  if (!isRecord(raw.series)) {
    throw new Mri3dProtocolError('invalid_schema', '切片包缺少序列数据')
  }
  const series: Record<string, Mri3dSliceSeriesData> = {}
  for (const [seriesId, value] of Object.entries(raw.series)) {
    series[seriesId] = validateSliceSeriesData(seriesId, value)
  }
  if (Object.keys(series).length === 0) {
    throw new Mri3dProtocolError('invalid_schema', '切片包未包含任何序列')
  }
  return {
    format: MRI3D_SLICE_PACK_FORMAT,
    schemaVersion: MRI3D_SCHEMA_VERSION,
    coordinateSpace: 'unified-mm',
    series,
  }
}

export function decodeSceneMeshes(bundle: Mri3dSceneBundle): DecodedMri3dMesh[] {
  return bundle.meshes.map((mesh) => {
    const positions = decodeFloat32B64(mesh.posB64, `${mesh.id}.pos`)
    const vertexCount = positions.length / 3
    const indices = decodeUint32B64(mesh.idxB64, vertexCount, `${mesh.id}.idx`)
    const ao = mesh.aoB64 ? decodeUint8B64(mesh.aoB64, vertexCount, `${mesh.id}.ao`) : undefined
    return {
      id: mesh.id,
      label: mesh.label,
      layer: mesh.layer,
      color: hexToRgbNormalized(mesh.color),
      colorHex: mesh.color,
      opacity: mesh.opacity,
      translucent: mesh.translucent ?? mesh.opacity < 0.99,
      defaultVisible: mesh.defaultVisible ?? true,
      ...(mesh.regionId ? { regionId: mesh.regionId } : {}),
      positions,
      indices,
      ...(ao ? { ao } : {}),
    }
  })
}

export function computeSceneBounds(meshes: DecodedMri3dMesh[]): SceneBounds {
  let minX = Infinity
  let minY = Infinity
  let minZ = Infinity
  let maxX = -Infinity
  let maxY = -Infinity
  let maxZ = -Infinity

  for (const mesh of meshes) {
    const pos = mesh.positions
    for (let i = 0; i < pos.length; i += 3) {
      const x = pos[i]
      const y = pos[i + 1]
      const z = pos[i + 2]
      if (x < minX) minX = x
      if (y < minY) minY = y
      if (z < minZ) minZ = z
      if (x > maxX) maxX = x
      if (y > maxY) maxY = y
      if (z > maxZ) maxZ = z
    }
  }

  if (!Number.isFinite(minX)) {
    return { min: [-50, -50, -50], max: [50, 50, 50], center: [0, 0, 0], radius: 86 }
  }

  const cx = (minX + maxX) / 2
  const cy = (minY + maxY) / 2
  const cz = (minZ + maxZ) / 2
  const dx = maxX - minX
  const dy = maxY - minY
  const dz = maxZ - minZ
  const radius = Math.max(10, Math.hypot(dx, dy, dz) / 2)

  return {
    min: [minX, minY, minZ],
    max: [maxX, maxY, maxZ],
    center: [cx, cy, cz],
    radius,
  }
}

/**
 * Applies a 4x4 row-major rigid transform matrix H to a 3D point: R * p + t.
 * Used ONCE during registration packaging; never double-apply to already-unified coordinates.
 */
export function applyRigidTransform4x4Point(
  matrix: number[][],
  point: [number, number, number],
): [number, number, number] {
  const [x, y, z] = point
  return [
    matrix[0][0] * x + matrix[0][1] * y + matrix[0][2] * z + matrix[0][3],
    matrix[1][0] * x + matrix[1][1] * y + matrix[1][2] * z + matrix[1][3],
    matrix[2][0] * x + matrix[2][1] * y + matrix[2][2] * z + matrix[2][3],
  ]
}

/**
 * Applies the 3x3 rotation part of a 4x4 row-major transform matrix H to a direction vector: R * v.
 */
export function applyRigidTransform4x4Vector(
  matrix: number[][],
  vector: [number, number, number],
): [number, number, number] {
  const [x, y, z] = vector
  return [
    matrix[0][0] * x + matrix[0][1] * y + matrix[0][2] * z,
    matrix[1][0] * x + matrix[1][1] * y + matrix[1][2] * z,
    matrix[2][0] * x + matrix[2][1] * y + matrix[2][2] * z,
  ]
}

export function sliceQuadCorners(
  series: Pick<Mri3dSliceSeriesData, 'width' | 'height' | 'spacing' | 'origin' | 'u' | 'v' | 'dz'>,
  sliceIndex: number,
): [[number, number, number], [number, number, number], [number, number, number], [number, number, number]] {
  const wMm = series.width * series.spacing[0]
  const hMm = series.height * series.spacing[1]
  const ox = series.origin[0] + series.dz[0] * sliceIndex
  const oy = series.origin[1] + series.dz[1] * sliceIndex
  const oz = series.origin[2] + series.dz[2] * sliceIndex
  const ux = series.u[0] * wMm
  const uy = series.u[1] * wMm
  const uz = series.u[2] * wMm
  const vx = series.v[0] * hMm
  const vy = series.v[1] * hMm
  const vz = series.v[2] * hMm

  const topLeft: [number, number, number] = [ox, oy, oz]
  const topRight: [number, number, number] = [ox + ux, oy + uy, oz + uz]
  const bottomRight: [number, number, number] = [ox + ux + vx, oy + uy + vy, oz + uz + vz]
  const bottomLeft: [number, number, number] = [ox + vx, oy + vy, oz + vz]
  return [topLeft, topRight, bottomRight, bottomLeft]
}

export function projectWorldPointToSlice(
  series: Pick<Mri3dSliceSeriesData, 'width' | 'height' | 'spacing' | 'origin' | 'u' | 'v' | 'dz'>,
  point: [number, number, number],
  sliceIndex: number,
): { x: number; y: number; planeDistanceMm: number } {
  const ox = series.origin[0] + series.dz[0] * sliceIndex
  const oy = series.origin[1] + series.dz[1] * sliceIndex
  const oz = series.origin[2] + series.dz[2] * sliceIndex
  const dx = point[0] - ox
  const dy = point[1] - oy
  const dz = point[2] - oz

  const uDot = dx * series.u[0] + dy * series.u[1] + dz * series.u[2]
  const vDot = dx * series.v[0] + dy * series.v[1] + dz * series.v[2]
  const nx = series.u[1] * series.v[2] - series.u[2] * series.v[1]
  const ny = series.u[2] * series.v[0] - series.u[0] * series.v[2]
  const nz = series.u[0] * series.v[1] - series.u[1] * series.v[0]
  const nLen = Math.hypot(nx, ny, nz) || 1
  const planeDistanceMm = Math.abs((dx * nx + dy * ny + dz * nz) / nLen)

  // Origin corresponds to corner (-0.5, -0.5)
  const x = uDot / series.spacing[0] - 0.5
  const y = vDot / series.spacing[1] - 0.5
  return { x, y, planeDistanceMm: planeDistanceMm }
}

export function slicePlaneNormal(
  series: Pick<Mri3dSliceSeriesData, 'u' | 'v'>,
): [number, number, number] {
  const nx = series.u[1] * series.v[2] - series.u[2] * series.v[1]
  const ny = series.u[2] * series.v[0] - series.u[0] * series.v[2]
  const nz = series.u[0] * series.v[1] - series.u[1] * series.v[0]
  const len = Math.hypot(nx, ny, nz) || 1
  return [nx / len, ny / len, nz / len]
}

/**
 * Inverse of projectWorldPointToSlice: converts a 2D pixel coordinate (px, py) on sliceIndex
 * back to canonical unified-mm 3D world coordinates.
 */
export function unprojectSlicePixelToWorld(
  series: Pick<Mri3dSliceSeriesData, 'spacing' | 'origin' | 'u' | 'v' | 'dz'>,
  px: number,
  py: number,
  sliceIndex: number,
): [number, number, number] {
  const su = (px + 0.5) * series.spacing[0]
  const sv = (py + 0.5) * series.spacing[1]
  return [
    series.origin[0] + series.dz[0] * sliceIndex + series.u[0] * su + series.v[0] * sv,
    series.origin[1] + series.dz[1] * sliceIndex + series.u[1] * su + series.v[1] * sv,
    series.origin[2] + series.dz[2] * sliceIndex + series.u[2] * su + series.v[2] * sv,
  ]
}

/**
 * Solves [u*sx, v*sy, dz] * [x+0.5, y+0.5, t]^T = point - origin to find the nearest
 * slice index and in-plane pixel coordinates for an arbitrary 3D world point.
 */
export function findNearestSliceForWorldPoint(
  series: Pick<Mri3dSliceSeriesData, 'width' | 'height' | 'spacing' | 'origin' | 'u' | 'v' | 'dz' | 'frames'>,
  point: [number, number, number],
): { sliceIndex: number; rawSliceIndex: number; x: number; y: number; planeDistanceMm: number; withinStack: boolean } {
  const frameCount = Math.max(1, series.frames.length)
  const dx = point[0] - series.origin[0]
  const dy = point[1] - series.origin[1]
  const dz = point[2] - series.origin[2]

  const ux = series.u[0] * series.spacing[0]
  const uy = series.u[1] * series.spacing[0]
  const uz = series.u[2] * series.spacing[0]
  const vx = series.v[0] * series.spacing[1]
  const vy = series.v[1] * series.spacing[1]
  const vz = series.v[2] * series.spacing[1]
  const wx = series.dz[0]
  const wy = series.dz[1]
  const wz = series.dz[2]

  // 3x3 determinant via Cramer's rule
  const det = ux * (vy * wz - vz * wy) - vx * (uy * wz - uz * wy) + wx * (uy * vz - uz * vy)
  let rawT: number
  if (Math.abs(det) > 1e-7) {
    const detT = ux * (vy * dz - vz * dy) - vx * (uy * dz - uz * dy) + dx * (uy * vz - uz * vy)
    rawT = detT / det
  } else {
    const dzLenSq = wx * wx + wy * wy + wz * wz
    rawT = dzLenSq > 1e-7 ? (dx * wx + dy * wy + dz * wz) / dzLenSq : 0
  }

  const clampedIndex = Math.max(0, Math.min(frameCount - 1, Math.round(rawT)))
  const proj = projectWorldPointToSlice(series, point, clampedIndex)
  const withinStack = rawT >= -1.5
    && rawT <= frameCount + 0.5
    && proj.x >= -series.width * 0.15
    && proj.x <= series.width * 1.15
    && proj.y >= -series.height * 0.15
    && proj.y <= series.height * 1.15

  return {
    sliceIndex: clampedIndex,
    rawSliceIndex: rawT,
    x: proj.x,
    y: proj.y,
    planeDistanceMm: proj.planeDistanceMm,
    withinStack,
  }
}

/**
 * Selects up to 3 complementary orthogonal angles (axial, sagittal, coronal) matching
 * the active anatomical region so clicking/rotating in 3D updates all viewing planes together.
 */
export function selectMultiAngleSeries(
  seriesList: Mri3dSeriesSummary[],
  activeSeriesId: string | null,
): Mri3dSeriesSummary[] {
  if (seriesList.length <= 1) return seriesList
  const active = seriesList.find((item) => item.id === activeSeriesId) ?? seriesList[0]
  const sameRegion = seriesList.filter((item) => item.region === active.region && item.plane !== 'paired')
  const pool = sameRegion.length >= 2 ? sameRegion : seriesList.filter((item) => item.plane !== 'paired')

  const chosen: Mri3dSeriesSummary[] = []
  const seenPlanes = new Set<string>()
  const pushIfNew = (item: Mri3dSeriesSummary | undefined) => {
    if (!item) return
    const key = item.plane ?? item.id
    if (seenPlanes.has(key)) return
    seenPlanes.add(key)
    chosen.push(item)
  }

  pushIfNew(active.plane === 'paired' ? undefined : active)
  for (const plane of ['axial', 'sagittal', 'coronal'] as const) {
    pushIfNew(pool.find((item) => item.plane === plane))
  }
  for (const item of pool) {
    if (chosen.length >= 3) break
    if (!chosen.some((existing) => existing.id === item.id)) chosen.push(item)
  }
  return chosen.length > 0 ? chosen.slice(0, 3) : [active]
}

/**
 * Chooses the slice series whose plane normal aligns most closely with the 3D camera
 * viewing direction so rotating the 3D model automatically switches/highlights the matching angle.
 */
export function pickBestSeriesForViewDirection(
  candidates: Mri3dSliceSeriesData[],
  viewDirection: [number, number, number],
): { seriesId: string; alignment: number } | null {
  if (candidates.length === 0) return null
  const vLen = Math.hypot(viewDirection[0], viewDirection[1], viewDirection[2]) || 1
  const vx = viewDirection[0] / vLen
  const vy = viewDirection[1] / vLen
  const vz = viewDirection[2] / vLen

  let best: { seriesId: string; alignment: number } | null = null
  for (const series of candidates) {
    if (series.plane === 'paired') continue
    const [nx, ny, nz] = slicePlaneNormal(series)
    const alignment = Math.abs(nx * vx + ny * vy + nz * vz)
    if (!best || alignment > best.alignment) {
      best = { seriesId: series.id, alignment }
    }
  }
  return best
}

export function isGzipBytes(bytes: Uint8Array): boolean {
  return bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b
}

export async function decodeBytesToJson(bytes: Uint8Array): Promise<unknown> {
  let plainBytes = bytes
  if (isGzipBytes(bytes)) {
    if (typeof DecompressionStream === 'undefined') {
      throw new Mri3dProtocolError('corrupt_binary', '当前浏览器环境不支持 gzip 压缩的 3D 模型解压')
    }
    try {
      const ds = new DecompressionStream('gzip')
      const writer = ds.writable.getWriter()
      const writePromise = writer.write(new Uint8Array(bytes)).then(() => writer.close())
      const reader = ds.readable.getReader()
      const chunks: Uint8Array[] = []
      let totalLength = 0
      while (true) {
        const { value, done } = await reader.read()
        if (done) break
        if (value) {
          chunks.push(value)
          totalLength += value.byteLength
        }
      }
      await writePromise
      const merged = new Uint8Array(totalLength)
      let offset = 0
      for (const chunk of chunks) {
        merged.set(chunk, offset)
        offset += chunk.byteLength
      }
      plainBytes = merged
    } catch {
      throw new Mri3dProtocolError('corrupt_binary', '3D 模型压缩数据已损坏，无法解压')
    }
  }
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(plainBytes)
    return JSON.parse(text)
  } catch {
    throw new Mri3dProtocolError('corrupt_binary', '3D 模型 JSON 数据已损坏或编码无效')
  }
}

export function findMriModelsForRecord(models: Mri3dModel[], recordId: string): Mri3dModel[] {
  if (!recordId || !models.length) return []
  return models
    .filter((model) => model.linkedRecordIds.includes(recordId))
    .sort((left, right) => (right.studyDate || right.updatedAt).localeCompare(left.studyDate || left.updatedAt))
}

export function collectModelAssetRefs(model: Mri3dModel): Mri3dAssetRef[] {
  const refs: Mri3dAssetRef[] = []
  if (model.assets.scene) refs.push(model.assets.scene)
  if (model.assets.slicePacks) refs.push(...model.assets.slicePacks)
  if (model.assets.glb) refs.push(model.assets.glb)
  return refs
}

export function collectReferencedModelAssetIds(models: Mri3dModel[]): Set<string> {
  const ids = new Set<string>()
  for (const model of models) {
    for (const ref of collectModelAssetRefs(model)) {
      ids.add(ref.assetId)
    }
  }
  return ids
}

export function scopeDisplayLabel(scope: Mri3dScope, linkedCount = 1): string {
  if (scope === 'combined') return linkedCount > 1 ? '头颅+脊柱共享' : '头颅+脊柱联合'
  if (scope === 'head') return '头颅 3D'
  if (scope === 'spine') return '脊柱 3D'
  return '3D 模型'
}
