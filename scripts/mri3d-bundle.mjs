#!/usr/bin/env node
/**
 * CareJournal MRI 3D model packaging & cloud sync publishing CLI.
 *
 * Reusable for both:
 *  - Prototype combined-model work directories (fused.json, samples.json, registration.json,
 *    slices.json, back-windowed.json, paired.json, optional .glb)
 *  - Generic future reconstructions (scene.json / scene.json.gz + optional slice packs + optional .glb)
 *
 * IMPORTANT: Never commit patient data or generated .cj3d.zip files to the repository.
 *
 * Examples:
 *   node scripts/mri3d-bundle.mjs pack \
 *     --input "C:\path\to\work" \
 *     --output "C:\tmp\mri-model.cj3d.zip" \
 *     --title "头颅与脊柱 MRI 联合 3D 模型" \
 *     --study-date "2025-08-20" \
 *     --scope combined \
 *     --record-ids "rec-head,rec-spine" \
 *     --glb "C:\path\to\model.glb"
 *
 *   node scripts/mri3d-bundle.mjs list-records --sync-url "https://..." --username ... --password ...
 *
 *   node scripts/mri3d-bundle.mjs publish \
 *     --bundle "C:\tmp\mri-model.cj3d.zip" \
 *     --sync-url "https://..." \
 *     --token "$CAREJOURNAL_SYNC_TOKEN" \
 *     --record-ids "rec-head,rec-spine"
 */

import { createHash, randomUUID } from 'node:crypto'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { gunzipSync, gzipSync } from 'node:zlib'
import JSZip from 'jszip'

const DEFAULT_DISCLAIMER = '本 3D 重建模型仅用于帮助理解影像空间位置，不能替代原始影像、正式诊断报告或医生临床判断。'
const BUNDLE_MANIFEST_FORMAT = 'carejournal-mri3d-bundle-v1'
const SCENE_FORMAT = 'carejournal-mri3d-scene-v1'
const SLICE_PACK_FORMAT = 'carejournal-mri3d-slices-v1'
const RAW_BLOCK_SIZE = 6 * 1024 * 1024

function sha256Hex(bytes) {
  return createHash('sha256').update(bytes).digest('hex')
}

function makeAssetRef(bytes, mimeType, name, role, extras = {}) {
  const sha256 = sha256Hex(bytes)
  return {
    assetId: `sha256:${sha256}`,
    sha256,
    name,
    mimeType,
    size: bytes.byteLength,
    role,
    ...extras,
  }
}

function ensureDataUrl(frame) {
  if (typeof frame !== 'string') return ''
  if (frame.startsWith('data:image/')) return frame
  const mime = frame.startsWith('/9j/') ? 'image/jpeg' : 'image/png'
  return `data:${mime};base64,${frame}`
}

/**
 * Applies a 4×4 affine/rigid registration matrix H (row-major 4×4) to a slice series'
 * world geometry EXACTLY ONCE during packaging so runtime never double-transforms.
 */
export function applyRegistrationMatrixToSeries(series, H) {
  if (!Array.isArray(H) || H.length !== 4) {
    throw new Error('Invalid 4x4 registration matrix H')
  }
  const mulPoint = (p) => [
    H[0][0] * p[0] + H[0][1] * p[1] + H[0][2] * p[2] + H[0][3],
    H[1][0] * p[0] + H[1][1] * p[1] + H[1][2] * p[2] + H[1][3],
    H[2][0] * p[0] + H[2][1] * p[1] + H[2][2] * p[2] + H[2][3],
  ]
  const mulVec = (v) => [
    H[0][0] * v[0] + H[0][1] * v[1] + H[0][2] * v[2],
    H[1][0] * v[0] + H[1][1] * v[1] + H[1][2] * v[2],
    H[2][0] * v[0] + H[2][1] * v[1] + H[2][2] * v[2],
  ]
  return {
    ...series,
    origin: mulPoint(series.origin),
    u: mulVec(series.u),
    v: mulVec(series.v),
    dz: mulVec(series.dz),
  }
}

function inferPlaneFromDz(dz, seriesId) {
  if (seriesId === '900') return 'paired'
  const ax = Math.abs(dz[0] ?? 0)
  const ay = Math.abs(dz[1] ?? 0)
  const az = Math.abs(dz[2] ?? 0)
  if (ax >= ay && ax >= az) return 'sagittal'
  if (ay >= ax && ay >= az) return 'axial'
  return 'coronal'
}

const DEFAULT_SERIES_NAMES = {
  '1202': '头颅 · 增强冠状位',
  '1002': '头颅 · 增强横断位',
  '1102': '头颅 · 增强矢状位',
  '601': '全脊柱 · 增强矢状位',
  '202': '全脊柱 · STIR 矢状位',
  '501': '全脊柱 · 平扫矢状位',
  '702': '颈胸段 · 增强横断位',
  '302': '颈胸段 · T2 横断位',
  '802': '胸腰骶段 · 增强横断位',
  '402': '胸腰骶段 · T2 横断位',
  '900': '颅颈交界 · 配准对照',
}

