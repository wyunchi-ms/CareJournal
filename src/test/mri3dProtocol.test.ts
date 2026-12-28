import { execFileSync } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  DEFAULT_MRI3D_DISCLAIMER,
  MRI3D_SCENE_FORMAT,
  MRI3D_SCHEMA_VERSION,
  MRI3D_SLICE_PACK_FORMAT,
  decodeSceneMeshes,
  findNearestSliceForWorldPoint,
  pickBestSeriesForViewDirection,
  projectWorldPointToSlice,
  selectMultiAngleSeries,
  slicePlaneNormal,
  unprojectSlicePixelToWorld,
  validateMri3dModel,
  validateSceneBundle,
  validateSlicePack,
} from '../services/mri3dProtocol'
import { parseGlbMeshes } from '../services/glbParser'
import { importMri3dBundleFile, loadModelSlicePackForSeries } from '../services/mri3dAssetStore'
import {
  executeAbDepthRenderPass,
  raycastMeshTriangles,
  type RenderableMeshPassItem,
} from '../components/mri3d/webglEngine'
import type { Mri3dSeriesSummary, Mri3dSliceSeriesData } from '../types'

function f32ToBase64(values: number[]): string {
  const arr = new Float32Array(values)
  const bytes = new Uint8Array(arr.buffer)
  let bin = ''
  for (let i = 0; i < bytes.length; i += 1) bin += String.fromCharCode(bytes[i])
  return btoa(bin)
}

function u32ToBase64(values: number[]): string {
  const arr = new Uint32Array(values)
  const bytes = new Uint8Array(arr.buffer)
  let bin = ''
  for (let i = 0; i < bytes.length; i += 1) bin += String.fromCharCode(bytes[i])
  return btoa(bin)
}

function u8ToBase64(values: number[]): string {
  let bin = ''
  for (let i = 0; i < values.length; i += 1) bin += String.fromCharCode(values[i])
  return btoa(bin)
}

function buildMinimalGlb(): Uint8Array {
  const positions = new Float32Array([0, 0, 0, 10, 0, 0, 0, 10, 0])
  const indices = new Uint16Array([0, 1, 2])
  const posBytes = new Uint8Array(positions.buffer)
  const idxBytes = new Uint8Array(indices.buffer)
  // Align BIN chunk to 4 bytes
  const binLen = Math.ceil((posBytes.byteLength + idxBytes.byteLength) / 4) * 4
  const binChunk = new Uint8Array(binLen)
  binChunk.set(posBytes, 0)
  binChunk.set(idxBytes, posBytes.byteLength)

  const gltf = {
    asset: { version: '2.0' },
    buffers: [{ byteLength: binLen }],
    bufferViews: [
      { buffer: 0, byteOffset: 0, byteLength: posBytes.byteLength },
      { buffer: 0, byteOffset: posBytes.byteLength, byteLength: idxBytes.byteLength },
    ],
    accessors: [
      { bufferView: 0, componentType: 5126, count: 3, type: 'VEC3' },
      { bufferView: 1, componentType: 5123, count: 3, type: 'SCALAR' },
    ],
    materials: [
      { pbrMetallicRoughness: { baseColorFactor: [1, 0.5, 0.25, 1] } },
    ],
    meshes: [
      {
        name: 'focus_region_a',
        primitives: [{ attributes: { POSITION: 0 }, indices: 1, material: 0 }],
      },
    ],
  }
  const jsonRaw = new TextEncoder().encode(JSON.stringify(gltf))
  const jsonPadLen = Math.ceil(jsonRaw.byteLength / 4) * 4
  const jsonChunk = new Uint8Array(jsonPadLen)
  jsonChunk.fill(0x20)
  jsonChunk.set(jsonRaw, 0)

  const totalLen = 12 + 8 + jsonPadLen + 8 + binLen
  const out = new Uint8Array(totalLen)
  const view = new DataView(out.buffer)
  view.setUint32(0, 0x46546c67, true) // 'glTF'
  view.setUint32(4, 2, true)
  view.setUint32(8, totalLen, true)
  view.setUint32(12, jsonPadLen, true)
  view.setUint32(16, 0x4e4f534a, true) // 'JSON'
  out.set(jsonChunk, 20)
  const binHeaderOffset = 20 + jsonPadLen
  view.setUint32(binHeaderOffset, binLen, true)
  view.setUint32(binHeaderOffset + 4, 0x004e4942, true) // 'BIN\0'
  out.set(binChunk, binHeaderOffset + 8)
  return out
}

