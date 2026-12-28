import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { Mri3dManageCard } from '../components/mri3d/Mri3dManageCard'
import { Mri3dRecordEntry } from '../components/mri3d/Mri3dRecordEntry'
import { SliceViewerPanel } from '../components/mri3d/SliceViewerPanel'
import Mri3dViewerModal from '../components/mri3d/Mri3dViewerModal'
import { OhifViewer } from '../components/OhifViewer'
import type { ExamRecord, Mri3dModel, Mri3dSceneBundle, Mri3dSlicePack, Mri3dSliceSeriesData, StoredImage } from '../types'
import {
  DEFAULT_MRI3D_DISCLAIMER,
  MRI3D_SCENE_FORMAT,
  MRI3D_SCHEMA_VERSION,
  MRI3D_SLICE_PACK_FORMAT,
  decodeSceneMeshes,
} from '../services/mri3dProtocol'
import type { LoadedMri3dScene } from '../services/mri3dAssetStore'

const {
  mockAppState,
  mockLoadSceneData,
  mockLoadSlicePackForSeries,
} = vi.hoisted(() => ({
  mockAppState: {
    mriModels: [] as Mri3dModel[],
    records: [] as ExamRecord[],
    preferences: { darkMode: false },
    saveMriModel: vi.fn(),
    deleteMriModel: vi.fn(),
    unlinkMriModelFromRecord: vi.fn(),
  },
  mockLoadSceneData: vi.fn<() => Promise<LoadedMri3dScene>>(),
  mockLoadSlicePackForSeries: vi.fn<() => Promise<{ pack: Mri3dSlicePack; fromCache: boolean } | null>>(),
}))

vi.mock('../store/AppContext', () => ({
  useApp: () => mockAppState,
  useOptionalApp: () => mockAppState,
}))

vi.mock('../services/mri3dAssetStore', () => ({
  Mri3dLoadError: class extends Error {
    code: string
    constructor(code: string, message: string) {
      super(message)
      this.code = code
    }
  },
  loadModelSceneData: (...args: unknown[]) => mockLoadSceneData(...(args as [])),
  loadModelSlicePackForSeries: (...args: unknown[]) => mockLoadSlicePackForSeries(...(args as [])),
  loadModelBlob: vi.fn(async () => new Uint8Array()),
}))

vi.mock('../services/cloudSync', () => ({
  DICOM_READ_CONCURRENCY: 4,
  createCloudAssetSession: () => undefined,
  prefetchCloudAssetUrls: async () => undefined,
  readDicomBytes: async () => new Blob(['DICM']),
}))

const TINY_PNG =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='

function f32ToB64(values: number[]): string {
  const bytes = new Uint8Array(new Float32Array(values).buffer)
  let s = ''
  for (let i = 0; i < bytes.length; i += 1) s += String.fromCharCode(bytes[i])
  return btoa(s)
}

function u32ToB64(values: number[]): string {
  const bytes = new Uint8Array(new Uint32Array(values).buffer)
  let s = ''
  for (let i = 0; i < bytes.length; i += 1) s += String.fromCharCode(bytes[i])
  return btoa(s)
}

const SHA_SCENE = '1'.repeat(64)
const SHA_PACK_HEAD = '2'.repeat(64)

const SHARED_MODEL: Mri3dModel = {
  id: 'model-shared-2025-08',
  schemaVersion: MRI3D_SCHEMA_VERSION,
  title: '2025-08 头颅 + 全脊柱联合 3D 重建',
  studyDate: '2025-08-20',
  scope: 'combined',
  linkedRecordIds: ['rec-head', 'rec-spine'],
  disclaimer: DEFAULT_MRI3D_DISCLAIMER,
  regions: [
    {
      id: 'region-a',
      code: 'A',
      label: '重点区域 A',
      category: 'highlight',
      anatomyRegion: 'head',
      color: '#ff8275',
      defaultSeriesId: '1202',
      defaultSliceIndex: 1,
    },
  ],
  assets: {
    scene: {
      assetId: `sha256:${SHA_SCENE}`,
      sha256: SHA_SCENE,
      name: 'scene.json.gz',
      mimeType: 'application/gzip',
      role: 'scene',
      size: 1024,
      encoding: 'gzip',
    },
    slicePacks: [
      {
        assetId: `sha256:${SHA_PACK_HEAD}`,
        sha256: SHA_PACK_HEAD,
        name: 'slices-head.json.gz',
        mimeType: 'application/gzip',
        role: 'slices',
        seriesIds: ['1202', '1002'],
        size: 2048,
        encoding: 'gzip',
      },
    ],
  },
  stats: { meshCount: 2, seriesCount: 2, sliceCount: 6, totalBytes: 3072 },
  createdAt: '2025-08-20T00:00:00.000Z',
  updatedAt: '2025-08-20T00:00:00.000Z',
}