function normalizeProjectionsFromTraces(rawTraces, color, regionId, code, label) {
  if (!rawTraces || typeof rawTraces !== 'object') return []
  const list = []
  for (const [key, value] of Object.entries(rawTraces)) {
    const sliceIndex = Number(key) - 1
    if (!Number.isInteger(sliceIndex) || sliceIndex < 0 || !Array.isArray(value) || value.length === 0) continue
    // Prototype traces can be either [[[x,y], ...]] or [[x,y], ...]
    const polys = Array.isArray(value[0]) && Array.isArray(value[0][0]) ? value : [value]
    for (const poly of polys) {
      if (!Array.isArray(poly) || poly.length < 3) continue
      const contour = poly.map((pt) => [Number(pt[0]), Number(pt[1])])
      const cx = contour.reduce((s, p) => s + p[0], 0) / contour.length
      const cy = contour.reduce((s, p) => s + p[1], 0) / contour.length
      list.push({
        regionId,
        ...(code ? { code } : {}),
        ...(label ? { label } : {}),
        color,
        x: cx,
        y: cy,
        sliceIndex,
        contour,
      })
    }
  }
  return list
}

function convertRawMesh(id, raw, opts) {
  if (!raw || typeof raw.pos !== 'string' || typeof raw.idx !== 'string') return null
  return {
    id,
    label: opts.label,
    layer: opts.layer,
    color: opts.color,
    opacity: opts.opacity,
    translucent: opts.translucent,
    defaultVisible: opts.defaultVisible ?? true,
    ...(opts.regionId ? { regionId: opts.regionId } : {}),
    posB64: raw.pos,
    idxB64: raw.idx,
    ...(typeof raw.ao === 'string' ? { aoB64: raw.ao } : {}),
  }
}

function unitVectorAndLength(vec) {
  const len = Math.hypot(vec[0], vec[1], vec[2])
  if (len <= 1e-8) return { unit: [1, 0, 0], len: 1 }
  return { unit: [vec[0] / len, vec[1] / len, vec[2] / len], len }
}

async function readJsonIfExists(filePath) {
  try {
    const text = await fs.readFile(filePath, 'utf8')
    return JSON.parse(text)
  } catch (error) {
    if (error && error.code === 'ENOENT') return null
    throw error
  }
}

/**
 * Packages a prototype combined-model work directory (fused.json + optional samples/registration/slices/back-windowed/paired)
 * into a CareJournal `.cj3d.zip` archive.
 */