const TINY_PNG_DATA_URL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='

const SAMPLE_CORONAL_SERIES: Mri3dSliceSeriesData = {
  id: '1202',
  name: '头颅 · 增强冠状位',
  region: 'head',
  plane: 'coronal',
  width: 100,
  height: 100,
  spacing: [0.5, 0.5],
  origin: [10, 20, 30],
  u: [1, 0, 0],
  v: [0, 1, 0],
  dz: [0, 0, 2],
  frames: [TINY_PNG_DATA_URL, TINY_PNG_DATA_URL, TINY_PNG_DATA_URL, TINY_PNG_DATA_URL, TINY_PNG_DATA_URL],
}

describe('MRI 3D protocol, math, A/B depth, raycast & bundle roundtrip', () => {
  it('validates pure-data model/scene/slice payloads and rejects unsafe or corrupt inputs', () => {
    const validSha = 'a'.repeat(64)
    const model = validateMri3dModel({
      id: 'model-aug-2025',
      schemaVersion: MRI3D_SCHEMA_VERSION,
      title: '测试联合 3D 模型',
      scope: 'combined',
      linkedRecordIds: ['rec-head', 'rec-spine', 'rec-head'],
      disclaimer: DEFAULT_MRI3D_DISCLAIMER,
      regions: [{ id: 'region-a', label: '区域 A', category: 'highlight', color: '#ff8275' }],
      assets: {
        scene: {
          assetId: `sha256:${validSha}`,
          sha256: validSha,
          name: 'scene.json.gz',
          mimeType: 'application/gzip',
          role: 'scene',
          size: 128,
          encoding: 'gzip',
        },
      },
      createdAt: '2025-08-20T00:00:00.000Z',
      updatedAt: '2025-08-20T00:00:00.000Z',
    })
    expect(model.linkedRecordIds).toEqual(['rec-head', 'rec-spine'])

    // Reject path traversal in asset name
    expect(() => validateMri3dModel({
      ...model,
      assets: {
        scene: { ...model.assets.scene!, name: '../evil.js' },
      },
    })).toThrow()

    // Reject script/HTML MIME type
    expect(() => validateMri3dModel({
      ...model,
      assets: {
        scene: { ...model.assets.scene!, mimeType: 'text/html' },
      },
    })).toThrow()

    // Reject javascript: image URL in slice frames
    expect(() => validateSlicePack({
      format: MRI3D_SLICE_PACK_FORMAT,
      schemaVersion: MRI3D_SCHEMA_VERSION,
      coordinateSpace: 'unified-mm',
      series: {
        s1: {
          ...SAMPLE_CORONAL_SERIES,
          frames: ['javascript:alert(1)'],
        },
      },
    })).toThrow()

    // Reject out-of-bounds triangle index when decoding scene meshes
    const corruptScene = validateSceneBundle({
      format: MRI3D_SCENE_FORMAT,
      schemaVersion: MRI3D_SCHEMA_VERSION,
      coordinateSpace: 'unified-mm',
      meshes: [{
        id: 'm1',
        label: 'Mesh 1',
        layer: 0,
        color: '#94c7e0',
        opacity: 0.5,
        posB64: f32ToBase64([0, 0, 0, 1, 0, 0, 0, 1, 0]),
        idxB64: u32ToBase64([0, 1, 99]),
      }],
      series: [],
    })
    expect(() => decodeSceneMeshes(corruptScene)).toThrow()
  })

  it('round-trips bidirectional 2D pixel <-> 3D world coordinates and finds nearest slice across planes', () => {
    // Pick pixel (40, 60) on sliceIndex = 3 -> (series, px, py, sliceIndex)
    const world = unprojectSlicePixelToWorld(SAMPLE_CORONAL_SERIES, 40, 60, 3)
    // Expected: origin(10,20,30) + u*(40.5*0.5) + v*(60.5*0.5) + dz*3 = (30.25, 50.25, 36)
    expect(world[0]).toBeCloseTo(30.25, 4)
    expect(world[1]).toBeCloseTo(50.25, 4)
    expect(world[2]).toBeCloseTo(36, 4)

    // Project back into 2D -> (series, point, sliceIndex)
    const projected = projectWorldPointToSlice(SAMPLE_CORONAL_SERIES, world, 3)
    expect(projected.x).toBeCloseTo(40, 3)
    expect(projected.y).toBeCloseTo(60, 3)
    expect(projected.planeDistanceMm).toBeCloseTo(0, 4)

    // Nearest slice lookup from world point finds exact sliceIndex = 3
    const nearest = findNearestSliceForWorldPoint(SAMPLE_CORONAL_SERIES, world)
    expect(nearest.sliceIndex).toBe(3)
    expect(nearest.x).toBeCloseTo(40, 3)
    expect(nearest.y).toBeCloseTo(60, 3)
    expect(nearest.planeDistanceMm).toBeCloseTo(0, 4)
    expect(nearest.withinStack).toBe(true)

    // Normal of coronal plane with u=+X, v=+Y is +Z
    const n = slicePlaneNormal(SAMPLE_CORONAL_SERIES)
    expect(Math.abs(n[2])).toBeCloseTo(1, 5)
  })

  it('selects distinct multi-angle planes for linked viewing and matches 3D camera direction', () => {
    const allSeries: Mri3dSeriesSummary[] = [
      { id: '1202', name: '头颅 · 冠状位', region: 'head', plane: 'coronal', count: 20 },
      { id: '1002', name: '头颅 · 横断位', region: 'head', plane: 'axial', count: 20 },
      { id: '1102', name: '头颅 · 矢状位', region: 'head', plane: 'sagittal', count: 20 },
      { id: '601', name: '脊柱 · 矢状位', region: 'spine', plane: 'sagittal', count: 16 },
      { id: '702', name: '颈胸 · 横断位', region: 'spine', plane: 'axial', count: 30 },
    ]
    const headAngles = selectMultiAngleSeries(allSeries, '1202')
    expect(headAngles.map((s) => s.id)).toEqual(['1202', '1002', '1102'])

    const candidates: Mri3dSliceSeriesData[] = [
      { ...SAMPLE_CORONAL_SERIES, id: '1202', plane: 'coronal', u: [1, 0, 0], v: [0, 1, 0] }, // normal Z
      { ...SAMPLE_CORONAL_SERIES, id: '1002', plane: 'axial', u: [1, 0, 0], v: [0, 0, 1] }, // normal Y
      { ...SAMPLE_CORONAL_SERIES, id: '1102', plane: 'sagittal', u: [0, 0, 1], v: [0, 1, 0] }, // normal X
    ]
    expect(pickBestSeriesForViewDirection(candidates, [1, 0, 0])?.seriesId).toBe('1102')
    expect(pickBestSeriesForViewDirection(candidates, [0, 1, 0])?.seriesId).toBe('1002')
    expect(pickBestSeriesForViewDirection(candidates, [0, 0, 1])?.seriesId).toBe('1202')
  })

  it('enforces A/B depth occlusion pass order: Layer 0 -> DEPTH_BUFFER_BIT clear -> Layer 1', () => {
    const events: string[] = []
    const mockGl = {
      SCISSOR_TEST: 0x0c11 as const,
      DEPTH_TEST: 0x0b71 as const,
      BLEND: 0x0be2 as const,
      COLOR_BUFFER_BIT: 0x4000 as const,
      DEPTH_BUFFER_BIT: 0x0100 as const,
      LEQUAL: 0x0203 as const,
      SRC_ALPHA: 0x0302 as const,
      ONE_MINUS_SRC_ALPHA: 0x0303 as const,
      viewport: () => undefined,
      scissor: () => undefined,
      enable: () => undefined,
      disable: () => undefined,
      clearColor: () => undefined,
      clear: (mask: number) => {
        if (mask === (0x4000 | 0x0100)) events.push('CLEAR_COLOR_AND_DEPTH')
        else if (mask === 0x0100) events.push('CLEAR_DEPTH_ONLY')
        else events.push(`CLEAR_${mask}`)
      },
      depthMask: (flag: boolean) => events.push(`DEPTH_MASK_${flag}`),
      colorMask: (r: boolean) => events.push(`COLOR_MASK_${r}`),
      depthFunc: () => undefined,
      blendFunc: () => undefined,
    }

    const meshes: RenderableMeshPassItem[] = [
      { id: 'brain', layer: 0, color: [0.58, 0.78, 0.88], opacity: 0.52, translucent: true, visible: true, draw: () => undefined },
      { id: 'focus-a', layer: 1, regionId: 'region-a', color: [1, 0.51, 0.46], opacity: 1.0, translucent: false, visible: true, draw: () => undefined },
      { id: 'focus-b', layer: 1, regionId: 'region-b', color: [1, 0.82, 0.45], opacity: 0.72, translucent: true, visible: true, draw: () => undefined },
    ]

    executeAbDepthRenderPass(mockGl, {
      viewport: { x: 0, y: 0, width: 400, height: 300 },
      mvp: new Float32Array(16),
      meshes,
      anatomyOpacity: 1,
      showHighlights: true,
      showSlicePlane: true,
      selectedRegionId: 'region-a',
      clearColor: [0, 0, 0, 1],
      callbacks: {
        setModelViewProjection: () => undefined,
        drawMesh: (item, pass, _opacity, selected) => {
          events.push(`DRAW_${item.id}_${pass}_L${item.layer}${selected ? '_SEL' : ''}`)
        },
        drawSlicePlane: () => events.push('DRAW_SLICE_PLANE'),
        drawTraces: (layer) => events.push(`DRAW_TRACES_L${layer}`),
      },
    })

    const depthOnlyClearIdx = events.indexOf('CLEAR_DEPTH_ONLY')
    expect(depthOnlyClearIdx).toBeGreaterThan(0)
    // Layer 0 depth prepass -> translucent color -> slice plane -> L0 traces all precede CLEAR_DEPTH_ONLY
    expect(events.indexOf('DRAW_brain_depthPrepass_L0')).toBeLessThan(events.indexOf('DRAW_brain_translucentColor_L0'))
    expect(events.indexOf('DRAW_brain_translucentColor_L0')).toBeLessThan(depthOnlyClearIdx)
    expect(events.indexOf('DRAW_SLICE_PLANE')).toBeLessThan(depthOnlyClearIdx)
    expect(events.indexOf('DRAW_TRACES_L0')).toBeLessThan(depthOnlyClearIdx)
    // Layer 1 opaque & translucent strictly follow CLEAR_DEPTH_ONLY (depth clear only, never color clear!)
    expect(events.indexOf('DRAW_focus-a_opaque_L1_SEL')).toBeGreaterThan(depthOnlyClearIdx)
    expect(events.indexOf('DRAW_focus-b_depthPrepass_L1')).toBeGreaterThan(depthOnlyClearIdx)
    expect(events.indexOf('DRAW_focus-b_translucentColor_L1')).toBeGreaterThan(events.indexOf('DRAW_focus-b_depthPrepass_L1'))
  })

  it('raycasts 3D mesh triangles accurately with AABB bounds pruning', () => {
    const trianglePos = new Float32Array([-5, -5, 0, 5, -5, 0, 0, 5, 0])
    const triangleIdx = new Uint32Array([0, 1, 2])
    const hitT = raycastMeshTriangles([0, 0, 20], [0, 0, -1], trianglePos, triangleIdx, [-5, -5, -1], [5, 5, 1])
    expect(hitT).not.toBeNull()
    expect(hitT!).toBeCloseTo(20, 4)

    // Misses when ray points away
    const missT = raycastMeshTriangles([0, 0, 20], [0, 0, 1], trianglePos, triangleIdx, [-5, -5, -1], [5, 5, 1])
    expect(missT).toBeNull()
  })

  it('parses standalone .glb binary meshes cleanly', () => {
    const glb = buildMinimalGlb()
    const meshes = parseGlbMeshes(glb)
    expect(meshes).toHaveLength(1)
    expect(meshes[0].label).toBe('focus_region_a')
    expect(meshes[0].layer).toBe(1) // focus_* classified as highlight layer 1
    expect(meshes[0].positions.length).toBe(9)
    expect(meshes[0].indices.length).toBe(3)
  })

  it('packs a synthetic prototype work-dir via scripts/mri3d-bundle.mjs CLI (single-pass H transform) and imports cleanly via importMri3dBundleFile', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'carejournal-mri3d-test-'))
    try {
      const meshPos = f32ToBase64([0, 0, 0, 10, 0, 0, 0, 10, 0])
      const meshIdx = u32ToBase64([0, 1, 2])
      const meshAo = u8ToBase64([200, 210, 220])
      const rawMesh = { pos: meshPos, idx: meshIdx, ao: meshAo }

      await writeFile(join(dir, 'fused.json'), JSON.stringify({
        brain: rawMesh,
        vertebrae: rawMesh,
        canal: rawMesh,
        focus: rawMesh,
        surgery: rawMesh,
        l1: rawMesh,
        points: [[5, 5, 0], [4, 4, 1], [0, -100, 0]],
        lumbarPath: [[0, -50, 0], [0, -150, 0]],
        traces: { '1': [[[10, 10], [20, 10], [15, 20]]] },
      }))
      await writeFile(join(dir, 'registration.json'), JSON.stringify({
        // Translation +10 on X, +20 on Y, +30 on Z applied ONCE to head series
        H: [
          [1, 0, 0, 10],
          [0, 1, 0, 20],
          [0, 0, 1, 30],
          [0, 0, 0, 1],
        ],
      }))
      // Prototype full-image u/v (length = 50mm over 100px => spacing 0.5mm/px)
      await writeFile(join(dir, 'slices.json'), JSON.stringify({
        '1202': {
          size: 100,
          origin: [0, 0, 0],
          u: [50, 0, 0],
          v: [0, 50, 0],
          dz: [0, 0, 2],
          frames: [TINY_PNG_DATA_URL, TINY_PNG_DATA_URL],
        },
      }))
      await writeFile(join(dir, 'back-windowed.json'), JSON.stringify({
        '601': {
          size: 100,
          origin: [0, -200, 0],
          u: [0, 0, 50],
          v: [0, 50, 0],
          dz: [3, 0, 0],
          frames: [TINY_PNG_DATA_URL, TINY_PNG_DATA_URL],
        },
      }))
      const glbPath = join(dir, 'synthetic.glb')
      await writeFile(glbPath, buildMinimalGlb())

      const outZipPath = join(dir, 'synthetic.cj3d.zip')
      const scriptPath = resolve(process.cwd(), 'scripts', 'mri3d-bundle.mjs')
      const stdout = execFileSync(
        process.execPath,
        [
          scriptPath,
          'pack',
          '--input', dir,
          '--output', outZipPath,
          '--title', '合成联合核磁 3D 模型',
          '--study-date', '2025-08-20',
          '--scope', 'combined',
          '--record-ids', 'rec-head-1,rec-spine-1',
          '--glb', glbPath,
        ],
        { encoding: 'utf8' },
      )
      const cliResult = JSON.parse(stdout)
      expect(cliResult.ok).toBe(true)
      expect(cliResult.seriesCount).toBe(2)
      expect(cliResult.linkedRecordIds).toEqual(['rec-head-1', 'rec-spine-1'])

      // Feed the generated .cj3d.zip directly into CareJournal's browser importer
      const zipBuffer = await readFile(outZipPath)
      const file = new File([zipBuffer], 'synthetic.cj3d.zip', { type: 'application/zip' })
      if (typeof file.arrayBuffer !== 'function') {
        Object.defineProperty(file, 'arrayBuffer', {
          value: async () => zipBuffer.buffer.slice(zipBuffer.byteOffset, zipBuffer.byteOffset + zipBuffer.byteLength),
        })
      }
      const imported = await importMri3dBundleFile(file, {
        linkedRecordIds: ['rec-head-1', 'rec-spine-1'],
      })

      expect(imported.title).toBe('合成联合核磁 3D 模型')
      expect(imported.scope).toBe('combined')
      expect(imported.linkedRecordIds).toEqual(['rec-head-1', 'rec-spine-1'])
      expect(imported.assets.scene?.role).toBe('scene')
      expect(imported.assets.glb?.role).toBe('glb')
      expect(imported.assets.slicePacks?.length).toBe(2)

      // Verify single-pass H registration applied ONCE to head series 1202 and unit u/v + spacing normalized
      const loadedHead = await loadModelSlicePackForSeries(imported, '1202')
      expect(loadedHead).not.toBeNull()
      expect(loadedHead!.fromCache).toBe(true)
      const s1202 = loadedHead!.pack.series['1202']
      expect(s1202.origin).toEqual([10, 20, 30]) // translated ONCE by H
      expect(s1202.u).toEqual([1, 0, 0]) // normalized to unit vector
      expect(s1202.v).toEqual([0, 1, 0])
      expect(s1202.spacing).toEqual([0.5, 0.5]) // 50mm / 100px = 0.5mm/px
      expect(s1202.projections?.length).toBeGreaterThan(0)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})