const SAMPLE_SCENE: Mri3dSceneBundle = {
  format: MRI3D_SCENE_FORMAT,
  schemaVersion: MRI3D_SCHEMA_VERSION,
  coordinateSpace: 'unified-mm',
  meshes: [
    {
      id: 'brain',
      label: '脑实质轮廓',
      layer: 0,
      color: '#94c7e0',
      opacity: 0.5,
      translucent: true,
      posB64: f32ToB64([0, 0, 0, 20, 0, 0, 0, 20, 0]),
      idxB64: u32ToB64([0, 1, 2]),
    },
    {
      id: 'mesh-region-a',
      label: '重点区域 A',
      layer: 1,
      regionId: 'region-a',
      color: '#ff8275',
      opacity: 0.95,
      translucent: false,
      posB64: f32ToB64([5, 5, 2, 10, 5, 2, 5, 10, 2]),
      idxB64: u32ToB64([0, 1, 2]),
    },
  ],
  markers: [
    {
      id: 'marker-a',
      regionId: 'region-a',
      code: 'A',
      label: '重点区域 A',
      color: '#ff8275',
      point: [6, 6, 2],
    },
  ],
  series: [
    { id: '1202', name: '头颅 · 冠状位', region: 'head', plane: 'coronal', count: 3, defaultIndex: 1 },
    { id: '1002', name: '头颅 · 横断位', region: 'head', plane: 'axial', count: 3, defaultIndex: 1 },
  ],
}

const CORONAL_SERIES: Mri3dSliceSeriesData = {
  id: '1202',
  name: '头颅 · 冠状位',
  region: 'head',
  plane: 'coronal',
  width: 100,
  height: 100,
  spacing: [0.5, 0.5],
  origin: [0, 0, 0],
  u: [1, 0, 0],
  v: [0, 1, 0],
  dz: [0, 0, 2],
  frames: [TINY_PNG, TINY_PNG, TINY_PNG],
}

const AXIAL_SERIES: Mri3dSliceSeriesData = {
  id: '1002',
  name: '头颅 · 横断位',
  region: 'head',
  plane: 'axial',
  width: 100,
  height: 100,
  spacing: [0.5, 0.5],
  origin: [0, 0, 0],
  u: [1, 0, 0],
  v: [0, 0, 1],
  dz: [0, 2, 0],
  frames: [TINY_PNG, TINY_PNG, TINY_PNG],
}

const SAMPLE_SLICE_PACK: Mri3dSlicePack = {
  format: MRI3D_SLICE_PACK_FORMAT,
  schemaVersion: MRI3D_SCHEMA_VERSION,
  coordinateSpace: 'unified-mm',
  series: {
    '1202': CORONAL_SERIES,
    '1002': AXIAL_SERIES,
  },
}

const SAMPLE_DICOM: StoredImage[] = [{
  id: 'dcm-1',
  assetId: `sha256:${'9'.repeat(64)}`,
  name: 'slice-1.dcm',
  mimeType: 'application/dicom',
  dataUrl: 'data:application/dicom;base64,RElDTQ==',
  sha256: '9'.repeat(64),
}]

