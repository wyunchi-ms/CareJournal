import { ChevronLeft, ChevronRight, Grid2x2, Layers, Maximize2, RefreshCw, Square } from 'lucide-react'
import { useMemo, useRef, useState } from 'react'
import type { Mri3dMarkerData, Mri3dRegionSummary, Mri3dSeriesSummary, Mri3dSliceSeriesData } from '../../types'
import { unprojectSlicePixelToWorld } from '../../services/mri3dProtocol'
import { RegionExplanationPopover, type RegionPopoverAnchor } from './RegionPopover'
import { SliceLightboxModal } from './SliceLightboxModal'
import { SliceOverlaySvg } from './SliceOverlaySvg'
import { buildSliceOverlays, clientPointToSlicePixel, planeLabel } from './sliceOverlayUtils'

export interface SliceClickPayload {
  series: Mri3dSliceSeriesData
  sliceIndex: number
  pixelX: number
  pixelY: number
  worldPoint: [number, number, number]
}

export interface SliceViewerPanelProps {
  seriesList: Mri3dSeriesSummary[]
  multiAngleSeriesIds?: string[]
  sliceDataMap?: Record<string, Mri3dSliceSeriesData>
  sliceIndices?: Record<string, number>
  activeSeriesId: string | null
  activeSliceData: Mri3dSliceSeriesData | null
  sliceIndex: number
  focusWorldPoint?: [number, number, number] | null
  loading: boolean
  error: string | null
  markers: Mri3dMarkerData[]
  regions: Mri3dRegionSummary[]
  selectedRegionId: string | null
  enlargedSeriesId?: string | null
  onEnlargedSeriesChange?: (seriesId: string | null) => void
  onSelectSeries: (seriesId: string) => void
  onChangeSliceIndex: (nextIndex: number, seriesId?: string) => void
  onSelectRegion: (regionId: string) => void
  onClickSlicePoint?: (payload: SliceClickPayload) => void
  onRetry?: () => void
  onFrameLoaded?: (payload: { image: HTMLImageElement; versionKey: string; series: Mri3dSliceSeriesData; sliceIndex: number }) => void
}

type PairedCompareMode = 'fused' | 'head' | 'spine'

