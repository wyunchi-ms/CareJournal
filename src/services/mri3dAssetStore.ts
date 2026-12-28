import JSZip from 'jszip'
import { newId, type Mri3dAssetRef, type Mri3dModel, type Mri3dRegionSummary, type Mri3dSceneBundle, type Mri3dScope, type Mri3dSlicePack } from '../types'
import { CloudBlobAuthError, downloadCloudBinaryAsset, isCloudSyncConfigured } from './cloudSync'
import { parseGlbMeshes } from './glbParser'
import { hasLocalModelBlob, readLocalModelBlob, sha256BytesHex, writeLocalModelBlob } from './mri3dLocalBlob'
import {
  collectModelAssetRefs,
  decodeBytesToJson,
  decodeSceneMeshes,
  DEFAULT_MRI3D_DISCLAIMER,
  MRI3D_BUNDLE_MANIFEST_FORMAT,
  MRI3D_SCHEMA_VERSION,
  Mri3dProtocolError,
  validateMri3dModel,
  validateSceneBundle,
  validateSlicePack,
  type DecodedMri3dMesh,
} from './mri3dProtocol'

export type Mri3dLoadErrorCode = 'auth' | 'offline' | 'missing_local' | 'network' | 'corrupt' | 'unsupported'

export class Mri3dLoadError extends Error {
  readonly code: Mri3dLoadErrorCode

  constructor(code: Mri3dLoadErrorCode, message: string) {
    super(message)
    this.name = 'Mri3dLoadError'
    this.code = code
  }
}

export interface LoadedMri3dScene {
  mode: 'scene' | 'glb'
  bundle?: Mri3dSceneBundle
  meshes: DecodedMri3dMesh[]
  fromCache: boolean
}

export async function loadModelBlob(
  ref: Mri3dAssetRef,
  options: { signal?: AbortSignal } = {},
): Promise<{ bytes: Uint8Array; fromCache: boolean }> {
  const cached = await readLocalModelBlob(ref.assetId)
  if (cached) {
    const digest = await sha256BytesHex(cached.bytes)
    if (digest === ref.sha256) {
      return { bytes: cached.bytes, fromCache: true }
    }
  }

  if (options.signal?.aborted) throw new DOMException('已取消加载', 'AbortError')
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    throw new Mri3dLoadError('offline', '当前处于离线状态且尚未缓存该 3D 模型，联网查看一次后即可离线使用')
  }

  const configured = await isCloudSyncConfigured()
  if (!configured) {
    throw new Mri3dLoadError('missing_local', '该 3D 模型资源尚未缓存到本机，请导入模型包或连接云同步后查看')
  }

  let bytes: Uint8Array
  try {
    bytes = await downloadCloudBinaryAsset(ref.assetId, options.signal)
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') throw error
    if (error instanceof CloudBlobAuthError) {
      throw new Mri3dLoadError('auth', error.message || '云端登录已失效，请重新登录后查看 3D 模型')
    }
    throw new Mri3dLoadError(
      'network',
      error instanceof Error ? error.message : '下载云端 3D 模型失败，请检查网络后重试',
    )
  }

  const actualSha256 = await sha256BytesHex(bytes)
  if (actualSha256 !== ref.sha256) {
    throw new Mri3dLoadError('corrupt', '3D 模型文件完整性校验失败（SHA-256 不匹配），已阻止加载')
  }

  await writeLocalModelBlob(ref.assetId, bytes, ref.mimeType).catch(() => undefined)
  return { bytes, fromCache: false }
}

export async function loadModelSceneData(
  model: Mri3dModel,
  options: { signal?: AbortSignal } = {},
): Promise<LoadedMri3dScene> {
  if (model.schemaVersion !== MRI3D_SCHEMA_VERSION) {
    throw new Mri3dLoadError('unsupported', `不支持的 3D 模型版本：${String(model.schemaVersion)}`)
  }
  if (model.assets.scene) {
    const { bytes, fromCache } = await loadModelBlob(model.assets.scene, options)
    try {
      const parsed = await decodeBytesToJson(bytes)
      const bundle = validateSceneBundle(parsed)
      const meshes = decodeSceneMeshes(bundle)
      return { mode: 'scene', bundle, meshes, fromCache }
    } catch (error) {
      if (error instanceof Mri3dProtocolError) {
        throw new Mri3dLoadError(error.code === 'unsupported_version' ? 'unsupported' : 'corrupt', error.message)
      }
      throw new Mri3dLoadError('corrupt', error instanceof Error ? error.message : '3D 场景数据解析失败')
    }
  }
  if (model.assets.glb) {
    const { bytes, fromCache } = await loadModelBlob(model.assets.glb, options)
    try {
      const meshes = parseGlbMeshes(bytes)
      return { mode: 'glb', meshes, fromCache }
    } catch (error) {
      throw new Mri3dLoadError('corrupt', error instanceof Error ? error.message : 'GLB 模型数据解析失败')
    }
  }
  throw new Mri3dLoadError('corrupt', '该 3D 模型缺少可加载的场景或 GLB 数据')
}

