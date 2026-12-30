import { AlertTriangle, Download, Eye, EyeOff, Layers, RefreshCw, RotateCcw, X } from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { downloadBlob } from '../../services/backup'
import {
  loadModelBlob,
  loadModelSceneData,
  loadModelSlicePackForSeries,
  Mri3dLoadError,
  type LoadedMri3dScene,
} from '../../services/mri3dAssetStore'
import {
  DEFAULT_MRI3D_DISCLAIMER,
  findNearestSliceForWorldPoint,
  pickBestSeriesForViewDirection,
  selectMultiAngleSeries,
  slicePlaneNormal,
  sliceQuadCorners,
} from '../../services/mri3dProtocol'
import { recordDisplayTitle } from '../../services/recordDisplay'
import type { ExamRecord, Mri3dModel, Mri3dRegionSummary, Mri3dScope, Mri3dSeriesSummary, Mri3dSliceSeriesData } from '../../types'
import { APP_VERSION_LABEL } from '../../version'
import { isTopModal, registerModal, unregisterModal } from '../modalStack'
import { RegionExplanationPopover, type RegionPopoverAnchor } from './RegionPopover'
import { SliceViewerPanel, type SliceClickPayload } from './SliceViewerPanel'
import {
  Mri3dWebGLEngine,
  WebGLUnavailableError,
  type CameraViewInfo,
  type HoveredRegionInfo,
  type PickedWorldPoint,
  type ProjectedFocusPoint,
  type ProjectedMarker,
} from './webglEngine'
import './mri3d.css'

export interface Mri3dViewerModalProps {
  model: Mri3dModel
  currentRecord?: ExamRecord
  siblingRecords?: ExamRecord[]
  darkMode?: boolean
  onClose: () => void
  onOpenRecord?: (record: ExamRecord) => void
}

function scopeLabel(scope: Mri3dScope): string {
  if (scope === 'combined') return '头颅 + 脊柱联合模型'
  if (scope === 'head') return '头颅 3D 模型'
  if (scope === 'spine') return '脊柱 3D 模型'
  return '核磁 3D 模型'
}