export function SliceViewerPanel({
  seriesList,
  multiAngleSeriesIds = [],
  sliceDataMap = {},
  sliceIndices = {},
  activeSeriesId,
  activeSliceData,
  sliceIndex,
  focusWorldPoint = null,
  loading,
  error,
  markers,
  regions,
  selectedRegionId,
  enlargedSeriesId: controlledEnlargedSeriesId,
  onEnlargedSeriesChange,
  onSelectSeries,
  onChangeSliceIndex,
  onSelectRegion,
  onClickSlicePoint,
  onRetry,
  onFrameLoaded,
}: SliceViewerPanelProps) {
  const [compareModeState, setCompareMode] = useState<PairedCompareMode>('fused')
  const [showOverlays, setShowOverlays] = useState(true)
  const hasMultiAngle = multiAngleSeriesIds.length > 1
  const [layoutPref, setLayoutPref] = useState<'multi' | 'single' | null>(null)
  const [internalEnlargedSeriesId, setInternalEnlargedSeriesId] = useState<string | null>(null)
  const [hoveredRegion, setHoveredRegion] = useState<RegionPopoverAnchor | null>(null)
  const [pinnedRegion, setPinnedRegion] = useState<RegionPopoverAnchor | null>(null)
  const imgRef = useRef<HTMLImageElement | null>(null)

  const enlargedSeriesId = controlledEnlargedSeriesId !== undefined ? controlledEnlargedSeriesId : internalEnlargedSeriesId
  const setEnlargedSeriesId = (next: string | null) => {
    if (onEnlargedSeriesChange) onEnlargedSeriesChange(next)
    else setInternalEnlargedSeriesId(next)
  }

  const openEnlargedSeries = (sid: string) => {
    setHoveredRegion(null)
    setPinnedRegion(null)
    onSelectSeries(sid)
    setEnlargedSeriesId(sid)
  }

  const layoutMode: 'multi' | 'single' = hasMultiAngle ? (layoutPref ?? 'multi') : 'single'

  const hasPairedComparison = Boolean(
    activeSliceData?.pairedHeadFrames?.length && activeSliceData?.pairedSpineFrames?.length,
  )
  const compareMode: PairedCompareMode = hasPairedComparison ? compareModeState : 'fused'

  const totalFrames = activeSliceData?.frames.length ?? 0
  const safeIndex = totalFrames > 0 ? Math.max(0, Math.min(totalFrames - 1, sliceIndex)) : 0

  const currentFrameSrc = useMemo(() => {
    if (!activeSliceData || totalFrames === 0) return ''
    if (compareMode === 'head' && activeSliceData.pairedHeadFrames?.[safeIndex]) {
      return activeSliceData.pairedHeadFrames[safeIndex]
    }
    if (compareMode === 'spine' && activeSliceData.pairedSpineFrames?.[safeIndex]) {
      return activeSliceData.pairedSpineFrames[safeIndex]
    }
    return activeSliceData.frames[safeIndex] ?? ''
  }, [activeSliceData, compareMode, safeIndex, totalFrames])

  const singleOverlays = useMemo(
    () => (activeSliceData
      ? buildSliceOverlays({
          series: activeSliceData,
          sliceIndex: safeIndex,
          showOverlays,
          markers,
          regions,
          selectedRegionId,
          focusWorldPoint,
        })
      : { contours: [], projMarkers: [], focusCrosshair: null }),
    [activeSliceData, safeIndex, showOverlays, markers, regions, selectedRegionId, focusWorldPoint],
  )

  const handleSliceClick = (
    event: React.MouseEvent<HTMLElement>,
    series: Mri3dSliceSeriesData,
    idx: number,
  ) => {
    setPinnedRegion(null)
    if (!onClickSlicePoint) return
    const pt = clientPointToSlicePixel(
      event.clientX,
      event.clientY,
      event.currentTarget.getBoundingClientRect(),
      series.width,
      series.height,
    )
    if (!pt) return
    const worldPoint = unprojectSlicePixelToWorld(series, pt.x, pt.y, idx)
    onClickSlicePoint({
      series,
      sliceIndex: idx,
      pixelX: pt.x,
      pixelY: pt.y,
      worldPoint,
    })
  }

  const versionKey = activeSliceData ? `${activeSliceData.id}:${compareMode}:${safeIndex}` : ''

  const handleImageLoad = (series: Mri3dSliceSeriesData, idx: number, img: HTMLImageElement, vKey: string) => {
    if (!onFrameLoaded || series.id !== activeSeriesId) return
    onFrameLoaded({
      image: img,
      versionKey: vKey,
      series,
      sliceIndex: idx,
    })
  }

  const handleWheelForSeries = (
    event: React.WheelEvent<HTMLDivElement>,
    seriesId: string,
    currentIdx: number,
    frameCount: number,
  ) => {
    if (frameCount <= 1) return
    event.preventDefault()
    const delta = event.deltaY > 0 ? 1 : -1
    const next = Math.max(0, Math.min(frameCount - 1, currentIdx + delta))
    if (next !== currentIdx) onChangeSliceIndex(next, seriesId)
  }

  if (seriesList.length === 0 && !activeSliceData) {
    return (
      <div className="mri3d-slice-empty" role="status">
        <Layers aria-hidden="true" />
        <p>该 3D 模型暂未附带原片切片包，可正常旋转与查看 3D 结构。</p>
      </div>
    )
  }

  const activePopoverAnchor = !enlargedSeriesId
    ? (hoveredRegion
        ? (pinnedRegion && pinnedRegion.regionId === hoveredRegion.regionId ? pinnedRegion : hoveredRegion)
        : pinnedRegion)
    : null
  const activePopoverPinned = Boolean(
    activePopoverAnchor && pinnedRegion && activePopoverAnchor.regionId === pinnedRegion.regionId && !hoveredRegion,
  ) || Boolean(
    !enlargedSeriesId && hoveredRegion && pinnedRegion && hoveredRegion.regionId === pinnedRegion.regionId,
  )

  return (
    <div className="mri3d-slice-panel">
      <div className="mri3d-slice-header">
        <div className="mri3d-slice-title">
          <Layers aria-hidden="true" />
          <strong>原片多角度联动</strong>
          {layoutMode === 'single' && totalFrames > 0 && (
            <span className="mri3d-slice-counter tabular-nums" aria-live="polite">
              {safeIndex + 1}/{totalFrames}
            </span>
          )}
        </div>
        <div className="mri3d-slice-header-actions">
          {layoutMode === 'single' && activeSeriesId && (
            <button
              type="button"
              className="mri3d-mini-btn"
              onClick={() => openEnlargedSeries(activeSeriesId)}
              aria-label="放大查看当前切片"
              title="放大查看当前切片（支持缩放、拖动与重点区域说明）"
            >
              <Maximize2 aria-hidden="true" />
              <span>放大</span>
            </button>
          )}
          {hasMultiAngle && (
            <button
              type="button"
              className="mri3d-mini-btn"
              onClick={() => {
                setLayoutPref(layoutMode === 'multi' ? 'single' : 'multi')
              }}
              title={layoutMode === 'multi' ? '切换单序列大图并选择全部序列' : '返回多角度联动视图'}
            >
              {layoutMode === 'multi' ? <Square aria-hidden="true" /> : <Grid2x2 aria-hidden="true" />}
              <span>{layoutMode === 'multi' ? '全部序列' : '多角度'}</span>
            </button>
          )}
          <label className="mri3d-inline-toggle">
            <input
              type="checkbox"
              checked={showOverlays}
              onChange={(event) => setShowOverlays(event.target.checked)}
            />
            <span>轮廓</span>
          </label>
        </div>
      </div>

      {layoutMode === 'multi' && hasMultiAngle ? (
        <div className="mri3d-multi-grid" aria-label="多角度联动切片">
          {multiAngleSeriesIds.map((sid) => {
            const meta = seriesList.find((item) => item.id === sid)
            const data = sliceDataMap[sid]
            const count = data?.frames.length ?? meta?.count ?? 0
            const idx = count > 0
              ? Math.max(0, Math.min(count - 1, sliceIndices[sid] ?? meta?.defaultIndex ?? Math.floor(count / 2)))
              : 0
            const frameSrc = data?.frames[idx] ?? ''
            const isActive = sid === activeSeriesId
            const overlays = data
              ? buildSliceOverlays({
                  series: data,
                  sliceIndex: idx,
                  showOverlays,
                  markers,
                  regions,
                  selectedRegionId,
                  focusWorldPoint,
                })
              : null
            const plane = planeLabel(data?.plane ?? meta?.plane) || meta?.name || sid

            return (
              <div
                key={sid}
                className={`mri3d-angle-tile${isActive ? ' active' : ''}`}
                onWheel={(event) => handleWheelForSeries(event, sid, idx, count)}
              >
                <div className="mri3d-angle-head">
                  <button
                    type="button"
                    className="mri3d-angle-title-btn"
                    onClick={() => onSelectSeries(sid)}
                    title={`以 ${meta?.name || plane} 作为当前 3D 切片面`}
                  >
                    <strong>{plane}</strong>
                    {meta?.name && meta.name !== plane && <small>{meta.name}</small>}
                  </button>
                  <div className="mri3d-angle-head-right">
                    {count > 0 && (
                      <span className="mri3d-slice-counter tabular-nums">
                        {idx + 1}/{count}
                      </span>
                    )}
                    <button
                      type="button"
                      className="mri3d-expand-btn"
                      aria-label={`放大查看${plane}`}
                      title={`放大查看${plane}（支持滚轮缩放、拖动和重点区域解释）`}
                      onClick={(event) => {
                        event.stopPropagation()
                        openEnlargedSeries(sid)
                      }}
                    >
                      <Maximize2 aria-hidden="true" />
                      <span>放大</span>
                    </button>
                  </div>
                </div>

                <div
                  className="mri3d-angle-stage"
                  onClick={() => onSelectSeries(sid)}
                  onDoubleClick={(event) => {
                    event.stopPropagation()
                    openEnlargedSeries(sid)
                  }}
                >
                  {!data && (
                    <div className="mri3d-slice-status" role="status">
                      {loading ? <span className="spinner" aria-hidden="true" /> : <span>点击加载</span>}
                    </div>
                  )}
                  {data && frameSrc && overlays && (
                    <div
                      className="mri3d-slice-canvas-wrap"
                      onClick={(event) => {
                        event.stopPropagation()
                        onSelectSeries(sid)
                        handleSliceClick(event, data, idx)
                      }}
                    >
                      <img
                        src={frameSrc}
                        alt={`${data.name} 第 ${idx + 1} 层`}
                        className="mri3d-slice-img"
                        draggable={false}
                        onLoad={(event) => handleImageLoad(data, idx, event.currentTarget, `${data.id}:fused:${idx}`)}
                      />
                      <SliceOverlaySvg
                        series={data}
                        overlays={overlays}
                        showSeam={false}
                        selectedRegionId={selectedRegionId}
                        hoveredRegionId={hoveredRegion?.regionId ?? null}
                        onHoverRegion={setHoveredRegion}
                        onClickRegion={(anchor) => {
                          onSelectSeries(sid)
                          onSelectRegion(anchor.regionId)
                          setPinnedRegion(anchor)
                        }}
                      />
                    </div>
                  )}
                </div>

                {count > 1 && (
                  <input
                    type="range"
                    className="mri3d-slider compact"
                    aria-label={`${plane} 层数`}
                    min={1}
                    max={count}
                    value={idx + 1}
                    onChange={(event) => {
                      onSelectSeries(sid)
                      onChangeSliceIndex(Math.max(0, Math.min(count - 1, Number(event.target.value) - 1)), sid)
                    }}
                  />
                )}
              </div>
            )
          })}
        </div>
      ) : (
        <>
          {seriesList.length > 0 && (
            <div className="mri3d-series-tabs" role="tablist" aria-label="原片序列选择">
              {seriesList.map((series) => {
                const active = series.id === activeSeriesId
                const plane = planeLabel(series.plane)
                return (
                  <button
                    key={series.id}
                    type="button"
                    role="tab"
                    aria-selected={active}
                    className={`mri3d-chip${active ? ' active' : ''}`}
                    onClick={() => onSelectSeries(series.id)}
                  >
                    <span>{series.name}</span>
                    {plane && <small>{plane}</small>}
                  </button>
                )
              })}
            </div>
          )}

          {hasPairedComparison && (
            <div className="mri3d-compare-switch" role="group" aria-label="融合与分源对比">
              <button
                type="button"
                className={`mri3d-chip small${compareMode === 'fused' ? ' active' : ''}`}
                onClick={() => setCompareMode('fused')}
              >
                融合对照
              </button>
              <button
                type="button"
                className={`mri3d-chip small${compareMode === 'head' ? ' active' : ''}`}
                onClick={() => setCompareMode('head')}
              >
                头颅原片
              </button>
              <button
                type="button"
                className={`mri3d-chip small${compareMode === 'spine' ? ' active' : ''}`}
                onClick={() => setCompareMode('spine')}
              >
                脊柱原片
              </button>
            </div>
          )}

          <div
            className="mri3d-slice-stage"
            onWheel={(event) => {
              if (activeSeriesId) handleWheelForSeries(event, activeSeriesId, safeIndex, totalFrames)
            }}
            onDoubleClick={() => {
              if (activeSeriesId) openEnlargedSeries(activeSeriesId)
            }}
          >
            {loading && (
              <div className="mri3d-slice-status" role="status">
                <span className="spinner" aria-hidden="true" />
                <span>正在加载原片切片…</span>
              </div>
            )}

            {!loading && error && (
              <div className="mri3d-slice-status error" role="alert">
                <p>{error}</p>
                {onRetry && (
                  <button type="button" className="button secondary small" onClick={onRetry}>
                    <RefreshCw aria-hidden="true" /> 重试切片
                  </button>
                )}
              </div>
            )}

            {!loading && !error && activeSliceData && currentFrameSrc && (
              <div
                className="mri3d-slice-canvas-wrap interactive"
                onClick={(event) => handleSliceClick(event, activeSliceData, safeIndex)}
                title="点击片子任意位置可同步定位 3D 视角；双击可放大查看"
              >
                <img
                  ref={imgRef}
                  src={currentFrameSrc}
                  alt={`${activeSliceData.name} 第 ${safeIndex + 1} 层`}
                  className="mri3d-slice-img"
                  draggable={false}
                  onLoad={(event) => handleImageLoad(activeSliceData, safeIndex, event.currentTarget, versionKey)}
                />
                <SliceOverlaySvg
                  series={activeSliceData}
                  overlays={singleOverlays}
                  showSeam={compareMode === 'fused'}
                  selectedRegionId={selectedRegionId}
                  hoveredRegionId={hoveredRegion?.regionId ?? null}
                  onHoverRegion={setHoveredRegion}
                  onClickRegion={(anchor) => {
                    onSelectRegion(anchor.regionId)
                    setPinnedRegion(anchor)
                  }}
                />
                {activeSeriesId && (
                  <button
                    type="button"
                    className="mri3d-stage-expand-fab"
                    aria-label="全屏放大查看切片"
                    title="全屏放大查看（支持缩放、拖动与重点区域说明）"
                    onClick={(event) => {
                      event.stopPropagation()
                      openEnlargedSeries(activeSeriesId)
                    }}
                  >
                    <Maximize2 aria-hidden="true" />
                  </button>
                )}
              </div>
            )}
          </div>

          {totalFrames > 0 && (
            <div className="mri3d-slice-controls">
              <button
                type="button"
                className="icon-button tonal"
                aria-label="上一层切片"
                disabled={safeIndex <= 0}
                onClick={() => onChangeSliceIndex(Math.max(0, safeIndex - 1), activeSeriesId ?? undefined)}
              >
                <ChevronLeft aria-hidden="true" />
              </button>
              <input
                type="range"
                className="mri3d-slider"
                aria-label="原片切片层数"
                min={1}
                max={totalFrames}
                value={safeIndex + 1}
                onChange={(event) => onChangeSliceIndex(
                  Math.max(0, Math.min(totalFrames - 1, Number(event.target.value) - 1)),
                  activeSeriesId ?? undefined,
                )}
              />
              <button
                type="button"
                className="icon-button tonal"
                aria-label="下一层切片"
                disabled={safeIndex >= totalFrames - 1}
                onClick={() => onChangeSliceIndex(Math.min(totalFrames - 1, safeIndex + 1), activeSeriesId ?? undefined)}
              >
                <ChevronRight aria-hidden="true" />
              </button>
            </div>
          )}
        </>
      )}

      <RegionExplanationPopover
        anchor={activePopoverAnchor}
        pinned={activePopoverPinned}
        regions={regions}
        markers={markers}
        seriesList={seriesList}
        onClose={() => setPinnedRegion(null)}
        onOpenReferenceSlice={(targetSeriesId, targetSliceIndex) => {
          setPinnedRegion(null)
          onSelectSeries(targetSeriesId)
          if (typeof targetSliceIndex === 'number' && targetSliceIndex >= 0) {
            onChangeSliceIndex(targetSliceIndex, targetSeriesId)
          }
          setEnlargedSeriesId(targetSeriesId)
        }}
        referenceActionLabel="放大参考层"
      />

      {enlargedSeriesId && (
        <SliceLightboxModal
          seriesId={enlargedSeriesId}
          seriesList={seriesList}
          sliceDataMap={sliceDataMap}
          sliceIndices={sliceIndices}
          fallbackSliceData={activeSliceData}
          fallbackSliceIndex={safeIndex}
          focusWorldPoint={focusWorldPoint}
          showOverlays={showOverlays}
          loading={loading}
          error={error}
          markers={markers}
          regions={regions}
          selectedRegionId={selectedRegionId}
          onToggleOverlays={setShowOverlays}
          onSelectSeries={(nextId) => {
            onSelectSeries(nextId)
            setEnlargedSeriesId(nextId)
          }}
          onChangeSliceIndex={(nextIndex, sid) => onChangeSliceIndex(nextIndex, sid)}
          onSelectRegion={onSelectRegion}
          onClickSlicePoint={onClickSlicePoint}
          onRetry={onRetry}
          onClose={() => setEnlargedSeriesId(null)}
        />
      )}
    </div>
  )
}
