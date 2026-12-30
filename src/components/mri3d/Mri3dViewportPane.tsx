import { AlertTriangle, RefreshCw } from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  loadModelSceneData,
  Mri3dLoadError,
  type LoadedMri3dScene,
} from '../../services/mri3dAssetStore'
import { computeSceneBounds, type SceneBounds } from '../../services/mri3dProtocol'
import type { Mri3dModel, Mri3dRegionSummary, Mri3dSeriesSummary } from '../../types'
import { RegionExplanationPopover, type RegionPopoverAnchor } from './RegionPopover'
import {
  Mri3dWebGLEngine,
  WebGLUnavailableError,
  type CameraViewInfo,
  type HoveredRegionInfo,
  type PickedWorldPoint,
  type ProjectedMarker,
} from './webglEngine'

export interface Mri3dViewportSyncPoint {
  point: [number, number, number]
  bounds: SceneBounds
  modelScope: Mri3dModel['scope']
  defaultSeriesId?: string
  defaultSliceIndex?: number
  preferDefaultSeries?: boolean
}

export interface Mri3dViewportSyncCamera {
  viewDirection: [number, number, number]
  target: [number, number, number]
  bounds: SceneBounds
  modelScope: Mri3dModel['scope']
}

export interface Mri3dViewportPaneProps {
  model: Mri3dModel
  portalDocument?: Document | null
  onSyncPoint?: (payload: Mri3dViewportSyncPoint) => void
  onSyncCamera?: (payload: Mri3dViewportSyncCamera) => void
}