export async function packPrototypeWorkDir(options) {
  const {
    inputDir,
    outputPath,
    modelId = `mri3d-${randomUUID()}`,
    title = '核磁 3D 模型',
    studyDate,
    scope = 'combined',
    linkedRecordIds = [],
    glbPath,
    disclaimer = DEFAULT_DISCLAIMER,
    regionsConfig,
    headSeriesIds = ['1202', '1102', '1002'],
  } = options

  const fused = await readJsonIfExists(path.join(inputDir, 'fused.json'))
  if (!fused) {
    throw new Error(`Missing fused.json in ${inputDir}`)
  }
  const samples = (await readJsonIfExists(path.join(inputDir, 'samples.json'))) ?? []
  const registration = await readJsonIfExists(path.join(inputDir, 'registration.json'))
  const headSlices = (await readJsonIfExists(path.join(inputDir, 'slices.json'))) ?? {}
  const spineSlices = (await readJsonIfExists(path.join(inputDir, 'back-windowed.json'))) ?? {}
  const pairedRaw = await readJsonIfExists(path.join(inputDir, 'paired.json'))

  const meshes = []
  const addMesh = (id, raw, opts) => {
    const converted = convertRawMesh(id, raw, opts)
    if (converted) meshes.push(converted)
  }

  // Layer 0: translucent anatomical context meshes
  addMesh('brain', fused.brain, {
    label: '脑实质轮廓',
    layer: 0,
    color: '#94c7e0',
    opacity: 0.52,
    translucent: true,
  })
  addMesh('vertebrae', fused.vertebrae, {
    label: '椎体参考',
    layer: 0,
    color: '#d9c4ad',
    opacity: 0.42,
    translucent: true,
  })
  addMesh('canal', fused.canal, {
    label: '椎管参考',
    layer: 0,
    color: '#75d1bd',
    opacity: 0.45,
    translucent: true,
  })

  // Layer 1: highlight meshes rendered cleanly after DEPTH_BUFFER_BIT clear (A/B depth occlusion)
  const regionConfigsById = new Map((regionsConfig ?? []).map((item) => [item.id, item]))
  const regions = []
  const markers = []

  const registerHighlight = (id, raw, fallback) => {
    if (!raw) return
    const cfg = regionConfigsById.get(id) ?? {}
    const colorHex = cfg.color ?? fallback.colorHex
    const label = cfg.label ?? fallback.label
    const code = cfg.code ?? fallback.code
    addMesh(`mesh-${id}`, raw, {
      label,
      layer: 1,
      regionId: id,
      color: colorHex,
      opacity: fallback.opacity ?? 0.92,
      translucent: fallback.translucent ?? false,
    })
    regions.push({
      id,
      code,
      label,
      category: fallback.category ?? 'highlight',
      anatomyRegion: cfg.anatomyRegion ?? fallback.anatomyRegion,
      ...(cfg.note ?? fallback.note ? { note: cfg.note ?? fallback.note } : {}),
      color: colorHex,
      opacity: fallback.opacity ?? 0.92,
      ...(cfg.defaultSeriesId ?? fallback.defaultSeriesId ? { defaultSeriesId: cfg.defaultSeriesId ?? fallback.defaultSeriesId } : {}),
      ...(typeof (cfg.defaultSliceIndex ?? fallback.defaultSliceIndex) === 'number'
        ? { defaultSliceIndex: cfg.defaultSliceIndex ?? fallback.defaultSliceIndex }
        : {}),
    })
    if (Array.isArray(fallback.point) && fallback.point.length === 3) {
      markers.push({
        id: `marker-${id}`,
        regionId: id,
        code,
        label,
        color: colorHex,
        point: fallback.point.map(Number),
      })
    }
  }

  const pts = Array.isArray(fused.points) ? fused.points : []
  const firstSliceIndex = (tracesObj, fallbackIndex) => {
    if (tracesObj && typeof tracesObj === 'object') {
      const keys = Object.keys(tracesObj).map(Number).filter((n) => Number.isInteger(n) && n >= 1).sort((a, b) => a - b)
      if (keys.length > 0) return keys[0] - 1
    }
    return fallbackIndex
  }
  registerHighlight('region-a', fused.focus, {
    code: 'A',
    label: '重点区域 A',
    category: 'highlight',
    anatomyRegion: 'head',
    colorHex: '#ff8275',
    opacity: 0.95,
    translucent: false,
    defaultSeriesId: headSlices['1202'] ? '1202' : undefined,
    defaultSliceIndex: firstSliceIndex(fused.traces, 13),
    point: pts[0],
  })
  registerHighlight('region-b', fused.surgery, {
    code: 'B',
    label: '参考区域 B',
    category: 'highlight',
    anatomyRegion: 'head',
    colorHex: '#ffd073',
    opacity: 0.72,
    translucent: true,
    defaultSeriesId: headSlices['1202'] ? '1202' : undefined,
    defaultSliceIndex: firstSliceIndex(fused.surgeryTraces, 15),
    point: pts[1],
  })
  registerHighlight('region-c', fused.l1, {
    code: 'C',
    label: '重点区域 C',
    category: 'highlight',
    anatomyRegion: 'spine',
    colorHex: '#ff6b4a',
    opacity: 0.92,
    translucent: false,
    defaultSeriesId: spineSlices['601'] ? '601' : undefined,
    defaultSliceIndex: firstSliceIndex(fused.l1Traces, 7),
    point: pts[2],
  })

  if (Array.isArray(samples)) {
    samples.forEach((sample, index) => {
      if (!sample || !sample.mesh) return
      const id = `sample-${index + 1}`
      registerHighlight(id, sample.mesh, {
        code: `D${index + 1}`,
        label: `待核对信号 D${index + 1}`,
        category: 'sample',
        anatomyRegion: 'spine',
        colorHex: '#ffad52',
        opacity: 0.88,
        translucent: false,
        defaultSeriesId: spineSlices['601'] ? '601' : undefined,
        defaultSliceIndex: firstSliceIndex(sample.traces, 7),
        point: sample.point,
      })
    })
  }

  // Optional 3D polyline traces (e.g. lumbar path)
  const traces = []
  if (Array.isArray(fused.lumbarPath) && fused.lumbarPath.length >= 2) {
    traces.push({
      id: 'lumbar-path',
      layer: 0,
      color: '#75d1bd',
      points: fused.lumbarPath.map((p) => [Number(p[0]), Number(p[1]), Number(p[2])]),
    })
  }

  // Convert slice series and apply registration.json H ONCE to head series
  const headH = registration?.H
  const headSet = new Set(headSeriesIds.map(String))
  const rawSeriesEntries = [
    ...Object.entries(headSlices).map(([id, data]) => ({ id, data, group: 'head', region: 'head' })),
    ...Object.entries(spineSlices).map(([id, data]) => ({ id, data, group: 'spine', region: 'spine' })),
  ]
  if (pairedRaw) {
    rawSeriesEntries.push({ id: '900', data: pairedRaw, group: 'paired', region: 'combined' })
  }

  const seriesSummaries = []
  const packGroups = { head: {}, spine: {}, paired: {} }

  for (const { id, data, group, region } of rawSeriesEntries) {
    const rawFrames = Array.isArray(data?.frames) && data.frames.length > 0
      ? data.frames
      : Array.isArray(data?.head) && data.head.length > 0
        ? data.head
        : []
    if (!data || rawFrames.length === 0) continue
    let geom = {
      origin: Array.isArray(data.origin) ? data.origin.map(Number) : [0, 0, 0],
      u: Array.isArray(data.u) ? data.u.map(Number) : [1, 0, 0],
      v: Array.isArray(data.v) ? data.v.map(Number) : [0, 1, 0],
      dz: Array.isArray(data.dz) ? data.dz.map(Number) : [0, 0, 1],
    }
    if (headSet.has(id) && headH) {
      geom = applyRegistrationMatrixToSeries(geom, headH)
    }
    const width = Number(data.size ?? data.width ?? 256)
    const height = Number(data.size ?? data.height ?? width)
    const uNorm = unitVectorAndLength(geom.u)
    const vNorm = unitVectorAndLength(geom.v)
    // Prototype u/v are full-image vectors (length = size * pixelSpacing); protocol expects unit u/v + [sx, sy]
    const sx = uNorm.len > 2 ? uNorm.len / width : (typeof data.spacing === 'number' ? data.spacing : 1)
    const sy = vNorm.len > 2 ? vNorm.len / height : sx
    const plane = inferPlaneFromDz(geom.dz, id)
    const name = DEFAULT_SERIES_NAMES[id] ?? `序列 ${id}`

    const projections = []
    if (id === '1202') {
      projections.push(...normalizeProjectionsFromTraces(fused.traces, '#ff8275', 'region-a', 'A', '重点区域 A'))
      projections.push(...normalizeProjectionsFromTraces(fused.surgeryTraces, '#ffd073', 'region-b', 'B', '参考区域 B'))
    }
    if (id === '601') {
      projections.push(...normalizeProjectionsFromTraces(fused.l1Traces, '#ff6b4a', 'region-c', 'C', '重点区域 C'))
      if (Array.isArray(samples)) {
        samples.forEach((sample, index) => {
          projections.push(
            ...normalizeProjectionsFromTraces(sample?.traces, '#ffad52', `sample-${index + 1}`, `D${index + 1}`, `待核对信号 D${index + 1}`),
          )
        })
      }
    }

    const sliceSeries = {
      id,
      name,
      region,
      plane,
      width,
      height,
      spacing: [sx, sy],
      origin: geom.origin,
      u: uNorm.unit,
      v: vNorm.unit,
      dz: geom.dz,
      frames: rawFrames.map(ensureDataUrl),
      ...(Array.isArray(data.head) ? { pairedHeadFrames: data.head.map(ensureDataUrl) } : {}),
      ...(Array.isArray(data.spine) ? { pairedSpineFrames: data.spine.map(ensureDataUrl) } : {}),
      ...(Array.isArray(data.lines)
        ? {
            pairedLines: data.lines
              .filter((ln) => Array.isArray(ln) && ln.length >= 4)
              .map((ln) => ({ x1: Number(ln[0]), y1: Number(ln[1]), x2: Number(ln[2]), y2: Number(ln[3]) })),
          }
        : {}),
      ...(projections.length > 0 ? { projections } : {}),
    }

    packGroups[group][id] = sliceSeries
    seriesSummaries.push({
      id,
      name,
      region,
      plane,
      count: sliceSeries.frames.length,
      ...(plane === 'paired' ? { paired: true } : {}),
      defaultIndex: Math.floor(sliceSeries.frames.length / 2),
    })
  }

  return writeBundleZip({
    outputPath,
    modelId,
    title,
    studyDate,
    scope,
    linkedRecordIds,
    disclaimer,
    regions,
    seriesSummaries,
    scene: {
      format: SCENE_FORMAT,
      schemaVersion: 1,
      coordinateSpace: 'unified-mm',
      meshes,
      ...(traces.length > 0 ? { traces } : {}),
      ...(markers.length > 0 ? { markers } : {}),
      series: seriesSummaries,
    },
    slicePacksByGroup: packGroups,
    glbPath,
  })
}

