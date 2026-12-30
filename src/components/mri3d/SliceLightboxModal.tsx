import { ChevronLeft, ChevronRight, Minus, Plus, RefreshCw, RotateCcw, X } from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type { PointerEvent as ReactPointerEvent, WheelEvent as ReactWheelEvent } from 'react'
import type { Mri3dMarkerData, Mri3dRegionSummary, Mri3dSeriesSummary, Mri3dSliceSeriesData } from '../../types'
import { unprojectSlicePixelToWorld } from '../../services/mri3dProtocol'
import { isTopModal, registerModal, unregisterModal } from '../modalStack'
import { RegionExplanationPopover, type RegionPopoverAnchor } from './RegionPopover'
import { SliceOverlaySvg } from './SliceOverlaySvg'
import { buildSliceOverlays, clientPointToSlicePixel, planeLabel } from './sliceOverlayUtils'
import type { SliceClickPayload } from './SliceViewerPanel'

interface ViewTransform {
  scale: number
  x: number
  y: number
}

interface Point {
  x: number
  y: number
}

interface GestureStart {
  transform: ViewTransform
  points: Point[]
}

const INITIAL_TRANSFORM: ViewTransform = { scale: 1, x: 0, y: 0 }
const MIN_SCALE = 1
const MAX_SCALE = 6

function pointDistance([first, second]: Point[]): number {
  return Math.hypot(second.x - first.x, second.y - first.y)
}

function pointMidpoint([first, second]: Point[]): Point {
  return { x: (first.x + second.x) / 2, y: (first.y + second.y) / 2 }
}

type PairedCompareMode = 'fused' | 'head' | 'spine'

export interface SliceLightboxModalProps {
  seriesId: string
  seriesList: Mri3dSeriesSummary[]
  sliceDataMap: Record<string, Mri3dSliceSeriesData>
  sliceIndices: Record<string, number>
  fallbackSliceData?: Mri3dSliceSeriesData | null
  fallbackSliceIndex?: number
  focusWorldPoint: [number, number, number] | null
  showOverlays: boolean
  loading: boolean
  error: string | null
  markers: Mri3dMarkerData[]
  regions: Mri3dRegionSummary[]
  selectedRegionId: string | null
  onToggleOverlays: (show: boolean) => void
  onSelectSeries: (seriesId: string) => void
  onChangeSliceIndex: (nextIndex: number, seriesId: string) => void
  onSelectRegion: (regionId: string) => void
  onClickSlicePoint?: (payload: SliceClickPayload) => void
  onRetry?: () => void
  onClose: () => void
}