export default function Mri3dViewportPane({
  model,
  portalDocument,
  onSyncPoint,
  onSyncCamera,
}: Mri3dViewportPaneProps) {
  const [sceneLoading, setSceneLoading] = useState(true)
  const [sceneError, setSceneError] = useState<{ code?: string; message: string } | null>(null)
  const [loadedScene, setLoadedScene] = useState<LoadedMri3dScene | null>(null)
  const [reloadToken, setReloadToken] = useState(0)
  const [webglError, setWebglError] = useState<string | null>(null)

  const [anatomyOpacity, setAnatomyOpacity] = useState(0.55)
  const [selectedRegionId, setSelectedRegionId] = useState<string | null>(null)
  const [hoveredRegion, setHoveredRegion] = useState<RegionPopoverAnchor | null>(null)
  const [pinnedRegion, setPinnedRegion] = useState<RegionPopoverAnchor | null>(null)
  const [projectedMarkers, setProjectedMarkers] = useState<ProjectedMarker[]>([])

  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const engineRef = useRef<Mri3dWebGLEngine | null>(null)
  const lastCameraSyncMsRef = useRef(0)

  useEffect(() => {
    const controller = new AbortController()
    void (async () => {
      await Promise.resolve()
      if (controller.signal.aborted) return
      setSceneLoading(true)
      setSceneError(null)
      setWebglError(null)
      setLoadedScene(null)
      try {
        const scene = await loadModelSceneData(model, { signal: controller.signal })
        if (controller.signal.aborted) return
        setLoadedScene(scene)
        setSceneLoading(false)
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

  const regions: Mri3dRegionSummary[] = useMemo(() => model.regions ?? [], [model.regions])
  const displayDate = useMemo(() => {
    const raw = model.studyDate?.trim()
    if (raw) return raw
    const match = model.title.match(/\b\d{4}-\d{2}(?:-\d{2})?\b/)
    return match ? match[0] : ''
  }, [model.studyDate, model.title])
  const markers = useMemo(() => loadedScene?.bundle?.markers ?? [], [loadedScene])
  const seriesList: Mri3dSeriesSummary[] = useMemo(() => loadedScene?.bundle?.series ?? [], [loadedScene])
  const sceneBounds = useMemo<SceneBounds | null>(
    () => (loadedScene && loadedScene.meshes.length > 0 ? computeSceneBounds(loadedScene.meshes) : null),
    [loadedScene],
  )

  const syncPointToOhif = useCallback((
    point: [number, number, number],
    regionId?: string,
    preferDefaultSeries = false,
  ) => {
    if (!onSyncPoint || !sceneBounds) return
    const region = regionId ? regions.find((r) => r.id === regionId) : undefined
    onSyncPoint({
      point,
      bounds: sceneBounds,
      modelScope: model.scope,
      defaultSeriesId: region?.defaultSeriesId,
      defaultSliceIndex: region?.defaultSliceIndex,
      preferDefaultSeries,
    })
  }, [model.scope, onSyncPoint, regions, sceneBounds])

  const handleSelectRegion = useCallback((regionId: string | null, fromMarker = false) => {
    setSelectedRegionId(regionId)
    engineRef.current?.setSelectedRegion(regionId, Boolean(regionId))
    if (!regionId) return
    const marker = markers.find((item) => item.regionId === regionId)
    if (marker) {
      engineRef.current?.setFocusPoint(marker.point)
      if (fromMarker) syncPointToOhif(marker.point, regionId, true)
      return
    }
    if (fromMarker && loadedScene) {
      const matchedMesh = loadedScene.meshes.find((mesh) => mesh.regionId === regionId || mesh.id === regionId)
      if (matchedMesh && matchedMesh.positions.length >= 3) {
        const meshBounds = computeSceneBounds([matchedMesh])
        engineRef.current?.setFocusPoint(meshBounds.center)
        syncPointToOhif(meshBounds.center, regionId, true)
      }
    }
  }, [loadedScene, markers, syncPointToOhif])

  const handlePickPoint = useCallback((hit: PickedWorldPoint) => {
    engineRef.current?.setFocusPoint(hit.point)
    syncPointToOhif(hit.point, hit.regionId, false)
    if (hit.regionId && typeof hit.clientX === 'number' && typeof hit.clientY === 'number') {
      setPinnedRegion({
        regionId: hit.regionId,
        x: hit.clientX,
        y: hit.clientY,
      })
    } else {
      setPinnedRegion(null)
    }
  }, [syncPointToOhif])

  const handleCameraChange = useCallback((info: CameraViewInfo) => {
    if (!onSyncCamera || !sceneBounds) return
    const now = typeof performance !== 'undefined' ? performance.now() : Date.now()
    if (now - lastCameraSyncMsRef.current < 36) return
    lastCameraSyncMsRef.current = now
    onSyncCamera({
      viewDirection: info.viewDirection,
      target: info.target,
      bounds: sceneBounds,
      modelScope: model.scope,
    })
  }, [model.scope, onSyncCamera, sceneBounds])

  const handleHoverRegion = useCallback((info: HoveredRegionInfo | null) => {
    if (!info) {
      setHoveredRegion(null)
      return
    }
    setHoveredRegion({
      regionId: info.regionId,
      x: info.clientX,
      y: info.clientY,
    })
  }, [])

  const callbacksRef = useRef({
    handleSelectRegion,
    handleHoverRegion,
    handlePickPoint,
    handleCameraChange,
  })
  useEffect(() => {
    callbacksRef.current = {
      handleSelectRegion,
      handleHoverRegion,
      handlePickPoint,
      handleCameraChange,
    }
  }, [handleSelectRegion, handleHoverRegion, handlePickPoint, handleCameraChange])

  const anatomyOpacityRef = useRef(anatomyOpacity)
  useEffect(() => {
    anatomyOpacityRef.current = anatomyOpacity
    engineRef.current?.setAnatomyOpacity(anatomyOpacity)
  }, [anatomyOpacity])

  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas || !loadedScene) return

    let engine: Mri3dWebGLEngine | null = null
    try {
      const meshes = loadedScene.meshes
      if (meshes.length === 0) {
        queueMicrotask(() => setWebglError('模型文件中未包含可渲染的 3D 网格'))
        return
      }
      engine = new Mri3dWebGLEngine({
        canvas,
        meshes,
        traces: loadedScene.bundle?.traces,
        markers: loadedScene.bundle?.markers,
        defaultViews: loadedScene.bundle?.defaultViews,
        darkMode: true,
        onSelectRegion: (regionId) => callbacksRef.current.handleSelectRegion(regionId, false),
        onHoverRegion: (info) => callbacksRef.current.handleHoverRegion(info),
        onPickPoint: (hit) => callbacksRef.current.handlePickPoint(hit),
        onCameraChange: (info) => callbacksRef.current.handleCameraChange(info),
        onMarkersProjected: setProjectedMarkers,
      })
      engine.setAnatomyOpacity(anatomyOpacityRef.current)
      engineRef.current = engine
      queueMicrotask(() => setWebglError(null))
    } catch (error: unknown) {
      queueMicrotask(() => {
        setWebglError(error instanceof WebGLUnavailableError ? error.message : '3D 渲染初始化失败')
      })
    }

    return () => {
      engine?.dispose()
      engineRef.current = null
      setProjectedMarkers([])
    }
  }, [loadedScene])

  const popoverAnchor = hoveredRegion
    ? (pinnedRegion && pinnedRegion.regionId === hoveredRegion.regionId ? pinnedRegion : hoveredRegion)
    : pinnedRegion
  const popoverPinned = Boolean(
    pinnedRegion && (!hoveredRegion || hoveredRegion.regionId === pinnedRegion.regionId),
  )

  return (
    <div
      className="cj-mri3d-pane"
      aria-label={`OHIF 嵌入式 3D 视窗：${model.title}`}
      onMouseDown={(event) => {
        // Keep OHIF viewport activation working on click, but prevent cornerstone drag tools
        if (event.button === 1) event.preventDefault()
      }}
    >
      <div className="cj-mri3d-hud">
        {displayDate && (
          <span className="cj-mri3d-hud-date tabular-nums">{displayDate}</span>
        )}
        <div className="cj-mri3d-hud-actions">
          <label
            className="cj-mri3d-opacity-control"
            title="调整解剖组织透明度"
            onMouseDown={(event) => event.stopPropagation()}
            onPointerDown={(event) => event.stopPropagation()}
            onClick={(event) => event.stopPropagation()}
          >
            <span>透明度</span>
            <input
              type="range"
              className="cj-mri3d-opacity-slider"
              aria-label="解剖组织透明度"
              min={10}
              max={100}
              step={5}
              value={Math.round(anatomyOpacity * 100)}
              onChange={(event) => setAnatomyOpacity(Number(event.target.value) / 100)}
            />
            <span className="cj-mri3d-opacity-value tabular-nums">{Math.round(anatomyOpacity * 100)}%</span>
          </label>
        </div>
      </div>

      {sceneLoading && (
        <div className="cj-mri3d-status" role="status">
          <span className="cj-mri3d-spinner" aria-hidden="true" />
          <span>正在加载 3D 模型…</span>
        </div>
      )}

      {!sceneLoading && sceneError && (
        <div className="cj-mri3d-status error" role="alert">
          <AlertTriangle aria-hidden="true" />
          <strong>3D 模型加载失败</strong>
          <span>{sceneError.message}</span>
          {sceneError.code !== 'corrupt' && sceneError.code !== 'unsupported' && (
            <button
              type="button"
              className="cj-mri3d-hud-btn active"
              onClick={() => setReloadToken((token) => token + 1)}
            >
              <RefreshCw aria-hidden="true" />
              <span>重试</span>
            </button>
          )}
        </div>
      )}

      {!sceneLoading && !sceneError && webglError && (
        <div className="cj-mri3d-status" role="status">
          <AlertTriangle aria-hidden="true" />
          <strong>WebGL 不可用</strong>
          <span>{webglError}</span>
        </div>
      )}

      <canvas
        ref={canvasRef}
        className={`cj-mri3d-canvas${sceneLoading || sceneError || webglError ? ' hidden' : ''}`}
        aria-label="嵌入式 3D 核磁模型画布"
      />

      {!sceneLoading && !sceneError && !webglError && projectedMarkers.filter((m) => m.visible).map((marker) => {
        const active = marker.regionId === selectedRegionId
        return (
          <button
            key={marker.id}
            type="button"
            className={`cj-mri3d-marker-pin${active ? ' active' : ''}`}
            style={{
              left: `${marker.x}px`,
              top: `${marker.y}px`,
              '--pin-color': marker.color,
            } as React.CSSProperties}
            onMouseEnter={(event) => {
              const rect = event.currentTarget.getBoundingClientRect()
              setHoveredRegion({
                regionId: marker.regionId,
                x: rect.right,
                y: rect.top + rect.height / 2,
                fallbackCode: marker.code,
                fallbackLabel: marker.label,
                fallbackColor: marker.color,
              })
            }}
            onMouseLeave={() => setHoveredRegion(null)}
            onClick={(event) => {
              event.stopPropagation()
              const rect = event.currentTarget.getBoundingClientRect()
              if (active && pinnedRegion?.regionId === marker.regionId) {
                handleSelectRegion(null, false)
                setPinnedRegion(null)
              } else {
                handleSelectRegion(marker.regionId, true)
                setPinnedRegion({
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
            <span className="cj-mri3d-marker-dot" />
            <span>{marker.code || marker.label}</span>
          </button>
        )
      })}

      <div className="cj-mri3d-footer-hint">
        <span>左/右键旋转联动切片 · 滚轮缩放 · 点击或悬停重点区域 · 拖入普通序列可替换</span>
      </div>

      <RegionExplanationPopover
        anchor={popoverAnchor}
        pinned={popoverPinned}
        regions={regions}
        markers={markers}
        seriesList={seriesList}
        portalContainer={portalDocument?.body}
        onClose={() => setPinnedRegion(null)}
      />
    </div>
  )
}
