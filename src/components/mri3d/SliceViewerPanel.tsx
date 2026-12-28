import { ChevronLeft, ChevronRight, Grid2x2, Layers, RefreshCw, Square } from 'lucide-react'
import { useMemo, useRef, useState } from 'react'
import type { Mri3dMarkerData, Mri3dRegionSummary, Mri3dSeriesSummary, Mri3dSliceSeriesData } from '../../types'
import { projectWorldPointToSlice, unprojectSlicePixelToWorld } from '../../services/mri3dProtocol'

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
  onSelectSeries: (seriesId: string) => void
  onChangeSliceIndex: (nextIndex: number, seriesId?: string) => void
  onSelectRegion: (regionId: string) => void
  onClickSlicePoint?: (payload: SliceClickPayload) => void
  onRetry?: () => void
  onFrameLoaded?: (payload: { image: HTMLImageElement; versionKey: string; series: Mri3dSliceSeriesData; sliceIndex: number }) => void
}

type PairedCompareMode = 'fused' | 'head' | 'spine'

function planeLabel(plane?: Mri3dSeriesSummary['plane']): string {
  if (plane === 'axial') return '轴位'
  if (plane === 'sagittal') return '矢状位'
  if (plane === 'coronal') return '冠状位'
  if (plane === 'paired') return '配对对比'
  return ''
}

/**
 * Computes exact pixel coordinates inside an `object-fit: contain` image box.
 */