/**
 * Packages a generic future reconstruction directory containing `scene.json` (or `scene.json.gz`),
 * optional `slices-*.json(.gz)` files, and optional `.glb`.
 */
export async function packGenericSceneDir(options) {
  const {
    inputDir,
    outputPath,
    modelId = `mri3d-${randomUUID()}`,
    title = '核磁 3D 模型',
    studyDate,
    scope = 'other',
    linkedRecordIds = [],
    glbPath,
    disclaimer = DEFAULT_DISCLAIMER,
  } = options

  const sceneJsonPath = path.join(inputDir, 'scene.json')
  const sceneGzPath = path.join(inputDir, 'scene.json.gz')
  let scene
  try {
    scene = JSON.parse(await fs.readFile(sceneJsonPath, 'utf8'))
  } catch {
    const gz = await fs.readFile(sceneGzPath)
    scene = JSON.parse(gunzipSync(gz).toString('utf8'))
  }

  if (!scene || scene.format !== SCENE_FORMAT || scene.schemaVersion !== 1 || !Array.isArray(scene.meshes)) {
    throw new Error('Invalid CareJournal scene.json: expected format "carejournal-mri3d-scene-v1", schemaVersion === 1, and meshes[]')
  }

  const slicePacksByGroup = {}
  const entries = await fs.readdir(inputDir)
  for (const name of entries) {
    if (!/^slices-.*\.json(\.gz)?$/i.test(name)) continue
    const full = path.join(inputDir, name)
    const raw = name.endsWith('.gz') ? gunzipSync(await fs.readFile(full)).toString('utf8') : await fs.readFile(full, 'utf8')
    const pack = JSON.parse(raw)
    if (pack?.schemaVersion === 1 && pack.series && typeof pack.series === 'object') {
      const groupName = name.replace(/^slices-/i, '').replace(/\.json(\.gz)?$/i, '') || 'default'
      slicePacksByGroup[groupName] = pack.series
    }
  }

  const regions = (scene.markers ?? []).map((m) => ({
    id: m.regionId,
    code: m.code,
    label: m.label,
    category: 'highlight',
    color: m.color,
  }))

  return writeBundleZip({
    outputPath,
    modelId,
    title,
    studyDate,
    scope,
    linkedRecordIds,
    disclaimer,
    regions,
    seriesSummaries: scene.series ?? [],
    scene,
    slicePacksByGroup,
    glbPath,
  })
}