export function SliceLightboxModal({
  seriesId,
  seriesList,
  sliceDataMap,
  sliceIndices,
  fallbackSliceData = null,
  fallbackSliceIndex = 0,
  focusWorldPoint,
  showOverlays,
  loading,
  error,
  markers,
  regions,
  selectedRegionId,
  onToggleOverlays,
  onSelectSeries,
  onChangeSliceIndex,
  onSelectRegion,
  onClickSlicePoint,
  onRetry,
  onClose,
}: SliceLightboxModalProps) {
  const [modalId] = useState(() => Symbol('mri3d-slice-lightbox'))
  const [compareModeState, setCompareMode] = useState<PairedCompareMode>('fused')
  const [view, setView] = useState<ViewTransform>(INITIAL_TRANSFORM)
  const [hoveredRegion, setHoveredRegion] = useState<RegionPopoverAnchor | null>(null)
  const [pinnedRegion, setPinnedRegion] = useState<RegionPopoverAnchor | null>(null)

  const viewRef = useRef<ViewTransform>(INITIAL_TRANSFORM)
  const stageRef = useRef<HTMLDivElement | null>(null)
  const mediaRef = useRef<HTMLDivElement | null>(null)
  const pointersRef = useRef(new Map<number, Point>())
  const gestureRef = useRef<GestureStart | null>(null)
  const dragMovedRef = useRef(false)
  const pointerDownPosRef = useRef<Point | null>(null)

  const seriesMeta = seriesList.find((item) => item.id === seriesId)
  const seriesData = sliceDataMap[seriesId] ?? (fallbackSliceData?.id === seriesId ? fallbackSliceData : null)
  const totalFrames = seriesData?.frames.length ?? seriesMeta?.count ?? 0
  const rawIdx = sliceIndices[seriesId] ?? seriesMeta?.defaultIndex ?? fallbackSliceIndex
  const safeIndex = totalFrames > 0 ? Math.max(0, Math.min(totalFrames - 1, rawIdx)) : 0

  const hasPairedComparison = Boolean(
    seriesData?.pairedHeadFrames?.length && seriesData?.pairedSpineFrames?.length,
  )
  const compareMode: PairedCompareMode = hasPairedComparison ? compareModeState : 'fused'

  const currentFrameSrc = useMemo(() => {
    if (!seriesData || totalFrames === 0) return ''
    if (compareMode === 'head' && seriesData.pairedHeadFrames?.[safeIndex]) {
      return seriesData.pairedHeadFrames[safeIndex]
    }
    if (compareMode === 'spine' && seriesData.pairedSpineFrames?.[safeIndex]) {
      return seriesData.pairedSpineFrames[safeIndex]
    }
    return seriesData.frames[safeIndex] ?? ''
  }, [seriesData, compareMode, safeIndex, totalFrames])

  const overlays = useMemo(
    () => (seriesData
      ? buildSliceOverlays({
          series: seriesData,
          sliceIndex: safeIndex,
          showOverlays,
          markers,
          regions,
          selectedRegionId,
          focusWorldPoint,
        })
      : { contours: [], projMarkers: [], focusCrosshair: null }),
    [seriesData, safeIndex, showOverlays, markers, regions, selectedRegionId, focusWorldPoint],
  )

  const constrain = useCallback((next: ViewTransform): ViewTransform => {
    const scale = Math.min(MAX_SCALE, Math.max(MIN_SCALE, next.scale))
    if (scale === MIN_SCALE) return INITIAL_TRANSFORM
    const stage = stageRef.current
    const media = mediaRef.current
    if (!stage || !media) return { ...next, scale }
    const maxX = Math.max(0, (media.offsetWidth * scale - stage.clientWidth) / 2 + 80)
    const maxY = Math.max(0, (media.offsetHeight * scale - stage.clientHeight) / 2 + 80)
    return {
      scale,
      x: Math.min(maxX, Math.max(-maxX, next.x)),
      y: Math.min(maxY, Math.max(-maxY, next.y)),
    }
  }, [])

  const updateView = useCallback((next: ViewTransform) => {
    const constrained = constrain(next)
    viewRef.current = constrained
    setView(constrained)
    return constrained
  }, [constrain])

  const resetView = useCallback(() => {
    pointersRef.current.clear()
    gestureRef.current = null
    viewRef.current = INITIAL_TRANSFORM
    setView(INITIAL_TRANSFORM)
  }, [])

  const changeScale = useCallback((requestedScale: number, clientPoint?: Point) => {
    const current = viewRef.current
    const scale = Math.min(MAX_SCALE, Math.max(MIN_SCALE, requestedScale))
    if (scale === MIN_SCALE) {
      updateView(INITIAL_TRANSFORM)
      return
    }
    const stage = stageRef.current
    if (!stage || !clientPoint) {
      updateView({ ...current, scale })
      return
    }
    const rect = stage.getBoundingClientRect()
    const focalX = clientPoint.x - rect.left - rect.width / 2
    const focalY = clientPoint.y - rect.top - rect.height / 2
    const ratio = scale / current.scale
    updateView({
      scale,
      x: focalX - ratio * (focalX - current.x),
      y: focalY - ratio * (focalY - current.y),
    })
  }, [updateView])

  useEffect(() => {
    registerModal(modalId, onClose)
    const handleKeyDown = (event: KeyboardEvent) => {
      if (!isTopModal(modalId)) return
      if (event.key === 'Escape') {
        event.preventDefault()
        onClose()
      } else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') {
        if (totalFrames > 1 && safeIndex > 0) {
          event.preventDefault()
          onChangeSliceIndex(safeIndex - 1, seriesId)
        }
      } else if (event.key === 'ArrowRight' || event.key === 'ArrowDown') {
        if (totalFrames > 1 && safeIndex < totalFrames - 1) {
          event.preventDefault()
          onChangeSliceIndex(safeIndex + 1, seriesId)
        }
      } else if (event.key === '+' || event.key === '=') {
        event.preventDefault()
        changeScale(viewRef.current.scale + 0.5)
      } else if (event.key === '-') {
        event.preventDefault()
        changeScale(viewRef.current.scale - 0.5)
      } else if (event.key === '0') {
        event.preventDefault()
        resetView()
      }
    }
    const handleResize = () => updateView(viewRef.current)
    window.addEventListener('keydown', handleKeyDown)
    window.addEventListener('resize', handleResize)
    return () => {
      window.removeEventListener('keydown', handleKeyDown)
      window.removeEventListener('resize', handleResize)
      unregisterModal(modalId)
    }
  }, [modalId, onClose, totalFrames, safeIndex, seriesId, onChangeSliceIndex, changeScale, resetView, updateView])

  const startGesture = () => {
    gestureRef.current = {
      transform: { ...viewRef.current },
      points: Array.from(pointersRef.current.values()),
    }
  }

  const handlePointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 && event.pointerType === 'mouse') return
    pointersRef.current.set(event.pointerId, { x: event.clientX, y: event.clientY })
    if (pointersRef.current.size === 1) {
      dragMovedRef.current = false
      pointerDownPosRef.current = { x: event.clientX, y: event.clientY }
    } else {
      dragMovedRef.current = true
      event.currentTarget.setPointerCapture?.(event.pointerId)
    }
    startGesture()
  }

  const handlePointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!pointersRef.current.has(event.pointerId) || !gestureRef.current) return
    pointersRef.current.set(event.pointerId, { x: event.clientX, y: event.clientY })
    const currentPoints = Array.from(pointersRef.current.values())
    const start = gestureRef.current

    if (currentPoints.length >= 2 && start.points.length >= 2) {
      event.preventDefault()
      dragMovedRef.current = true
      setHoveredRegion(null)
      const startDist = pointDistance(start.points)
      if (!startDist) return
      const requestedScale = (start.transform.scale * pointDistance(currentPoints)) / startDist
      const scale = Math.min(MAX_SCALE, Math.max(MIN_SCALE, requestedScale))
      const startMid = pointMidpoint(start.points)
      const curMid = pointMidpoint(currentPoints)
      const stage = stageRef.current
      if (!stage) return
      const rect = stage.getBoundingClientRect()
      const center = { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 }
      const ratio = scale / start.transform.scale
      const requested = {
        scale,
        x: curMid.x - center.x - ratio * (startMid.x - center.x - start.transform.x),
        y: curMid.y - center.y - ratio * (startMid.y - center.y - start.transform.y),
      }
      const applied = updateView(requested)
      if (requestedScale !== scale || applied.x !== requested.x || applied.y !== requested.y) {
        gestureRef.current = { transform: applied, points: currentPoints }
      }
      return
    }

    if (currentPoints.length === 1 && start.points.length === 1) {
      const origin = pointerDownPosRef.current
      if (origin && Math.hypot(currentPoints[0].x - origin.x, currentPoints[0].y - origin.y) > 4) {
        dragMovedRef.current = true
        if (start.transform.scale > MIN_SCALE) {
          event.currentTarget.setPointerCapture?.(event.pointerId)
        }
      }
      if (start.transform.scale > MIN_SCALE && dragMovedRef.current) {
        event.preventDefault()
        setHoveredRegion(null)
        const requested = {
          ...start.transform,
          x: start.transform.x + currentPoints[0].x - start.points[0].x,
          y: start.transform.y + currentPoints[0].y - start.points[0].y,
        }
        const applied = updateView(requested)
        if (applied.x !== requested.x || applied.y !== requested.y) {
          gestureRef.current = { transform: applied, points: currentPoints }
        }
      }
    }
  }

  const handlePointerEnd = (event: ReactPointerEvent<HTMLDivElement>) => {
    pointersRef.current.delete(event.pointerId)
    if (event.currentTarget.hasPointerCapture?.(event.pointerId)) {
      event.currentTarget.releasePointerCapture?.(event.pointerId)
    }
    if (pointersRef.current.size > 0) {
      startGesture()
    } else {
      gestureRef.current = null
      pointerDownPosRef.current = null
    }
  }

  const handleWheel = (event: ReactWheelEvent<HTMLDivElement>) => {
    event.preventDefault()
    if (event.shiftKey && totalFrames > 1) {
      const delta = event.deltaY > 0 ? 1 : -1
      const next = Math.max(0, Math.min(totalFrames - 1, safeIndex + delta))
      if (next !== safeIndex) onChangeSliceIndex(next, seriesId)
      return
    }
    const factor = Math.exp(-event.deltaY * 0.002)
    changeScale(viewRef.current.scale * factor, { x: event.clientX, y: event.clientY })
  }

  const handleStageClick = (event: React.MouseEvent<HTMLDivElement>) => {
    if (dragMovedRef.current) {
      dragMovedRef.current = false
      return
    }
    setPinnedRegion(null)
    if (!seriesData || !onClickSlicePoint || !mediaRef.current) return
    const pt = clientPointToSlicePixel(
      event.clientX,
      event.clientY,
      mediaRef.current.getBoundingClientRect(),
      seriesData.width,
      seriesData.height,
    )
    if (!pt) return
    const worldPoint = unprojectSlicePixelToWorld(seriesData, pt.x, pt.y, safeIndex)
    onClickSlicePoint({
      series: seriesData,
      sliceIndex: safeIndex,
      pixelX: pt.x,
      pixelY: pt.y,
      worldPoint,
    })
  }

  const handleSwitchSeries = (nextId: string) => {
    if (nextId === seriesId) return
    setHoveredRegion(null)
    setPinnedRegion(null)
    resetView()
    onSelectSeries(nextId)
  }

  const activePopoverAnchor = hoveredRegion
    ? (pinnedRegion && pinnedRegion.regionId === hoveredRegion.regionId ? pinnedRegion : hoveredRegion)
    : pinnedRegion
  const activePopoverPinned = Boolean(
    activePopoverAnchor && pinnedRegion && activePopoverAnchor.regionId === pinnedRegion.regionId && !hoveredRegion,
  ) || Boolean(
    hoveredRegion && pinnedRegion && hoveredRegion.regionId === pinnedRegion.regionId,
  )

  const titleLabel = seriesMeta?.name || seriesData?.name || planeLabel(seriesMeta?.plane ?? seriesData?.plane) || '原片切片'

  const content = (
    <div
      className="mri3d-lightbox-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={`放大查看原片切片：${titleLabel}`}
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose()
      }}
    >
      <header className="mri3d-lightbox-header">
        <div className="mri3d-lightbox-series">
          {seriesList.length > 1 ? (
            <div className="mri3d-lightbox-tabs" role="tablist" aria-label="切换切片角度与序列">
              {seriesList.map((series) => {
                const active = series.id === seriesId
                const plane = planeLabel(series.plane)
                return (
                  <button
                    key={series.id}
                    type="button"
                    role="tab"
                    aria-selected={active}
                    className={`mri3d-lightbox-tab${active ? ' active' : ''}`}
                    onClick={() => handleSwitchSeries(series.id)}
                  >
                    <span>{plane || series.name}</span>
                    {plane && series.name !== plane && <small>{series.name}</small>}
                  </button>
                )
              })}
            </div>
          ) : (
            <strong className="mri3d-lightbox-title">{titleLabel}</strong>
          )}

          {hasPairedComparison && (
            <div className="mri3d-lightbox-compare" role="group" aria-label="融合与分源对比">
              <button
                type="button"
                className={`mri3d-lightbox-tab small${compareMode === 'fused' ? ' active' : ''}`}
                onClick={() => setCompareMode('fused')}
              >
                融合对照
              </button>
              <button
                type="button"
                className={`mri3d-lightbox-tab small${compareMode === 'head' ? ' active' : ''}`}
                onClick={() => setCompareMode('head')}
              >
                头颅原片
              </button>
              <button
                type="button"
                className={`mri3d-lightbox-tab small${compareMode === 'spine' ? ' active' : ''}`}
                onClick={() => setCompareMode('spine')}
              >
                脊柱原片
              </button>
            </div>
          )}
        </div>

        <div className="mri3d-lightbox-toolbar">
          <label className="mri3d-lightbox-toggle">
            <input
              type="checkbox"
              checked={showOverlays}
              onChange={(event) => onToggleOverlays(event.target.checked)}
            />
            <span>轮廓</span>
          </label>
          <span className="mri3d-lightbox-zoom-readout tabular-nums" aria-live="polite">
            {Math.round(view.scale * 100)}%
          </span>
          <button
            type="button"
            className="icon-button"
            onClick={() => changeScale(view.scale - 0.5)}
            disabled={view.scale <= MIN_SCALE}
            aria-label="缩小切片"
            title="缩小切片 (-)"
          >
            <Minus aria-hidden="true" />
          </button>
          <button
            type="button"
            className="icon-button"
            onClick={() => changeScale(view.scale + 0.5)}
            disabled={view.scale >= MAX_SCALE}
            aria-label="放大切片"
            title="放大切片 (+)"
          >
            <Plus aria-hidden="true" />
          </button>
          <button
            type="button"
            className="icon-button"
            onClick={resetView}
            aria-label="恢复原始缩放"
            title="恢复原始缩放 (0)"
          >
            <RotateCcw aria-hidden="true" />
          </button>
          <button
            type="button"
            className="icon-button"
            onClick={onClose}
            aria-label="关闭大图查看"
            title="关闭大图查看 (Esc)"
          >
            <X aria-hidden="true" />
          </button>
        </div>
      </header>

      <div
        ref={stageRef}
        className={`mri3d-lightbox-stage${view.scale > MIN_SCALE ? ' is-zoomed' : ''}`}
        aria-label="切片缩放与手势区域"
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerEnd}
        onPointerCancel={handlePointerEnd}
        onDoubleClick={(event) => changeScale(view.scale === MIN_SCALE ? 2.5 : MIN_SCALE, { x: event.clientX, y: event.clientY })}
        onWheel={handleWheel}
        onClick={handleStageClick}
      >
        {loading && !seriesData && (
          <div className="mri3d-slice-status" role="status">
            <span className="spinner" aria-hidden="true" />
            <span>正在加载原片切片…</span>
          </div>
        )}

        {!loading && error && !seriesData && (
          <div className="mri3d-slice-status error" role="alert">
            <p>{error}</p>
            {onRetry && (
              <button type="button" className="button secondary small" onClick={onRetry}>
                <RefreshCw aria-hidden="true" /> 重试切片
              </button>
            )}
          </div>
        )}

        {seriesData && currentFrameSrc && (
          <div
            ref={mediaRef}
            className="mri3d-lightbox-media"
            style={{
              aspectRatio: `${seriesData.width} / ${seriesData.height}`,
              transform: `translate3d(${view.x}px, ${view.y}px, 0) scale(${view.scale})`,
            }}
          >
            <img
              src={currentFrameSrc}
              alt={`${seriesData.name} 第 ${safeIndex + 1} 层（放大视图）`}
              className="mri3d-slice-img"
              draggable={false}
            />
            <SliceOverlaySvg
              series={seriesData}
              overlays={overlays}
              showSeam={compareMode === 'fused'}
              selectedRegionId={selectedRegionId}
              hoveredRegionId={hoveredRegion?.regionId ?? null}
              zoomScale={view.scale}
              shouldIgnoreClick={() => dragMovedRef.current}
              onHoverRegion={setHoveredRegion}
              onClickRegion={(anchor) => {
                onSelectRegion(anchor.regionId)
                setPinnedRegion(anchor)
              }}
            />
          </div>
        )}
      </div>

      <footer className="mri3d-lightbox-footer">
        {totalFrames > 0 && (
          <div className="mri3d-lightbox-scrubber">
            <button
              type="button"
              className="icon-button"
              aria-label="上一层切片"
              disabled={safeIndex <= 0}
              onClick={() => onChangeSliceIndex(Math.max(0, safeIndex - 1), seriesId)}
            >
              <ChevronLeft aria-hidden="true" />
            </button>
            <input
              type="range"
              className="mri3d-slider"
              aria-label="放大视图切片层数"
              min={1}
              max={totalFrames}
              value={safeIndex + 1}
              onChange={(event) => onChangeSliceIndex(
                Math.max(0, Math.min(totalFrames - 1, Number(event.target.value) - 1)),
                seriesId,
              )}
            />
            <button
              type="button"
              className="icon-button"
              aria-label="下一层切片"
              disabled={safeIndex >= totalFrames - 1}
              onClick={() => onChangeSliceIndex(Math.min(totalFrames - 1, safeIndex + 1), seriesId)}
            >
              <ChevronRight aria-hidden="true" />
            </button>
            <span className="mri3d-lightbox-counter tabular-nums" aria-live="polite">
              {safeIndex + 1}/{totalFrames}
            </span>
          </div>
        )}
        <p className="mri3d-lightbox-hint">
          滚轮/双指缩放 · 放大后拖动 · 双击切换缩放 · 方向键/Shift+滚轮切层 · 悬停或点击重点区域查看解释
        </p>
      </footer>

      <RegionExplanationPopover
        anchor={activePopoverAnchor}
        pinned={activePopoverPinned}
        regions={regions}
        markers={markers}
        seriesList={seriesList}
        onClose={() => setPinnedRegion(null)}
        onOpenReferenceSlice={(targetSeriesId, targetSliceIndex) => {
          setPinnedRegion(null)
          handleSwitchSeries(targetSeriesId)
          if (typeof targetSliceIndex === 'number' && targetSliceIndex >= 0) {
            onChangeSliceIndex(targetSliceIndex, targetSeriesId)
          }
        }}
        referenceActionLabel="跳转参考层"
      />
    </div>
  )

  return typeof document !== 'undefined' ? createPortal(content, document.body) : content
}