export default function Mri3dViewerModal({
  model,
  currentRecord,
  siblingRecords = [],
  darkMode = false,
  onClose,
  onOpenRecord,
}: Mri3dViewerModalProps) {
  const [modalId] = useState(() => Symbol('mri3d-viewer'))
  const [sceneLoading, setSceneLoading] = useState(true)
  const [sceneError, setSceneError] = useState<{ code?: string; message: string } | null>(null)
  const [loadedScene, setLoadedScene] = useState<LoadedMri3dScene | null>(null)
  const [reloadToken, setReloadToken] = useState(0)

  const [webglError, setWebglError] = useState<string | null>(null)
  const [anatomyOpacity, setAnatomyOpacity] = useState(0.55)
  const [showHighlights, setShowHighlights] = useState(true)
  const [showSlicePlane, setShowSlicePlane] = useState(true)
  const [selectedRegionId, setSelectedRegionId] = useState<string | null>(null)
  const [hovered3dRegion, setHovered3dRegion] = useState<RegionPopoverAnchor | null>(null)
  const [pinned3dRegion, setPinned3dRegion] = useState<RegionPopoverAnchor | null>(null)
  const [enlargedSeriesId, setEnlargedSeriesId] = useState<string | null>(null)
  const [focusWorldPoint, setFocusWorldPoint] = useState<[number, number, number] | null>(null)
  const [projectedMarkers, setProjectedMarkers] = useState<ProjectedMarker[]>([])
  const [projectedFocus, setProjectedFocus] = useState<ProjectedFocusPoint[]>([])

  // Slice state (supports multi-angle simultaneous slices + single-series detail)
  const [activeSeriesId, setActiveSeriesId] = useState<string | null>(null)
  const [sliceIndices, setSliceIndices] = useState<Record<string, number>>({})
  const [slicePackCache, setSlicePackCache] = useState<Record<string, Mri3dSliceSeriesData>>({})
  const [sliceLoading, setSliceLoading] = useState(false)
  const [sliceError, setSliceError] = useState<string | null>(null)
  const [sliceRetryToken, setSliceRetryToken] = useState(0)
  const [downloadingGlb, setDownloadingGlb] = useState(false)
  const [glbError, setGlbError] = useState<string | null>(null)

  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const engineRef = useRef<Mri3dWebGLEngine | null>(null)
  const slicePackCacheRef = useRef<Record<string, Mri3dSliceSeriesData>>({})
  const multiAngleIdsRef = useRef<string[]>([])
  const activeSeriesIdRef = useRef<string | null>(null)

  useEffect(() => {
    slicePackCacheRef.current = slicePackCache
  }, [slicePackCache])

  useEffect(() => {
    activeSeriesIdRef.current = activeSeriesId
  }, [activeSeriesId])

  // Register on modalStack so Escape / back closes only this top modal (e.g. above OHIF)
  useEffect(() => {
    registerModal(modalId, onClose)
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && isTopModal(modalId)) onClose()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => {
      window.removeEventListener('keydown', onKeyDown)
      unregisterModal(modalId)
    }
  }, [modalId, onClose])

  // Load 3D scene (on-demand from local cache or cloud)
  useEffect(() => {
    const controller = new AbortController()
    void (async () => {
      await Promise.resolve()
      if (controller.signal.aborted) return
      setSceneLoading(true)
      setSceneError(null)
      setWebglError(null)
      setLoadedScene(null)
      setSlicePackCache({})
      setFocusWorldPoint(null)

      try {
        const scene = await loadModelSceneData(model, { signal: controller.signal })
        if (controller.signal.aborted) return
        setLoadedScene(scene)
        setSceneLoading(false)
        if (scene.bundle?.inlineSlices) {
          setSlicePackCache(scene.bundle.inlineSlices)
        }
        const seriesList = scene.bundle?.series ?? []
        if (seriesList.length > 0) {
          const initialIndices: Record<string, number> = {}
          for (const item of seriesList) {
            initialIndices[item.id] = item.defaultIndex ?? Math.floor(item.count / 2)
          }
          setSliceIndices(initialIndices)
          setActiveSeriesId(seriesList[0].id)
        } else {
          setSliceIndices({})
          setActiveSeriesId(null)
        }
      } catch (error: unknown) {
        if (controller.signal.aborted) return
        if (error instanceof Mri3dLoadError) {
          setSceneError({ code: error.code, message: error.message })
        } else {
          setSceneError({ message: error instanceof Error ? error.message : '3D 模型加载失败' })
        }
        setSceneLoading(false)
      }
    })()

    return () => controller.abort()
  }, [model, reloadToken])

  const seriesList: Mri3dSeriesSummary[] = useMemo(() => {
    return loadedScene?.bundle?.series ?? []
  }, [loadedScene])

  const multiAngleSeriesIds = useMemo(
    () => selectMultiAngleSeries(seriesList, activeSeriesId).map((item) => item.id),
    [seriesList, activeSeriesId],
  )

  useEffect(() => {
    multiAngleIdsRef.current = multiAngleSeriesIds
  }, [multiAngleSeriesIds])

  const regions: Mri3dRegionSummary[] = useMemo(() => model.regions ?? [], [model.regions])
  const markers = useMemo(() => loadedScene?.bundle?.markers ?? [], [loadedScene])

  // Sync all loaded multi-angle slice indices to a given 3D world coordinate
  const syncSlicesToWorldPoint = useCallback((worldPoint: [number, number, number], keepSeries?: { id: string; index: number }) => {
    const cache = slicePackCacheRef.current
    const entries = Object.entries(cache)
    if (entries.length === 0) return
    setSliceIndices((prev) => {
      const next = { ...prev }
      for (const [sid, data] of entries) {
        if (keepSeries && sid === keepSeries.id) {
          next[sid] = keepSeries.index
          continue
        }
        const nearest = findNearestSliceForWorldPoint(data, worldPoint)
        next[sid] = nearest.sliceIndex
      }
      return next
    })
  }, [])

  const handleSelectRegion = useCallback((regionId: string | null) => {
    setSelectedRegionId(regionId)
    if (!regionId) {
      engineRef.current?.setSelectedRegion(null, false)
      return
    }
    engineRef.current?.setSelectedRegion(regionId, true)
    const region = regions.find((item) => item.id === regionId)
    const marker = markers.find((item) => item.regionId === regionId)
    if (marker) {
      setFocusWorldPoint(marker.point)
      engineRef.current?.setFocusPoint(marker.point)
      syncSlicesToWorldPoint(marker.point)
    }
    if (region?.defaultSeriesId) {
      setActiveSeriesId(region.defaultSeriesId)
      if (typeof region.defaultSliceIndex === 'number' && region.defaultSliceIndex >= 0) {
        setSliceIndices((prev) => ({ ...prev, [region.defaultSeriesId!]: region.defaultSliceIndex! }))
      }
    }
  }, [markers, regions, syncSlicesToWorldPoint])

  const handlePickPoint = useCallback((hit: PickedWorldPoint) => {
    setFocusWorldPoint(hit.point)
    syncSlicesToWorldPoint(hit.point)
    if (hit.regionId && typeof hit.clientX === 'number' && typeof hit.clientY === 'number') {
      setPinned3dRegion({
        regionId: hit.regionId,
        x: hit.clientX,
        y: hit.clientY,
      })
    } else {
      setPinned3dRegion(null)
    }
  }, [syncSlicesToWorldPoint])

  const handleHover3dRegion = useCallback((info: HoveredRegionInfo | null) => {
    if (!info) {
      setHovered3dRegion(null)
      return
    }
    setHovered3dRegion({
      regionId: info.regionId,
      x: info.clientX,
      y: info.clientY,
    })
  }, [])

  const handleCameraChange = useCallback((info: CameraViewInfo) => {
    const cache = slicePackCacheRef.current
    const preferredIds = multiAngleIdsRef.current.length > 0 ? multiAngleIdsRef.current : Object.keys(cache)
    const candidates = preferredIds
      .map((id) => cache[id])
      .filter((item): item is Mri3dSliceSeriesData => Boolean(item))
    if (candidates.length < 2) return
    const best = pickBestSeriesForViewDirection(candidates, info.viewDirection)
    if (best && best.seriesId !== activeSeriesIdRef.current) {
      setActiveSeriesId(best.seriesId)
    }
  }, [])

  const handleClickSlicePoint = useCallback((payload: SliceClickPayload) => {
    setFocusWorldPoint(payload.worldPoint)
    setActiveSeriesId(payload.series.id)
    syncSlicesToWorldPoint(payload.worldPoint, { id: payload.series.id, index: payload.sliceIndex })
    engineRef.current?.focusWorldPoint(payload.worldPoint, slicePlaneNormal(payload.series))
  }, [syncSlicesToWorldPoint])

  const engineCallbacksRef = useRef({
    handleSelectRegion,
    handleHover3dRegion,
    handlePickPoint,
    handleCameraChange,
  })
  const initialDarkModeRef = useRef(darkMode)
  useEffect(() => {
    engineCallbacksRef.current = {
      handleSelectRegion,
      handleHover3dRegion,
      handlePickPoint,
      handleCameraChange,
    }
    initialDarkModeRef.current = darkMode
  }, [handleSelectRegion, handleHover3dRegion, handlePickPoint, handleCameraChange, darkMode])

  // Initialize / dispose WebGL engine once scene meshes are decoded
  useEffect(() => {
    if (!loadedScene || !canvasRef.current) return
    let engine: Mri3dWebGLEngine | null = null
    try {
      engine = new Mri3dWebGLEngine({
        canvas: canvasRef.current,
        meshes: loadedScene.meshes,
        traces: loadedScene.bundle?.traces,
        markers: loadedScene.bundle?.markers,
        defaultViews: loadedScene.bundle?.defaultViews,
        darkMode: initialDarkModeRef.current,
        onSelectRegion: (regionId) => engineCallbacksRef.current.handleSelectRegion(regionId),
        onHoverRegion: (info) => engineCallbacksRef.current.handleHover3dRegion(info),
        onPickPoint: (hit) => engineCallbacksRef.current.handlePickPoint(hit),
        onCameraChange: (info) => engineCallbacksRef.current.handleCameraChange(info),
        onMarkersProjected: setProjectedMarkers,
        onFocusProjected: setProjectedFocus,
      })
      engineRef.current = engine
      queueMicrotask(() => setWebglError(null))
    } catch (error) {
      const msg = error instanceof WebGLUnavailableError
        ? error.message
        : 'WebGL 3D 渲染初始化失败，已切换至原片切片与区域说明查看模式'
      queueMicrotask(() => setWebglError(msg))
    }
    return () => {
      engine?.dispose()
      if (engineRef.current === engine) {
        engineRef.current = null
      }
    }
  }, [loadedScene])

  // Sync interactive controls to engine
  useEffect(() => { engineRef.current?.setAnatomyOpacity(anatomyOpacity) }, [anatomyOpacity])
  useEffect(() => { engineRef.current?.setShowHighlights(showHighlights) }, [showHighlights])
  useEffect(() => { engineRef.current?.setShowSlicePlane(showSlicePlane) }, [showSlicePlane])
  useEffect(() => { engineRef.current?.setDarkMode(darkMode) }, [darkMode])
  useEffect(() => { engineRef.current?.setSelectedRegion(selectedRegionId, false) }, [selectedRegionId])

  // On-demand fetch of active slice pack AND background preload of multi-angle packs
  useEffect(() => {
    const idsToLoad = new Set<string>()
    if (activeSeriesId && !slicePackCacheRef.current[activeSeriesId]) idsToLoad.add(activeSeriesId)
    for (const sid of multiAngleSeriesIds) {
      if (!slicePackCacheRef.current[sid]) idsToLoad.add(sid)
    }
    if (idsToLoad.size === 0) return
    const controller = new AbortController()
    const needActive = Boolean(activeSeriesId && idsToLoad.has(activeSeriesId))

    // Deduplicate by asset sha256 so one pack covering multiple series is fetched once
    const seenSha = new Set<string>()
    const fetchSeriesIds: string[] = []
    const slicePacks = model.assets.slicePacks ?? []
    for (const sid of idsToLoad) {
      const ref = slicePacks.find((pack) => pack.seriesIds?.includes(sid)) ?? (slicePacks.length === 1 ? slicePacks[0] : undefined)
      const key = ref?.sha256 ?? sid
      if (seenSha.has(key)) continue
      seenSha.add(key)
      fetchSeriesIds.push(sid)
    }

    void (async () => {
      await Promise.resolve()
      if (controller.signal.aborted) return
      if (needActive) {
        setSliceLoading(true)
        setSliceError(null)
      }
      const results = await Promise.allSettled(
        fetchSeriesIds.map((sid) => loadModelSlicePackForSeries(model, sid, { signal: controller.signal })),
      )
      if (controller.signal.aborted) return
      const merged: Record<string, Mri3dSliceSeriesData> = {}
      let activeFailedMessage: string | null = null
      results.forEach((res, idx) => {
        if (res.status === 'fulfilled' && res.value?.pack?.series) {
          Object.assign(merged, res.value.pack.series)
        } else if (res.status === 'rejected' && fetchSeriesIds[idx] === activeSeriesId) {
          activeFailedMessage = res.reason instanceof Error ? res.reason.message : '切片包加载失败，可继续查看 3D 模型'
        }
      })
      if (Object.keys(merged).length > 0) {
        setSlicePackCache((prev) => ({ ...prev, ...merged }))
      }
      if (needActive) {
        if (activeFailedMessage) {
          setSliceError(activeFailedMessage)
        } else if (activeSeriesId && !merged[activeSeriesId] && !slicePackCacheRef.current[activeSeriesId]) {
          setSliceError('当前序列暂未包含原片切片包，3D 模型仍可正常查看')
        }
        setSliceLoading(false)
      }
    })()

    return () => controller.abort()
  }, [activeSeriesId, multiAngleSeriesIds, model, sliceRetryToken])

  const activeSliceData = activeSeriesId ? slicePackCache[activeSeriesId] ?? null : null
  const activeSliceIndex = activeSeriesId
    ? (sliceIndices[activeSeriesId] ?? seriesList.find((s) => s.id === activeSeriesId)?.defaultIndex ?? 0)
    : 0

  const handleSelectSeries = (nextSeriesId: string) => {
    setActiveSeriesId(nextSeriesId)
    setSliceIndices((prev) => {
      if (prev[nextSeriesId] !== undefined) return prev
      const meta = seriesList.find((item) => item.id === nextSeriesId)
      const cached = slicePackCache[nextSeriesId]
      const total = cached?.frames.length ?? meta?.count ?? 1
      const nextIdx = meta?.defaultIndex ?? Math.floor(total / 2)
      return { ...prev, [nextSeriesId]: Math.max(0, Math.min(total - 1, nextIdx)) }
    })
  }

  const handleChangeSliceIndex = (nextIndex: number, targetSeriesId?: string) => {
    const sid = targetSeriesId ?? activeSeriesId
    if (!sid) return
    setSliceIndices((prev) => ({ ...prev, [sid]: nextIndex }))
  }

  const handleSliceFrameLoaded = useCallback((payload: {
    image: HTMLImageElement
    versionKey: string
    series: Mri3dSliceSeriesData
    sliceIndex: number
  }) => {
    if (!engineRef.current) return
    const corners = sliceQuadCorners(payload.series, payload.sliceIndex)
    engineRef.current.setSlicePlane({
      corners,
      image: payload.image,
      versionKey: payload.versionKey,
    })
  }, [])

  const handleDownloadGlb = async () => {
    const glbRef = model.assets.glb
    if (!glbRef) return
    setDownloadingGlb(true)
    setGlbError(null)
    try {
      const { bytes } = await loadModelBlob(glbRef)
      const blob = new Blob([bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer], {
        type: 'model/gltf-binary',
      })
      await downloadBlob(blob, glbRef.name || `${model.title}.glb`)
    } catch (error) {
      setGlbError(error instanceof Error ? error.message : '下载 GLB 文件失败')
    } finally {
      setDownloadingGlb(false)
    }
  }

  const otherLinkedRecords = siblingRecords.filter((rec) => rec.id !== currentRecord?.id)

  const content = (
    <div className="mri3d-modal-backdrop" role="presentation" onClick={(event) => {
      if (event.target === event.currentTarget) onClose()
    }}>
      <section
        className="mri3d-modal-shell"
        role="dialog"
        aria-modal="true"
        aria-label={`核磁 3D 模型查看器：${model.title}`}
      >
        <header className="mri3d-modal-header">
          <div className="mri3d-header-title">
            <div className="mri3d-title-row">
              <h2>{model.title}</h2>
              <span className="mri3d-badge">{scopeLabel(model.scope)}</span>
              {model.studyDate && <span className="mri3d-date tabular-nums">{model.studyDate}</span>}
            </div>
            {otherLinkedRecords.length > 0 && (
              <div className="mri3d-shared-bar">
                <span>同轮共享影像：</span>
                {otherLinkedRecords.map((rec) => (
                  <button
                    key={rec.id}
                    type="button"
                    className="mri3d-shared-link"
                    onClick={() => {
                      onClose()
                      onOpenRecord?.(rec)
                    }}
                  >
                    {rec.sampleDate ? `${rec.sampleDate} ` : ''}{recordDisplayTitle(rec)}
                  </button>
                ))}
              </div>
            )}
          </div>
          <div className="mri3d-header-actions">
            {model.assets.glb && (
              <button
                type="button"
                className="button secondary small"
                disabled={downloadingGlb}
                onClick={() => void handleDownloadGlb()}
                title="下载通用 GLB 3D 模型文件"
              >
                <Download aria-hidden="true" />
                {downloadingGlb ? '准备中…' : '导出 GLB'}
              </button>
            )}
            <button type="button" className="icon-button tonal" aria-label="关闭 3D 查看器" onClick={onClose}>
              <X aria-hidden="true" />
            </button>
          </div>
        </header>

        {glbError && <p className="mri3d-inline-alert" role="alert">{glbError}</p>}

        <div className="mri3d-toolbar" role="toolbar" aria-label="3D 视图控制">
          <button
            type="button"
            className={`mri3d-tool-btn${showHighlights ? ' active' : ''}`}
            aria-pressed={showHighlights}
            onClick={() => setShowHighlights((value) => !value)}
          >
            {showHighlights ? <Eye aria-hidden="true" /> : <EyeOff aria-hidden="true" />}
            <span>重点区域</span>
          </button>

          <button
            type="button"
            className={`mri3d-tool-btn${showSlicePlane ? ' active' : ''}`}
            aria-pressed={showSlicePlane}
            onClick={() => setShowSlicePlane((value) => !value)}
          >
            <Layers aria-hidden="true" />
            <span>3D 切片面</span>
          </button>

          <label className="mri3d-opacity-control">
            <span>解剖透明度</span>
            <input
              type="range"
              aria-label="解剖透明度"
              min={10}
              max={100}
              value={Math.round(anatomyOpacity * 100)}
              onChange={(event) => setAnatomyOpacity(Number(event.target.value) / 100)}
            />
            <span className="tabular-nums">{Math.round(anatomyOpacity * 100)}%</span>
          </label>

          <button
            type="button"
            className="mri3d-tool-btn"
            onClick={() => {
              setSelectedRegionId(null)
              setFocusWorldPoint(null)
              setHovered3dRegion(null)
              setPinned3dRegion(null)
              engineRef.current?.resetCameras()
            }}
          >
            <RotateCcw aria-hidden="true" />
            <span>重置</span>
          </button>
        </div>

        <div className="mri3d-workspace">
          <div className="mri3d-viewport-stage">
            {sceneLoading && (
              <div className="mri3d-stage-overlay" role="status">
                <span className="spinner" aria-hidden="true" />
                <p>正在加载 3D 模型场景…</p>
              </div>
            )}

            {!sceneLoading && sceneError && (
              <div className="mri3d-stage-overlay error" role="alert">
                <AlertTriangle aria-hidden="true" />
                <strong>3D 模型暂无法加载</strong>
                <p>{sceneError.message}</p>
                {sceneError.code !== 'corrupt' && sceneError.code !== 'unsupported' && (
                  <button
                    type="button"
                    className="button primary small"
                    onClick={() => setReloadToken((token) => token + 1)}
                  >
                    <RefreshCw aria-hidden="true" /> 重新加载
                  </button>
                )}
              </div>
            )}

            {!sceneLoading && !sceneError && webglError && (
              <div className="mri3d-stage-overlay fallback" role="status">
                <AlertTriangle aria-hidden="true" />
                <strong>已降级为原片与结构说明模式</strong>
                <p>{webglError}</p>
                <p className="muted-text">您仍可在右侧浏览原片切片与区域列表，或下载 GLB 文件使用外部 3D 工具查看。</p>
              </div>
            )}

            <canvas
              ref={canvasRef}
              className={`mri3d-canvas${sceneLoading || sceneError || webglError ? ' hidden' : ''}`}
              aria-label="可交互 3D 核磁模型画布，左/右键旋转、中键拖动、滚轮缩放，平板支持单指旋转与双指缩放拖动"
            />

            {!sceneLoading && !sceneError && !webglError && projectedFocus.filter((p) => p.visible).map((pt) => (
              <span
                key={`focus-${pt.viewport}`}
                className="mri3d-focus-reticle"
                style={{ left: `${pt.x}px`, top: `${pt.y}px` }}
                aria-hidden="true"
              />
            ))}

            {!sceneLoading && !sceneError && !webglError && projectedMarkers.filter((m) => m.visible).map((marker) => {
              const active = marker.regionId === selectedRegionId
              return (
                <button
                  key={marker.id}
                  type="button"
                  className={`mri3d-marker-pin${active ? ' active' : ''}`}
                  style={{
                    left: `${marker.x}px`,
                    top: `${marker.y}px`,
                    '--pin-color': marker.color,
                  } as React.CSSProperties}
                  onMouseEnter={(event) => {
                    const rect = event.currentTarget.getBoundingClientRect()
                    setHovered3dRegion({
                      regionId: marker.regionId,
                      x: rect.right,
                      y: rect.top + rect.height / 2,
                      fallbackCode: marker.code,
                      fallbackLabel: marker.label,
                      fallbackColor: marker.color,
                    })
                  }}
                  onMouseLeave={() => setHovered3dRegion(null)}
                  onFocus={(event) => {
                    const rect = event.currentTarget.getBoundingClientRect()
                    setHovered3dRegion({
                      regionId: marker.regionId,
                      x: rect.right,
                      y: rect.top + rect.height / 2,
                      fallbackCode: marker.code,
                      fallbackLabel: marker.label,
                      fallbackColor: marker.color,
                    })
                  }}
                  onBlur={() => setHovered3dRegion(null)}
                  onClick={(event) => {
                    const rect = event.currentTarget.getBoundingClientRect()
                    if (active && pinned3dRegion?.regionId === marker.regionId) {
                      handleSelectRegion(null)
                      setPinned3dRegion(null)
                    } else {
                      handleSelectRegion(marker.regionId)
                      setPinned3dRegion({
                        regionId: marker.regionId,
                        x: rect.right,
                        y: rect.top + rect.height / 2,
                        fallbackCode: marker.code,
                        fallbackLabel: marker.label,
                        fallbackColor: marker.color,
                      })
                    }
                  }}
                >
                  <span className="mri3d-marker-dot" />
                  <span>{marker.code || marker.label}</span>
                </button>
              )
            })}
          </div>

          <aside className="mri3d-sidebar">
            <SliceViewerPanel
              seriesList={seriesList}
              multiAngleSeriesIds={multiAngleSeriesIds}
              sliceDataMap={slicePackCache}
              sliceIndices={sliceIndices}
              activeSeriesId={activeSeriesId}
              activeSliceData={activeSliceData}
              sliceIndex={activeSliceIndex}
              focusWorldPoint={focusWorldPoint}
              loading={sliceLoading}
              error={sliceError}
              markers={markers}
              regions={regions}
              selectedRegionId={selectedRegionId}
              enlargedSeriesId={enlargedSeriesId}
              onEnlargedSeriesChange={(nextId) => {
                if (nextId) {
                  setHovered3dRegion(null)
                  setPinned3dRegion(null)
                }
                setEnlargedSeriesId(nextId)
              }}
              onSelectSeries={handleSelectSeries}
              onChangeSliceIndex={handleChangeSliceIndex}
              onSelectRegion={(regionId) => handleSelectRegion(regionId)}
              onClickSlicePoint={handleClickSlicePoint}
              onRetry={() => setSliceRetryToken((token) => token + 1)}
              onFrameLoaded={handleSliceFrameLoaded}
            />

            {regions.length > 0 && (
              <section className="mri3d-regions-section" aria-label="关注区域与部位列表">
                <h3>区域定位 <small className="tabular-nums">{regions.length} 处</small></h3>
                <div className="mri3d-region-list">
                  {regions.map((region) => {
                    const active = region.id === selectedRegionId
                    return (
                      <button
                        key={region.id}
                        type="button"
                        className={`mri3d-region-card${active ? ' active' : ''}`}
                        aria-pressed={active}
                        onClick={() => handleSelectRegion(active ? null : region.id)}
                      >
                        <span className="mri3d-region-swatch" style={{ backgroundColor: region.color }} />
                        <span className="mri3d-region-body">
                          <strong>
                            {region.code && <span className="mri3d-region-code">{region.code}</span>}
                            {region.label}
                          </strong>
                          {region.note && <small>{region.note}</small>}
                          {region.defaultSliceIndex !== undefined && (
                            <span className="mri3d-region-meta tabular-nums">
                              <span>参考第 {region.defaultSliceIndex + 1} 层</span>
                            </span>
                          )}
                        </span>
                      </button>
                    )
                  })}
                </div>
              </section>
            )}
          </aside>
        </div>

        <footer className="mri3d-disclaimer-bar">
          <span>{model.disclaimer || DEFAULT_MRI3D_DISCLAIMER}</span>
          <span className="mri3d-gesture-hint">左/右键旋转 · 中键拖动 · 滚轮缩放 · 悬停或点击重点区域查看解释 · {APP_VERSION_LABEL}</span>
        </footer>
      </section>

      {!enlargedSeriesId && (
        <RegionExplanationPopover
          anchor={
            hovered3dRegion
              ? (pinned3dRegion && pinned3dRegion.regionId === hovered3dRegion.regionId ? pinned3dRegion : hovered3dRegion)
              : pinned3dRegion
          }
          pinned={Boolean(
            pinned3dRegion && (!hovered3dRegion || hovered3dRegion.regionId === pinned3dRegion.regionId),
          )}
          regions={regions}
          markers={markers}
          seriesList={seriesList}
          onClose={() => setPinned3dRegion(null)}
          onOpenReferenceSlice={(targetSeriesId, targetSliceIndex) => {
            setPinned3dRegion(null)
            setHovered3dRegion(null)
            handleSelectSeries(targetSeriesId)
            if (typeof targetSliceIndex === 'number' && targetSliceIndex >= 0) {
              handleChangeSliceIndex(targetSliceIndex, targetSeriesId)
            }
            setEnlargedSeriesId(targetSeriesId)
          }}
          referenceActionLabel="放大参考层"
        />
      )}
    </div>
  )

  return typeof document !== 'undefined' ? createPortal(content, document.body) : content
}