async function writeBundleZip({
  outputPath,
  modelId,
  title,
  studyDate,
  scope,
  linkedRecordIds,
  disclaimer,
  regions,
  seriesSummaries,
  scene,
  slicePacksByGroup,
  glbPath,
}) {
  const zip = new JSZip()
  const now = new Date().toISOString()
  const files = {}
  let totalBytes = 0

  const sceneBytes = gzipSync(Buffer.from(JSON.stringify(scene), 'utf8'), { level: 9 })
  const sceneRef = makeAssetRef(sceneBytes, 'application/gzip', 'scene.json.gz', 'scene', { encoding: 'gzip' })
  zip.file('assets/scene.json.gz', sceneBytes)
  files[sceneRef.assetId] = 'assets/scene.json.gz'
  totalBytes += sceneBytes.byteLength

  const slicePackRefs = []
  let totalSliceCount = 0
  for (const [groupName, seriesMap] of Object.entries(slicePacksByGroup)) {
    const ids = Object.keys(seriesMap)
    if (ids.length === 0) continue
    for (const series of Object.values(seriesMap)) {
      totalSliceCount += Array.isArray(series.frames) ? series.frames.length : 0
    }
    const packPayload = {
      format: SLICE_PACK_FORMAT,
      schemaVersion: 1,
      coordinateSpace: 'unified-mm',
      series: seriesMap,
    }
    const packBytes = gzipSync(Buffer.from(JSON.stringify(packPayload), 'utf8'), { level: 6 })
    const fileName = `slices-${groupName}.json.gz`
    const zipPath = `assets/${fileName}`
    const ref = makeAssetRef(packBytes, 'application/gzip', fileName, 'slices', {
      seriesIds: ids,
      encoding: 'gzip',
    })
    zip.file(zipPath, packBytes)
    files[ref.assetId] = zipPath
    slicePackRefs.push(ref)
    totalBytes += packBytes.byteLength
  }

  let glbRef
  if (glbPath) {
    const glbBytes = await fs.readFile(glbPath)
    const glbName = path.basename(glbPath)
    glbRef = makeAssetRef(glbBytes, 'model/gltf-binary', glbName, 'glb')
    zip.file('assets/model.glb', glbBytes)
    files[glbRef.assetId] = 'assets/model.glb'
    totalBytes += glbBytes.byteLength
  }

  const manifest = {
    format: BUNDLE_MANIFEST_FORMAT,
    schemaVersion: 1,
    model: {
      id: modelId,
      schemaVersion: 1,
      title,
      ...(studyDate ? { studyDate } : {}),
      scope,
      linkedRecordIds: [...new Set(linkedRecordIds.filter(Boolean))],
      disclaimer,
      regions,
      assets: {
        scene: sceneRef,
        ...(glbRef ? { glb: glbRef } : {}),
        ...(slicePackRefs.length > 0 ? { slicePacks: slicePackRefs } : {}),
      },
      stats: {
        meshCount: Array.isArray(scene.meshes) ? scene.meshes.length : 0,
        seriesCount: seriesSummaries.length,
        sliceCount: totalSliceCount,
        totalBytes,
      },
      createdAt: now,
      updatedAt: now,
    },
    files,
  }

  zip.file('manifest.json', JSON.stringify(manifest, null, 2))
  const zipBytes = await zip.generateAsync({ type: 'nodebuffer', compression: 'STORE' })
  await fs.mkdir(path.dirname(path.resolve(outputPath)), { recursive: true })
  await fs.writeFile(outputPath, zipBytes)

  return {
    outputPath: path.resolve(outputPath),
    byteSize: zipBytes.byteLength,
    manifest,
  }
}

