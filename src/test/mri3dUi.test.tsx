import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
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

  it('exposes linked 3D models to OHIF study list without floating trigger button and embeds 3D pane into dropped viewport', async () => {
    mockAppState.mriModels = [SHARED_MODEL]
    mockLoadSceneData.mockResolvedValue({
      mode: 'scene',
      bundle: SAMPLE_SCENE,
      meshes: decodeSceneMeshes(SAMPLE_SCENE),
      fromCache: false,
    })

    // Record without linked model -> zero floating 3D button in OHIF
    const { unmount } = render(<OhifViewer images={SAMPLE_DICOM} recordId="rec-plain" onClose={() => undefined} />)
    expect(screen.queryByRole('button', { name: /3D 模型/ })).toBeNull()
    unmount()

    // Record with linked model -> still no floating bottom-right button; model is pushed to OHIF via MessageChannel
    render(<OhifViewer images={SAMPLE_DICOM} recordId="rec-head" onClose={() => undefined} />)
    expect(screen.queryByRole('button', { name: /3D 模型/ })).toBeNull()

    const iframe = document.querySelector<HTMLIFrameElement>('iframe[title="OHIF DICOM 阅片器"]')
    expect(iframe).not.toBeNull()
    const iframeDoc = iframe!.contentDocument!
    if (!iframeDoc.body) {
      iframeDoc.open()
      iframeDoc.write('<!doctype html><html><body></body></html>')
      iframeDoc.close()
    }
    const vpDiv = iframeDoc.createElement('div')
    vpDiv.setAttribute('data-viewport-id', 'carejournal-viewport-1')
    iframeDoc.body.appendChild(vpDiv)

    const received: unknown[] = []
    const channel = new MessageChannel()
    channel.port1.onmessage = (event) => received.push(event.data)

    window.dispatchEvent(new MessageEvent('message', {
      data: { type: 'carejournal-ohif:ready' },
      origin: window.location.origin,
      source: iframe!.contentWindow,
      ports: [channel.port2],
    }))

    await waitFor(() => {
      const connectMsg = received.find((item) => (item as { type?: string })?.type === 'connect') as
        | { type: string; mriModels?: Array<{ id: string; title: string }> }
        | undefined
      expect(connectMsg?.mriModels).toHaveLength(1)
      expect(connectMsg?.mriModels?.[0]?.id).toBe(SHARED_MODEL.id)
    })

    // Simulate dropping the 3D model card from OHIF's left list onto viewport 'carejournal-viewport-1'
    channel.port1.postMessage({
      type: 'mri3d-assign',
      viewportId: 'carejournal-viewport-1',
      modelId: SHARED_MODEL.id,
    })

    await waitFor(() => {
      const pane = vpDiv.querySelector('.cj-mri3d-pane')
      expect(pane).not.toBeNull()
      expect(pane?.getAttribute('aria-label')).toContain(SHARED_MODEL.title)
      const hud = pane?.querySelector('.cj-mri3d-hud')
      expect(hud?.querySelector('.cj-mri3d-hud-title')).toBeNull()
      expect(hud?.querySelector('.cj-mri3d-hud-date')?.textContent).toBe(SHARED_MODEL.studyDate)
      expect(hud?.querySelector('input[type="range"][aria-label="解剖组织透明度"]')).not.toBeNull()
      expect(hud?.querySelector('button[aria-label="重置 3D 视角"]')).toBeNull()
      expect(hud?.querySelector('button[aria-label="关闭此视窗的 3D 模型"]')).toBeNull()
      expect(hud?.textContent).not.toContain('全屏')
      expect(hud?.textContent).not.toContain('重点')
    })

    // Replacing the viewport with a normal 2D series clears the embedded 3D pane
    channel.port1.postMessage({
      type: 'mri3d-clear',
      viewportId: 'carejournal-viewport-1',
    })

    await waitFor(() => {
      expect(vpDiv.querySelector('.cj-mri3d-pane')).toBeNull()
    })

    channel.port1.close()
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

  it('enlarges any multi-angle slice into a zoomable lightbox with angle switching, slice scrubbing, and Escape isolation', async () => {
    const onCloseModal = vi.fn()
    render(<Mri3dViewerModal model={SHARED_MODEL} onClose={onCloseModal} />)

    await waitFor(() => {
      expect(screen.getByRole('button', { name: '放大查看冠状位' })).toBeInTheDocument()
    })

    // Click expand button on coronal tile -> opens enlarged lightbox dialog
    fireEvent.click(screen.getByRole('button', { name: '放大查看冠状位' }))
    const lightbox = screen.getByRole('dialog', { name: /放大查看原片切片：头颅 · 冠状位/ })
    expect(lightbox).toBeInTheDocument()
    expect(screen.getByText('100%')).toBeInTheDocument()

    // Zoom in / out / reset buttons work like ImagePreview
    fireEvent.click(screen.getByRole('button', { name: '放大切片' }))
    expect(screen.getByText('150%')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '恢复原始缩放' }))
    expect(screen.getByText('100%')).toBeInTheDocument()

    // Switch angle directly inside lightbox
    fireEvent.click(screen.getByRole('tab', { name: /轴位/ }))
    const axialLightbox = screen.getByRole('dialog', { name: /放大查看原片切片：头颅 · 横断位/ })
    expect(axialLightbox).toBeInTheDocument()

    // Scrub slices with keyboard arrow right -> updates both lightbox and synced sidebar counter to 3/3
    fireEvent.keyDown(window, { key: 'ArrowRight' })
    expect(within(axialLightbox).getByText('3/3')).toBeInTheDocument()

    // Pressing Escape closes ONLY the enlarged slice lightbox, keeping parent 3D viewer open
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(screen.queryByRole('dialog', { name: /放大查看原片切片/ })).toBeNull()
    expect(onCloseModal).not.toHaveBeenCalled()
    expect(screen.getByRole('dialog', { name: /核磁 3D 模型查看器/ })).toBeInTheDocument()
  })

  it('shows region explanation popover on hover and pins it on click for highlighted contours and markers', () => {
    const notedRegions = [
      {
        ...SHARED_MODEL.regions[0],
        note: '左小脑半球点状异常信号，供随访位置对照。',
      },
    ]
    const coronalWithContour: Mri3dSliceSeriesData = {
      ...CORONAL_SERIES,
      projections: [
        {
          regionId: 'region-a',
          code: 'A',
          label: '重点区域 A',
          color: '#ff8275',
          x: 20,
          y: 20,
          sliceIndex: 1,
          contour: [[10, 10], [30, 10], [30, 30], [10, 30]],
        },
      ],
    }
    const onSelectRegion = vi.fn()

    const { container } = render(
      <SliceViewerPanel
        seriesList={SAMPLE_SCENE.series}
        multiAngleSeriesIds={['1202', '1002']}
        sliceDataMap={{ '1202': coronalWithContour, '1002': AXIAL_SERIES }}
        sliceIndices={{ '1202': 1, '1002': 1 }}
        activeSeriesId="1202"
        activeSliceData={coronalWithContour}
        sliceIndex={1}
        focusWorldPoint={null}
        loading={false}
        error={null}
        markers={SAMPLE_SCENE.markers ?? []}
        regions={notedRegions}
        selectedRegionId={null}
        onSelectSeries={() => undefined}
        onChangeSliceIndex={() => undefined}
        onSelectRegion={onSelectRegion}
      />,
    )

    const contour = container.querySelector('polygon[data-region-id="region-a"]') as SVGElement
    expect(contour).not.toBeNull()

    // Hovering the contour shows explanation tooltip immediately
    fireEvent.mouseEnter(contour, { clientX: 120, clientY: 140 })
    const tooltip = screen.getByRole('tooltip', { name: '重点区域说明：重点区域 A' })
    expect(tooltip).toHaveTextContent('左小脑半球点状异常信号，供随访位置对照。')
    expect(tooltip).toHaveTextContent('参考：头颅 · 冠状位 第 2 层')

    // Leaving clears hover tooltip
    fireEvent.mouseLeave(contour)
    expect(screen.queryByRole('tooltip', { name: /重点区域说明/ })).toBeNull()

    // Clicking the contour selects region and pins explanation card with close button
    fireEvent.click(contour, { clientX: 120, clientY: 140 })
    expect(onSelectRegion).toHaveBeenCalledWith('region-a')
    const pinned = screen.getByRole('region', { name: '重点区域说明：重点区域 A' })
    expect(pinned).toHaveTextContent('左小脑半球点状异常信号，供随访位置对照。')

    fireEvent.click(screen.getByRole('button', { name: '关闭区域说明' }))
    expect(screen.queryByRole('region', { name: /重点区域说明/ })).toBeNull()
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

  it('syncs compatible 2D OHIF stack viewports on 3D point click and camera rotation', async () => {
    const fs = await import('node:fs')
    const path = await import('node:path')
    const vm = await import('node:vm')
    const bridgeCode = fs.readFileSync(path.resolve(process.cwd(), 'scripts/ohif/bridge.js'), 'utf8')

    type MockVp = {
      id: string
      currentIdx: number
      imageIds: string[]
      getImageIds: () => string[]
      getCurrentImageIdIndex: () => number
      setImageIdIndex: (idx: number) => Promise<void>
    }
    const makeStack = (
      id: string,
      seriesUid: string,
      seriesNumber: number,
      iop: number[],
      positions: number[][],
    ) => {
      const imageIds = positions.map((_, i) => `wadouri:${id}-${i}`)
      const vp: MockVp = {
        id,
        currentIdx: 0,
        imageIds,
        getImageIds: () => imageIds,
        getCurrentImageIdIndex: () => vp.currentIdx,
        setImageIdIndex: vi.fn(async (idx: number) => {
          vp.currentIdx = idx
        }),
      }
      const displaySet = {
        displaySetInstanceUID: `ds-${id}`,
        SeriesInstanceUID: seriesUid,
        StudyInstanceUID: `study-${id}`,
        SeriesNumber: seriesNumber,
        instances: positions.map((ipp, i) => ({
          imageId: imageIds[i],
          ImagePositionPatient: ipp,
          ImageOrientationPatient: iop,
          Rows: 256,
          Columns: 256,
          PixelSpacing: [1, 1],
        })),
      }
      return { vp, displaySet }
    }

    // Axial stack (LPS Z-up: Z from -60 to +60 in 11 slices, centered around 0)
    const axial = makeStack(
      'vp-axial',
      'ser-axial',
      1002,
      [1, 0, 0, 0, 1, 0],
      Array.from({ length: 11 }, (_, i) => [-128, -128, -60 + i * 12]),
    )
    // Sagittal stack (normal along X: X from -50 to +50 in 11 slices)
    const sag = makeStack(
      'vp-sag',
      'ser-sag',
      1102,
      [0, 1, 0, 0, 0, -1],
      Array.from({ length: 11 }, (_, i) => [-50 + i * 10, -128, 128]),
    )
    // Cross-date Axial stack with shifted scanner table origin (Z from 400 to 520)
    const shiftedAxial = makeStack(
      'vp-axial-prev',
      'ser-axial-prev',
      2002,
      [1, 0, 0, 0, 1, 0],
      Array.from({ length: 11 }, (_, i) => [-128, -128, 400 + i * 12]),
    )
    // Spine stack (must be skipped when syncing a head-only 3D model)
    const spine = makeStack(
      'vp-spine',
      'ser-spine',
      3001,
      [0, 1, 0, 0, 0, -1],
      Array.from({ length: 11 }, (_, i) => [-50 + i * 10, -128, 128]),
    )

    const stacks = [axial, sag, shiftedAxial, spine]
    const viewportMap = new Map(stacks.map((s) => [s.vp.id, s.vp]))
    const displaySetMap = new Map(stacks.map((s) => [s.displaySet.displaySetInstanceUID, s.displaySet]))
    const gridViewports = new Map(
      stacks.map((s) => [s.vp.id, { displaySetInstanceUIDs: [s.displaySet.displaySetInstanceUID] }]),
    )
    gridViewports.set('vp-3d', { displaySetInstanceUIDs: [] })

    let postedPort: MessagePort | null = null
    const sandbox: Record<string, unknown> = {
      console,
      Math,
      Map,
      Set,
      Promise,
      Array,
      Number,
      String,
      Object,
      Date,
      URL,
      URLSearchParams,
      performance: { now: () => 0 },
      requestAnimationFrame: (fn: () => void) => fn(),
      setTimeout,
      clearTimeout,
      parent: {
        postMessage: (_msg: unknown, _origin: string, transfer?: MessagePort[]) => {
          postedPort = transfer?.[0] ?? null
        },
      },
      location: { href: 'http://localhost/ohif/', origin: 'http://localhost', search: '' },
      document: { addEventListener: () => undefined, querySelector: () => null, querySelectorAll: () => [] },
      matchMedia: () => ({ matches: false }),
      addEventListener: () => undefined,
      MessageChannel,
    }
    sandbox.window = sandbox
    sandbox.self = sandbox
    vm.runInNewContext(bridgeCode, sandbox)

    const bridge = sandbox.CareJournalOhif as {
      connect: (importFiles: () => Promise<void>) => void
      routeReady: (s: unknown) => void
      registerDatasetExam: (studyUid: string, seriesUid: string, examId: string) => void
      syncViewportsTo3dPoint: (p: unknown) => void
      syncViewportsTo3dCamera: (p: unknown) => void
    }
    bridge.connect(async () => undefined)
    // Push exam catalog over MessageChannel so head-vs-spine anatomical compatibility is active
    expect(postedPort).not.toBeNull()
    postedPort!.postMessage({
      type: 'connect',
      total: 0,
      concurrency: 1,
      examId: 'exam-head-1',
      catalog: [
        { id: 'exam-head-1', date: '2025-08-20', bodyRegion: '头颅', title: '头颅增强', active: true },
        { id: 'exam-head-2', date: '2025-06-15', bodyRegion: '头颅', title: '头颅复查', active: false },
        { id: 'exam-spine-1', date: '2025-08-20', bodyRegion: '脊柱', title: '全脊柱增强', active: false },
      ],
    })
    await new Promise((r) => setTimeout(r, 20))
    bridge.routeReady({
      cornerstoneViewportService: {
        getCornerstoneViewport: (id: string) => viewportMap.get(id) ?? null,
      },
      viewportGridService: {
        getState: () => ({ viewports: gridViewports }),
      },
      displaySetService: {
        getDisplaySetByUID: (uid: string) => displaySetMap.get(uid) ?? null,
      },
    })

    bridge.registerDatasetExam('study-vp-axial', 'ser-axial', 'exam-head-1')
    bridge.registerDatasetExam('study-vp-sag', 'ser-sag', 'exam-head-1')
    bridge.registerDatasetExam('study-vp-axial-prev', 'ser-axial-prev', 'exam-head-2')
    bridge.registerDatasetExam('study-vp-spine', 'ser-spine', 'exam-spine-1')

    const bounds = { min: [-50, -60, -60], max: [50, 60, 60] }
    // Click 3D point in Y-up space: x = +30 (Sagittal slice 8), y = +36 (Axial Z=+36 -> slice 8)
    bridge.syncViewportsTo3dPoint({
      sourceViewportId: 'vp-3d',
      modelScope: 'head',
      point: [30, 36, 0],
      bounds,
    })

    expect(axial.vp.currentIdx).toBe(8)
    expect(sag.vp.currentIdx).toBe(8)
    // Shifted cross-date axial falls back to relative position inside bounds: (36 - -60)/120 = 0.8 -> slice 8
    expect(shiftedAxial.vp.currentIdx).toBe(8)
    // Anatomically incompatible spine viewport stays untouched at 0
    expect(spine.vp.currentIdx).toBe(0)

    // Exact series match via marker click overrides geometry
    bridge.syncViewportsTo3dPoint({
      sourceViewportId: 'vp-3d',
      modelScope: 'head',
      point: [0, 0, 0],
      bounds,
      preferDefaultSeries: true,
      defaultSeriesId: '1002',
      defaultSliceIndex: 3,
    })
    expect(axial.vp.currentIdx).toBe(3)

    // Rotate 3D camera looking from +Y downward (viewDirection = [0, -1, 0], eyeDir = [0, 1, 0]) -> axial moves near top
    bridge.syncViewportsTo3dCamera({
      sourceViewportId: 'vp-3d',
      modelScope: 'head',
      viewDirection: [0, -1, 0],
      bounds,
    })
    expect(axial.vp.currentIdx).toBeGreaterThanOrEqual(9)
    expect(sag.vp.currentIdx).toBe(5)
    expect(spine.vp.currentIdx).toBe(0)

    postedPort!.close()
  })
})