function clientPointToSlicePixel(
  event: React.MouseEvent<HTMLElement>,
  width: number,
  height: number,
): { x: number; y: number } | null {
  const rect = event.currentTarget.getBoundingClientRect()
  if (rect.width <= 0 || rect.height <= 0 || width <= 0 || height <= 0) return null
  const scale = Math.min(rect.width / width, rect.height / height)
  const drawW = width * scale
  const drawH = height * scale
  const offsetX = (rect.width - drawW) / 2
  const offsetY = (rect.height - drawH) / 2
  const localX = event.clientX - rect.left - offsetX
  const localY = event.clientY - rect.top - offsetY
  if (localX < 0 || localX > drawW || localY < 0 || localY > drawH) return null
  return {
    x: Math.max(0, Math.min(width - 1, localX / scale)),
    y: Math.max(0, Math.min(height - 1, localY / scale)),
  }
}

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
  const imgRef = useRef<HTMLImageElement | null>(null)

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

  const buildOverlays = (series: Mri3dSliceSeriesData, idx: number) => {
    const contours: Array<{ regionId: string; color: string; pointsAttr: string }> = []
    if (series.projections && showOverlays) {
      for (const proj of series.projections) {
        if (proj.sliceIndex !== idx || !proj.contour || proj.contour.length < 3) continue
        const color = proj.color || regions.find((r) => r.id === proj.regionId)?.color || '#ef4444'
        contours.push({
          regionId: proj.regionId,
          color,
          pointsAttr: proj.contour.map((pt) => `${pt[0].toFixed(1)},${pt[1].toFixed(1)}`).join(' '),
        })
      }
    }

    const stepMm = Math.max(1, Math.hypot(series.dz[0], series.dz[1], series.dz[2]))
    const nearThresholdMm = Math.max(10, stepMm * 2.5)
    const projMarkers = (showOverlays && markers.length > 0)
      ? markers
          .map((marker) => {
            const proj = projectWorldPointToSlice(series, marker.point, idx)
            const inFrame = proj.x >= -10 && proj.x <= series.width + 10 && proj.y >= -10 && proj.y <= series.height + 10
            return {
              ...marker,
              px: proj.x,
              py: proj.y,
              isNear: proj.planeDistanceMm <= nearThresholdMm,
              inFrame,
            }
          })
          .filter((item) => item.inFrame && (item.isNear || item.regionId === selectedRegionId))
      : []

    let focusCrosshair: { px: number; py: number; isNear: boolean } | null = null
    if (focusWorldPoint) {
      const proj = projectWorldPointToSlice(series, focusWorldPoint, idx)
      if (proj.x >= 0 && proj.x <= series.width && proj.y >= 0 && proj.y <= series.height) {
        focusCrosshair = {
          px: proj.x,
          py: proj.y,
          isNear: proj.planeDistanceMm <= Math.max(12, stepMm * 3),
        }
      }
    }

    return { contours, projMarkers, focusCrosshair }
  }

  const singleOverlays = useMemo(
    () => (activeSliceData ? buildOverlays(activeSliceData, safeIndex) : { contours: [], projMarkers: [], focusCrosshair: null }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [activeSliceData, safeIndex, showOverlays, markers, regions, selectedRegionId, focusWorldPoint],
  )

  const handleSliceClick = (
    event: React.MouseEvent<HTMLElement>,
    series: Mri3dSliceSeriesData,
    idx: number,
  ) => {
    if (!onClickSlicePoint) return
    const pt = clientPointToSlicePixel(event, series.width, series.height)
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

  const renderSvgOverlay = (
    series: Mri3dSliceSeriesData,
    overlays: ReturnType<typeof buildOverlays>,
    showSeam: boolean,
  ) => (
    <svg
      className="mri3d-slice-svg"
      viewBox={`0 0 ${series.width} ${series.height}`}
      preserveAspectRatio="xMidYMid meet"
      aria-hidden="true"
    >
      {showSeam && series.pairedLines?.map((line, index) => (
        <line
          key={`seam-${index}`}
          x1={line.x1}
          y1={line.y1}
          x2={line.x2}
          y2={line.y2}
          stroke={line.color || '#38bdf8'}
          strokeWidth={Math.max(1, series.width * 0.004)}
          strokeDasharray="4 3"
          opacity={0.75}
        />
      ))}

      {overlays.contours.map((contour, index) => {
        const selected = contour.regionId === selectedRegionId
        return (
          <polygon
            key={`contour-${contour.regionId}-${index}`}
            points={contour.pointsAttr}
            fill={contour.color}
            fillOpacity={selected ? 0.34 : 0.16}
            stroke={contour.color}
            strokeWidth={selected ? Math.max(1.8, series.width * 0.008) : Math.max(1, series.width * 0.0045)}
            className="mri3d-slice-hit"
            onClick={(event) => {
              event.stopPropagation()
              onSelectRegion(contour.regionId)
            }}
          />
        )
      })}

      {overlays.projMarkers.map((marker) => {
        const selected = marker.regionId === selectedRegionId
        const radius = Math.max(3, series.width * (selected ? 0.022 : 0.015))
        return (
          <g
            key={`marker-${marker.id}`}
            className="mri3d-slice-hit"
            opacity={marker.isNear ? 1 : 0.5}
            onClick={(event) => {
              event.stopPropagation()
              onSelectRegion(marker.regionId)
            }}
          >
            <circle
              cx={marker.px}
              cy={marker.py}
              r={radius}
              fill="none"
              stroke={marker.color}
              strokeWidth={Math.max(1.2, series.width * 0.005)}
            />
          </g>
        )
      })}

      {overlays.focusCrosshair && (
        <g opacity={overlays.focusCrosshair.isNear ? 0.95 : 0.55}>
          <line
            x1={0}
            y1={overlays.focusCrosshair.py}
            x2={series.width}
            y2={overlays.focusCrosshair.py}
            stroke="#38bdf8"
            strokeWidth={Math.max(0.8, series.width * 0.0032)}
            strokeDasharray="4 3"
          />
          <line
            x1={overlays.focusCrosshair.px}
            y1={0}
            x2={overlays.focusCrosshair.px}
            y2={series.height}
            stroke="#38bdf8"
            strokeWidth={Math.max(0.8, series.width * 0.0032)}
            strokeDasharray="4 3"
          />
          <circle
            cx={overlays.focusCrosshair.px}
            cy={overlays.focusCrosshair.py}
            r={Math.max(3.5, series.width * 0.02)}
            fill="none"
            stroke="#38bdf8"
            strokeWidth={Math.max(1.2, series.width * 0.005)}
          />
        </g>
      )}
    </svg>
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
            const overlays = data ? buildOverlays(data, idx) : null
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
                  {count > 0 && (
                    <span className="mri3d-slice-counter tabular-nums">
                      {idx + 1}/{count}
                    </span>
                  )}
                </div>

                <div
                  className="mri3d-angle-stage"
                  onClick={() => onSelectSeries(sid)}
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
                      {renderSvgOverlay(data, overlays, false)}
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
                title="点击片子任意位置可同步定位 3D 视角"
              >
                <img
                  ref={imgRef}
                  src={currentFrameSrc}
                  alt={`${activeSliceData.name} 第 ${safeIndex + 1} 层`}
                  className="mri3d-slice-img"
                  draggable={false}
                  onLoad={(event) => handleImageLoad(activeSliceData, safeIndex, event.currentTarget, versionKey)}
                />
                {renderSvgOverlay(activeSliceData, singleOverlays, compareMode === 'fused')}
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
    </div>
  )
}