export async function loadModelSlicePackForSeries(
  model: Mri3dModel,
  seriesId: string,
  options: { signal?: AbortSignal } = {},
): Promise<{ pack: Mri3dSlicePack; fromCache: boolean } | null> {
  const packs = model.assets.slicePacks ?? []
  if (packs.length === 0) return null
  const matched = packs.find((pack) => pack.seriesIds?.includes(seriesId)) ?? (packs.length === 1 ? packs[0] : undefined)
  if (!matched) return null
  const { bytes, fromCache } = await loadModelBlob(matched, options)
  try {
    const parsed = await decodeBytesToJson(bytes)
    const pack = validateSlicePack(parsed)
    return { pack, fromCache }
  } catch (error) {
    if (error instanceof Mri3dProtocolError) {
      throw new Mri3dLoadError(error.code === 'unsupported_version' ? 'unsupported' : 'corrupt', error.message)
    }
    throw new Mri3dLoadError('corrupt', error instanceof Error ? error.message : '原片切片包解析失败')
  }
}

export async function getModelCacheStatus(model: Mri3dModel): Promise<{ cachedCount: number; totalCount: number; sceneCached: boolean }> {
  const refs = collectModelAssetRefs(model)
  const flags = await Promise.all(refs.map((ref) => hasLocalModelBlob(ref.assetId)))
  const cachedCount = flags.filter(Boolean).length
  const primaryRef = model.assets.scene ?? model.assets.glb
  const sceneCached = primaryRef ? await hasLocalModelBlob(primaryRef.assetId) : false
  return { cachedCount, totalCount: refs.length, sceneCached }
}

const MAX_IMPORT_BUNDLE_BYTES = 180 * 1024 * 1024

interface BundleManifest {
  format: typeof MRI3D_BUNDLE_MANIFEST_FORMAT
  schemaVersion: 1
  model: Omit<Mri3dModel, 'id' | 'linkedRecordIds' | 'createdAt' | 'updatedAt'> & {
    id?: string
    linkedRecordIds?: string[]
    createdAt?: string
    updatedAt?: string
  }
  files: Record<string, string> // assetId -> relative path inside zip, e.g. "assets/<sha256>.json.gz"
}

function isSafeZipPath(path: string): boolean {
  return Boolean(path) && !path.startsWith('/') && !path.startsWith('.') && !path.includes('..') && !path.includes('\\')
}