function makeRecord(id: string, examTitle: string, sampleDate: string): ExamRecord {
  return {
    id,
    examTitle,
    sampleDate,
    reportType: '核磁共振',
    indicators: [],
    images: [],
    linkedEventIds: [],
    fingerprint: `fp-${id}`,
    ocrStatus: 'completed',
    ocrAttempts: 0,
    createdAt: `${sampleDate}T00:00:00.000Z`,
    updatedAt: `${sampleDate}T00:00:00.000Z`,
  }
}

const REC_HEAD = makeRecord('rec-head', '2025-08 头颅增强核磁', '2025-08-20')
const REC_SPINE = makeRecord('rec-spine', '2025-08 全脊柱增强核磁', '2025-08-20')
const REC_PLAIN = makeRecord('rec-plain', '血常规复查', '2025-08-21')

describe('MRI 3D UI integration, non-intrusive OHIF entry & linkage', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockAppState.mriModels = []
    mockAppState.records = [REC_HEAD, REC_SPINE, REC_PLAIN]
    mockLoadSceneData.mockResolvedValue({
      mode: 'scene',
      bundle: SAMPLE_SCENE,
      meshes: decodeSceneMeshes(SAMPLE_SCENE),
      fromCache: true,
    })
    mockLoadSlicePackForSeries.mockResolvedValue({ pack: SAMPLE_SLICE_PACK, fromCache: true })
  })

  it('renders ZERO DOM and zero placeholder space when a record has NO linked 3D model', () => {
    mockAppState.mriModels = [SHARED_MODEL]
    const { container } = render(<Mri3dRecordEntry record={REC_PLAIN} />)
    expect(container.firstChild).toBeNull()
    expect(container.innerHTML).toBe('')
  })

  it('renders shared 3D model entry on BOTH linked head and spine records with shared-exam count', () => {
    mockAppState.mriModels = [SHARED_MODEL]
    const { rerender } = render(<Mri3dRecordEntry record={REC_HEAD} />)
    expect(screen.getByText('2025-08 头颅 + 全脊柱联合 3D 重建')).toBeInTheDocument()
    expect(screen.getByText(/头颅 \+ 脊柱联合/)).toBeInTheDocument()

    rerender(<Mri3dRecordEntry record={REC_SPINE} />)
    expect(screen.getByText('2025-08 头颅 + 全脊柱联合 3D 重建')).toBeInTheDocument()
  })

  it('keeps OHIF DICOM viewer completely clean when record has no 3D model, and shows ONE subtle 3D trigger when linked', () => {
    mockAppState.mriModels = [SHARED_MODEL]

    // Record without linked model -> zero 3D button in OHIF
    const { unmount } = render(<OhifViewer images={SAMPLE_DICOM} recordId="rec-plain" onClose={() => undefined} />)
    expect(screen.queryByRole('button', { name: /3D 模型/ })).toBeNull()
    unmount()

    // Record with linked model -> exactly one subtle 3D trigger button mounted inside the OHIF viewport frame (above stream status bar)
    render(<OhifViewer images={SAMPLE_DICOM} recordId="rec-head" onClose={() => undefined} />)
    const buttons = screen.getAllByRole('button', { name: /3D 模型/ })
    expect(buttons).toHaveLength(1)
    expect(buttons[0].closest('.ohif-viewport-frame')).not.toBeNull()
  })

  it('allows searching and linking older MRI records beyond 20 items in Mri3dManageCard without blood-test clutter', () => {
    const newerMri = Array.from({ length: 24 }, (_, idx) =>
      makeRecord(`rec-2026-${idx}`, `头颅MRI复查 ${idx + 1}`, `2026-01-${String(28 - idx).padStart(2, '0')}`),
    )
    const bloodTest: ExamRecord = {
      ...makeRecord('rec-blood', '血常规', '2026-02-01'),
      reportType: '血常规',
    }
    mockAppState.records = [bloodTest, ...newerMri, REC_HEAD, REC_SPINE]
    mockAppState.mriModels = [SHARED_MODEL]

    render(<Mri3dManageCard />)
    fireEvent.click(screen.getByRole('button', { name: /核磁 3D 模型/ }))
    fireEvent.click(screen.getByRole('button', { name: /预先关联记录/ }))

    // Unrelated blood test is excluded; older 2025-08 MRI records remain reachable via search
    expect(screen.queryByRole('button', { name: /血常规/ })).toBeNull()
    const searchInput = screen.getByLabelText('筛选核磁记录')
    fireEvent.change(searchInput, { target: { value: '2025-08' } })
    expect(screen.getByRole('button', { name: /2025-08 头颅增强核磁/ })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /2025-08 全脊柱增强核磁/ })).toBeInTheDocument()
  })

  it('supports multi-angle slice panel and clicking a 2D slice dispatches exact world coordinate for 3D focus', () => {
    const onClickSlicePoint = vi.fn()
    render(
      <SliceViewerPanel
        seriesList={SAMPLE_SCENE.series}
        multiAngleSeriesIds={['1202', '1002']}
        sliceDataMap={{ '1202': CORONAL_SERIES, '1002': AXIAL_SERIES }}
        sliceIndices={{ '1202': 1, '1002': 1 }}
        activeSeriesId="1202"
        activeSliceData={CORONAL_SERIES}
        sliceIndex={1}
        focusWorldPoint={[10, 15, 2]}
        loading={false}
        error={null}
        markers={SAMPLE_SCENE.markers ?? []}
        regions={SHARED_MODEL.regions}
        selectedRegionId={null}
        onSelectSeries={() => undefined}
        onChangeSliceIndex={() => undefined}
        onSelectRegion={() => undefined}
        onClickSlicePoint={onClickSlicePoint}
      />,
    )

    // Multi-angle mode shows both coronal and axial images side by side
    const imgs = screen.getAllByRole('img')
    expect(imgs.length).toBe(2)

    // Click center of the coronal viewport container -> unprojects to exact 3D world point
    const coronalContainer = imgs[0].parentElement as HTMLElement
    Object.defineProperty(coronalContainer, 'getBoundingClientRect', {
      value: () => ({ left: 0, top: 0, width: 100, height: 100, right: 100, bottom: 100 }),
    })
    fireEvent.click(coronalContainer, { clientX: 50, clientY: 50 })

    expect(onClickSlicePoint).toHaveBeenCalledTimes(1)
    const payload = onClickSlicePoint.mock.calls[0][0]
    expect(payload.series.id).toBe('1202')
    expect(payload.sliceIndex).toBe(1)
    expect(payload.worldPoint[0]).toBeCloseTo(25.25, 1)
    expect(payload.worldPoint[1]).toBeCloseTo(25.25, 1)
    expect(payload.worldPoint[2]).toBeCloseTo(2, 1)
  })

  it('falls back gracefully to 2D linked slices when WebGL is unavailable and displays clear error when scene asset fails', async () => {
    // 1. WebGL unavailable (jsdom canvas.getContext returns null) -> shows fallback banner + keeps 2D slices working
    const { unmount } = render(<Mri3dViewerModal model={SHARED_MODEL} onClose={() => undefined} />)
    await waitFor(() => {
      expect(screen.getByText(/WebGL/)).toBeInTheDocument()
    })
    const dialog = screen.getByRole('dialog', { name: /核磁 3D 模型查看器/ })
    expect(dialog.closest('.mri3d-modal-backdrop')?.parentElement).toBe(document.body)
    expect(screen.getByText('2025-08 头颅 + 全脊柱联合 3D 重建')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /单视图|双视图/ })).toBeNull()
    unmount()

    // 2. Scene load failure (e.g. offline / expired auth) -> renders clear error & retry button without crashing
    mockLoadSceneData.mockRejectedValueOnce(new Error('当前离线，无法拉取云端 3D 资源'))
    render(<Mri3dViewerModal model={SHARED_MODEL} onClose={() => undefined} />)
    await waitFor(() => {
      expect(screen.getByText(/当前离线，无法拉取云端 3D 资源/)).toBeInTheDocument()
    })
    expect(screen.getByRole('button', { name: /重试|重新加载/ })).toBeInTheDocument()
  })
})