async function resolveAuthToken({ syncUrl, token, username, password }) {
  if (token) return token
  if (!username || !password) {
    throw new Error('Authentication required: pass --token / CAREJOURNAL_SYNC_TOKEN or --username + --password')
  }
  const resp = await fetch(`${syncUrl.replace(/\/+$/, '')}/api/v1/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username, password }),
  })
  if (!resp.ok) throw new Error(`Login failed (HTTP ${resp.status})`)
  const data = await resp.json()
  if (!data?.token) throw new Error('Login response missing token')
  return data.token
}

async function uploadBlobToSync(syncUrl, token, assetRef, bytes) {
  const endpoint = syncUrl.replace(/\/+$/, '')
  const reqResp = await fetch(`${endpoint}/api/v1/blobs/upload`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({ assetId: assetRef.assetId, mimeType: assetRef.mimeType }),
  })
  if (!reqResp.ok) throw new Error(`Request blob upload failed for ${assetRef.assetId} (HTTP ${reqResp.status})`)
  const target = await reqResp.json()
  if (target.alreadyExists || !target.url) {
    return { uploaded: false, alreadyExists: true }
  }

  const resolvedUrl = new URL(target.url, `${endpoint}/`).toString()
  const baseHeaders = { ...(target.headers ?? {}) }
  const authHeader = target.auth === 'bearer' ? { authorization: `Bearer ${token}` } : {}
  const useAzureBlocks = target.uploadMode === 'azure-block'
    || (target.uploadMode !== 'direct' && /\.blob\.core\./i.test(new URL(resolvedUrl).hostname))

  if (useAzureBlocks) {
    const blockIds = []
    for (let offset = 0, i = 0; offset < bytes.byteLength; offset += RAW_BLOCK_SIZE, i += 1) {
      const chunk = bytes.subarray(offset, Math.min(bytes.byteLength, offset + RAW_BLOCK_SIZE))
      const blockId = Buffer.from(`cj-${String(i).padStart(6, '0')}`).toString('base64')
      const blockUrl = new URL(resolvedUrl)
      blockUrl.searchParams.set('comp', 'block')
      blockUrl.searchParams.set('blockid', blockId)
      const putResp = await fetch(blockUrl.toString(), {
        method: 'PUT',
        headers: { ...baseHeaders, ...authHeader, 'x-ms-version': '2023-11-03' },
        body: chunk,
      })
      if (!putResp.ok) throw new Error(`Block upload failed for ${assetRef.assetId} (HTTP ${putResp.status})`)
      blockIds.push(blockId)
    }
    const xml = `<?xml version="1.0" encoding="utf-8"?><BlockList>${blockIds.map((id) => `<Latest>${id}</Latest>`).join('')}</BlockList>`
    const commitUrl = new URL(resolvedUrl)
    commitUrl.searchParams.set('comp', 'blocklist')
    const commitResp = await fetch(commitUrl.toString(), {
      method: 'PUT',
      headers: {
        ...baseHeaders,
        ...authHeader,
        'x-ms-version': '2023-11-03',
        'x-ms-blob-content-type': assetRef.mimeType,
        'content-type': 'application/xml',
      },
      body: xml,
    })
    if (!commitResp.ok) throw new Error(`Block commit failed for ${assetRef.assetId} (HTTP ${commitResp.status})`)
  } else {
    const putResp = await fetch(resolvedUrl, {
      method: 'PUT',
      headers: {
        ...baseHeaders,
        ...authHeader,
        'content-type': assetRef.mimeType,
      },
      body: bytes,
    })
    if (!putResp.ok) throw new Error(`Direct upload failed for ${assetRef.assetId} (HTTP ${putResp.status})`)
  }
  return { uploaded: true, alreadyExists: false }
}

export async function publishBundleToSyncServer(options) {
  const {
    bundlePath,
    syncUrl,
    token: rawToken,
    username,
    password,
    recordIds,
    modelId,
    title,
    studyDate,
    deviceId = 'carejournal-mri3d-cli',
  } = options

  const token = await resolveAuthToken({ syncUrl, token: rawToken, username, password })
  const zipBytes = await fs.readFile(bundlePath)
  const zip = await JSZip.loadAsync(zipBytes)
  const manifestFile = zip.file('manifest.json')
  if (!manifestFile) throw new Error('Bundle is missing manifest.json')
  const manifest = JSON.parse(await manifestFile.async('string'))
  if (!manifest?.model?.assets) throw new Error('Invalid manifest.json')

  const model = {
    ...manifest.model,
    ...(modelId ? { id: modelId } : {}),
    ...(title ? { title } : {}),
    ...(studyDate ? { studyDate } : {}),
    ...(recordIds && recordIds.length > 0 ? { linkedRecordIds: [...new Set(recordIds)] } : {}),
    updatedAt: new Date().toISOString(),
  }

  // Deduplicate assets by sha256 and upload each binary blob
  const filesMap = manifest.files && typeof manifest.files === 'object' ? manifest.files : {}
  const uniqueRefs = new Map()
  const addRef = (ref, fallbackFile) => {
    if (!ref?.assetId || !ref?.sha256) return
    if (!uniqueRefs.has(ref.assetId)) {
      uniqueRefs.set(ref.assetId, {
        ref,
        zipPath: filesMap[ref.assetId] || `assets/${ref.name || fallbackFile}`,
      })
    }
  }
  addRef(model.assets.scene, 'scene.json.gz')
  addRef(model.assets.glb, 'model.glb')
  for (const ref of model.assets.slicePacks ?? []) {
    addRef(ref, ref.name || 'slices.json.gz')
  }

  const uploadSummary = []
  for (const { ref, zipPath } of uniqueRefs.values()) {
    const entry = zip.file(zipPath) ?? zip.file(path.basename(zipPath))
    if (!entry) throw new Error(`Bundle missing file ${zipPath} for asset ${ref.assetId}`)
    const bytes = new Uint8Array(await entry.async('uint8array'))
    const actualSha = sha256Hex(bytes)
    if (actualSha !== ref.sha256) {
      throw new Error(`SHA-256 mismatch for ${zipPath}: expected ${ref.sha256}, got ${actualSha}`)
    }
    const res = await uploadBlobToSync(syncUrl, token, ref, bytes)
    uploadSummary.push({ assetId: ref.assetId, zipPath, byteSize: bytes.byteLength, ...res })
  }

  // Push mriModel entity via POST /api/v1/sync
  const endpoint = syncUrl.replace(/\/+$/, '')
  const bodyHash = sha256Hex(Buffer.from(JSON.stringify(model), 'utf8'))
  const opId = sha256Hex(Buffer.from(`mriModel:${model.id}:${model.updatedAt}:${bodyHash}`, 'utf8'))
  const syncResp = await fetch(`${endpoint}/api/v1/sync`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      deviceId,
      lastCursor: 0,
      changes: [{
        opId,
        kind: 'mriModel',
        id: model.id,
        updatedAt: model.updatedAt,
        payload: model,
      }],
    }),
  })
  if (!syncResp.ok) {
    const detail = await syncResp.text().catch(() => '')
    throw new Error(`Sync push failed (HTTP ${syncResp.status}): ${detail}`)
  }
  const syncResult = await syncResp.json()
  return { model, uploads: uploadSummary, syncResult }
}

async function listRemoteRecords({ syncUrl, token: rawToken, username, password }) {
  const token = await resolveAuthToken({ syncUrl, token: rawToken, username, password })
  const endpoint = syncUrl.replace(/\/+$/, '')
  let cursorToken
  const records = []
  while (true) {
    const query = `sync/snapshot?limit=200&kinds=record&includePayload=true${cursorToken ? `&cursorToken=${encodeURIComponent(cursorToken)}` : ''}`
    const resp = await fetch(`${endpoint}/api/v1/${query}`, {
      headers: { authorization: `Bearer ${token}` },
    })
    if (!resp.ok) throw new Error(`Snapshot fetch failed (HTTP ${resp.status})`)
    const page = await resp.json()
    for (const item of page.items ?? []) {
      if (item.kind === 'record' && !item.deleted && item.payload) {
        const images = Array.isArray(item.payload.images) ? item.payload.images : []
        const dicomCount = images.filter((img) => img?.mimeType === 'application/dicom' || /\.dcm$/i.test(img?.name ?? '')).length
        records.push({
          id: item.id,
          sampleDate: item.payload.sampleDate ?? '',
          reportType: item.payload.normalizedReportType || item.payload.reportType || '',
          bodyRegion: item.payload.bodyRegion || '',
          title: item.payload.title || item.payload.reportName || '',
          modality: item.payload.modality || '',
          imageCount: images.length,
          dicomCount,
        })
      }
    }
    const next = page.nextCursor || page.nextCursorToken
    if (!page.hasMore || !next) break
    cursorToken = next
  }
  records.sort((a, b) => b.sampleDate.localeCompare(a.sampleDate))
  return records
}

function parseCliArgs(argv) {
  const [command, ...rest] = argv
  const flags = {}
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i]
    if (!arg.startsWith('--')) continue
    const key = arg.slice(2)
    const next = rest[i + 1]
    if (!next || next.startsWith('--')) {
      flags[key] = true
    } else {
      flags[key] = next
      i += 1
    }
  }
  return { command, flags }
}

async function main() {
  const { command, flags } = parseCliArgs(process.argv.slice(2))
  if (!command || command === '--help' || command === '-h') {
    console.log([
      'Usage:',
      '  node scripts/mri3d-bundle.mjs pack --input <dir> --output <file.cj3d.zip> [--title ...] [--study-date YYYY-MM-DD] [--scope combined|head|spine|other] [--record-ids id1,id2] [--glb file.glb]',
      '  node scripts/mri3d-bundle.mjs list-records --sync-url <url> (--token <tok> | --username <u> --password <p>)',
      '  node scripts/mri3d-bundle.mjs publish --bundle <file.cj3d.zip> --sync-url <url> (--token <tok> | --username <u> --password <p>) [--record-ids id1,id2]',
    ].join('\n'))
    return
  }

  if (command === 'pack') {
    const inputDir = flags.input
    const outputPath = flags.output
    if (!inputDir || !outputPath) {
      throw new Error('pack requires --input <dir> and --output <file.cj3d.zip>')
    }
    const linkedRecordIds = typeof flags['record-ids'] === 'string'
      ? flags['record-ids'].split(',').map((s) => s.trim()).filter(Boolean)
      : []
    const regionsConfig = typeof flags['regions-json'] === 'string'
      ? JSON.parse(await fs.readFile(flags['regions-json'], 'utf8'))
      : undefined

    const hasFused = Boolean(await readJsonIfExists(path.join(inputDir, 'fused.json')))
    const result = hasFused
      ? await packPrototypeWorkDir({
          inputDir,
          outputPath,
          modelId: flags.id,
          title: flags.title || '头颅与脊柱 MRI 联合 3D 模型',
          studyDate: flags['study-date'],
          scope: flags.scope || 'combined',
          linkedRecordIds,
          glbPath: flags.glb,
          disclaimer: flags.disclaimer,
          regionsConfig,
        })
      : await packGenericSceneDir({
          inputDir,
          outputPath,
          modelId: flags.id,
          title: flags.title || '核磁 3D 模型',
          studyDate: flags['study-date'],
          scope: flags.scope || 'other',
          linkedRecordIds,
          glbPath: flags.glb,
          disclaimer: flags.disclaimer,
        })

    console.log(JSON.stringify({
      ok: true,
      outputPath: result.outputPath,
      byteSize: result.byteSize,
      modelId: result.manifest.model.id,
      seriesCount: result.manifest.model.stats?.seriesCount ?? 0,
      linkedRecordIds: result.manifest.model.linkedRecordIds,
    }, null, 2))
    return
  }

  const syncUrl = flags['sync-url'] || process.env.CAREJOURNAL_SYNC_URL
  const token = flags.token || process.env.CAREJOURNAL_SYNC_TOKEN
  const username = flags.username || process.env.CAREJOURNAL_SYNC_USERNAME
  const password = flags.password || process.env.CAREJOURNAL_SYNC_PASSWORD

  if (command === 'list-records') {
    if (!syncUrl) throw new Error('list-records requires --sync-url or CAREJOURNAL_SYNC_URL')
    const records = await listRemoteRecords({ syncUrl, token, username, password })
    console.log(JSON.stringify(records, null, 2))
    return
  }

  if (command === 'publish') {
    const bundlePath = flags.bundle
    if (!bundlePath || !syncUrl) {
      throw new Error('publish requires --bundle <file.cj3d.zip> and --sync-url')
    }
    const recordIds = typeof flags['record-ids'] === 'string'
      ? flags['record-ids'].split(',').map((s) => s.trim()).filter(Boolean)
      : undefined
    const res = await publishBundleToSyncServer({
      bundlePath,
      syncUrl,
      token,
      username,
      password,
      recordIds,
      modelId: flags.id,
      title: flags.title,
      studyDate: flags['study-date'],
    })
    console.log(JSON.stringify({
      ok: true,
      modelId: res.model.id,
      linkedRecordIds: res.model.linkedRecordIds,
      uploads: res.uploads,
      committed: res.syncResult.committed?.length ?? 0,
    }, null, 2))
    return
  }

  throw new Error(`Unknown command: ${command}`)
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  })
}