export async function importMri3dBundleFile(
  file: File,
  options: {
    linkedRecordIds: string[]
    titleOverride?: string
    scopeOverride?: Mri3dScope
    studyDateOverride?: string
    replaceModelId?: string
  },
): Promise<Mri3dModel> {
  if (file.size <= 0 || file.size > MAX_IMPORT_BUNDLE_BYTES) {
    throw new Error('3D 模型文件为空或超过 180 MB 导入上限')
  }

  const now = new Date().toISOString()
  const lowerName = file.name.toLowerCase()
  const buffer = await file.arrayBuffer()
  const rawBytes = new Uint8Array(buffer)

  // 1. Packaged CareJournal .cj3d.zip / .zip bundle
  if (lowerName.endsWith('.zip') || (rawBytes.length >= 4 && rawBytes[0] === 0x50 && rawBytes[1] === 0x4b && rawBytes[2] === 0x03 && rawBytes[3] === 0x04)) {
    const zip = await JSZip.loadAsync(rawBytes)
    const manifestEntry = zip.file('manifest.json')
    if (!manifestEntry) throw new Error('模型压缩包缺少 manifest.json')
    const manifestRaw = JSON.parse(await manifestEntry.async('text')) as Partial<BundleManifest>
    if (manifestRaw.format !== MRI3D_BUNDLE_MANIFEST_FORMAT || manifestRaw.schemaVersion !== MRI3D_SCHEMA_VERSION || !manifestRaw.model) {
      throw new Error('不是有效的 CareJournal 3D 模型包（格式或版本不匹配）')
    }
    const candidateModel = validateMri3dModel({
      ...manifestRaw.model,
      id: options.replaceModelId || manifestRaw.model.id || newId(),
      title: options.titleOverride?.trim() || manifestRaw.model.title,
      scope: options.scopeOverride || manifestRaw.model.scope,
      studyDate: options.studyDateOverride || manifestRaw.model.studyDate,
      linkedRecordIds: [...new Set(options.linkedRecordIds)],
      disclaimer: manifestRaw.model.disclaimer || DEFAULT_MRI3D_DISCLAIMER,
      createdAt: manifestRaw.model.createdAt || now,
      updatedAt: now,
    })

    const filesMap = manifestRaw.files && typeof manifestRaw.files === 'object' ? manifestRaw.files : {}
    const refs = collectModelAssetRefs(candidateModel)
    const verifiedBlobs: Array<{ ref: Mri3dAssetRef; bytes: Uint8Array }> = []

    for (const ref of refs) {
      const zipPath = filesMap[ref.assetId] ?? `assets/${ref.name}`
      if (!isSafeZipPath(zipPath)) throw new Error(`模型包内资源路径不安全：${zipPath}`)
      const entry = zip.file(zipPath)
      if (!entry) throw new Error(`模型包缺少资源文件：${ref.name}`)
      const bytes = await entry.async('uint8array')
      const actualSha = await sha256BytesHex(bytes)
      if (actualSha !== ref.sha256) throw new Error(`模型资源 ${ref.name} SHA-256 校验不匹配`)
      // Deep-validate pure-data structure before persisting
      if (ref.role === 'scene') {
        const scene = validateSceneBundle(await decodeBytesToJson(bytes))
        decodeSceneMeshes(scene)
      } else if (ref.role === 'slices') {
        validateSlicePack(await decodeBytesToJson(bytes))
      } else if (ref.role === 'glb') {
        parseGlbMeshes(bytes)
      }
      verifiedBlobs.push({ ref, bytes })
    }

    for (const { ref, bytes } of verifiedBlobs) {
      await writeLocalModelBlob(ref.assetId, bytes, ref.mimeType)
    }
    return candidateModel
  }

  // 2. Standalone .glb binary file
  if (lowerName.endsWith('.glb')) {
    const meshes = parseGlbMeshes(rawBytes)
    const sha256 = await sha256BytesHex(rawBytes)
    const assetId = `sha256:${sha256}`
    const safeName = file.name.replace(/[/\\]+/g, '_').slice(0, 120) || 'model.glb'
    const regions: Mri3dRegionSummary[] = meshes
      .filter((mesh) => mesh.layer === 1)
      .map((mesh) => ({
        id: mesh.id,
        label: mesh.label,
        category: 'highlight',
        color: mesh.colorHex,
        opacity: mesh.opacity,
      }))
    const model = validateMri3dModel({
      id: options.replaceModelId || newId(),
      schemaVersion: MRI3D_SCHEMA_VERSION,
      title: options.titleOverride?.trim() || safeName.replace(/\.glb$/i, ''),
      studyDate: options.studyDateOverride,
      scope: options.scopeOverride || 'other',
      linkedRecordIds: [...new Set(options.linkedRecordIds)],
      disclaimer: DEFAULT_MRI3D_DISCLAIMER,
      regions,
      assets: {
        glb: {
          assetId,
          sha256,
          name: safeName,
          mimeType: 'model/gltf-binary',
          size: rawBytes.byteLength,
          role: 'glb',
        },
      },
      stats: {
        meshCount: meshes.length,
        seriesCount: 0,
        sliceCount: 0,
        totalBytes: rawBytes.byteLength,
      },
      version: 1,
      createdAt: now,
      updatedAt: now,
    })
    await writeLocalModelBlob(assetId, rawBytes, 'model/gltf-binary')
    return model
  }

  // 3. Single CareJournal scene JSON / gzipped JSON file
  const parsed = await decodeBytesToJson(rawBytes)
  const scene = validateSceneBundle(parsed)
  const meshes = decodeSceneMeshes(scene)
  const sha256 = await sha256BytesHex(rawBytes)
  const assetId = `sha256:${sha256}`
  const isGz = lowerName.endsWith('.gz') || (rawBytes.length >= 2 && rawBytes[0] === 0x1f && rawBytes[1] === 0x8b)
  const mimeType = isGz ? 'application/gzip' : 'application/json'
  const regions: Mri3dRegionSummary[] = meshes
    .filter((mesh) => mesh.layer === 1)
    .map((mesh) => ({
      id: mesh.regionId || mesh.id,
      label: mesh.label,
      category: 'highlight',
      color: mesh.colorHex,
      opacity: mesh.opacity,
    }))
  const model = validateMri3dModel({
    id: options.replaceModelId || newId(),
    schemaVersion: MRI3D_SCHEMA_VERSION,
    title: options.titleOverride?.trim() || file.name.replace(/\.(?:cj3d|json|gz)+$/gi, '') || '核磁 3D 模型',
    studyDate: options.studyDateOverride,
    scope: options.scopeOverride || 'other',
    linkedRecordIds: [...new Set(options.linkedRecordIds)],
    disclaimer: DEFAULT_MRI3D_DISCLAIMER,
    regions,
    assets: {
      scene: {
        assetId,
        sha256,
        name: file.name.replace(/[/\\]+/g, '_').slice(0, 120) || 'scene.json',
        mimeType,
        size: rawBytes.byteLength,
        role: 'scene',
        encoding: isGz ? 'gzip' : 'identity',
      },
    },
    stats: {
      meshCount: meshes.length,
      seriesCount: scene.series.length,
      sliceCount: scene.series.reduce((sum, item) => sum + item.count, 0),
      totalBytes: rawBytes.byteLength,
    },
    version: 1,
    createdAt: now,
    updatedAt: now,
  })
  await writeLocalModelBlob(assetId, rawBytes, mimeType)
  return model
}
