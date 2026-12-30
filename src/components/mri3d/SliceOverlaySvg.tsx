import type { Mri3dSliceSeriesData } from '../../types'
import type { RegionPopoverAnchor } from './RegionPopover'
import type { SliceOverlayData } from './sliceOverlayUtils'

export interface SliceOverlaySvgProps {
  series: Mri3dSliceSeriesData
  overlays: SliceOverlayData
  showSeam: boolean
  selectedRegionId: string | null
  hoveredRegionId?: string | null
  zoomScale?: number
  shouldIgnoreClick?: () => boolean
  onHoverRegion?: (anchor: RegionPopoverAnchor | null) => void
  onClickRegion?: (anchor: RegionPopoverAnchor) => void
}

export function SliceOverlaySvg({
  series,
  overlays,
  showSeam,
  selectedRegionId,
  hoveredRegionId = null,
  zoomScale = 1,
  shouldIgnoreClick,
  onHoverRegion,
  onClickRegion,
}: SliceOverlaySvgProps) {
  const strokeDamp = 1 / Math.sqrt(Math.max(1, zoomScale))

  const makeAnchor = (
    event: React.MouseEvent<SVGElement>,
    regionId: string,
    fallbackCode?: string,
    fallbackLabel?: string,
    fallbackColor?: string,
  ): RegionPopoverAnchor => ({
    regionId,
    x: event.clientX,
    y: event.clientY,
    fallbackCode,
    fallbackLabel,
    fallbackColor,
  })

  return (
    <svg
      className="mri3d-slice-svg"
      viewBox={`0 0 ${series.width} ${series.height}`}
      preserveAspectRatio="xMidYMid meet"
    >
      {showSeam && series.pairedLines?.map((line, index) => (
        <line
          key={`seam-${index}`}
          x1={line.x1}
          y1={line.y1}
          x2={line.x2}
          y2={line.y2}
          stroke={line.color || '#38bdf8'}
          strokeWidth={Math.max(0.8, series.width * 0.004 * strokeDamp)}
          strokeDasharray="4 3"
          opacity={0.75}
        />
      ))}

      {overlays.contours.map((contour, index) => {
        const selected = contour.regionId === selectedRegionId
        const hovered = contour.regionId === hoveredRegionId
        const active = selected || hovered
        return (
          <polygon
            key={`contour-${contour.regionId}-${index}`}
            points={contour.pointsAttr}
            fill={contour.color}
            fillOpacity={selected ? 0.36 : hovered ? 0.3 : 0.16}
            stroke={contour.color}
            strokeWidth={Math.max(0.9, series.width * (active ? 0.0085 : 0.0045) * strokeDamp)}
            className={`mri3d-slice-hit${hovered ? ' hovered' : ''}`}
            data-region-id={contour.regionId}
            aria-label={contour.label || contour.regionId}
            onMouseEnter={(event) => {
              onHoverRegion?.(makeAnchor(event, contour.regionId, contour.code, contour.label, contour.color))
            }}
            onMouseMove={(event) => {
              onHoverRegion?.(makeAnchor(event, contour.regionId, contour.code, contour.label, contour.color))
            }}
            onMouseLeave={() => onHoverRegion?.(null)}
            onClick={(event) => {
              event.stopPropagation()
              if (shouldIgnoreClick?.()) return
              onClickRegion?.(makeAnchor(event, contour.regionId, contour.code, contour.label, contour.color))
            }}
          />
        )
      })}

      {overlays.projMarkers.map((marker) => {
        const selected = marker.regionId === selectedRegionId
        const hovered = marker.regionId === hoveredRegionId
        const active = selected || hovered
        const radius = Math.max(2.6, series.width * (active ? 0.022 : 0.015) * strokeDamp)
        const hitRadius = Math.max(radius + 4 * strokeDamp, series.width * 0.036 * strokeDamp)
        return (
          <g
            key={`marker-${marker.id}`}
            className={`mri3d-slice-hit${hovered ? ' hovered' : ''}`}
            data-region-id={marker.regionId}
            aria-label={marker.label || marker.regionId}
            opacity={marker.isNear || active ? 1 : 0.55}
            onMouseEnter={(event) => {
              onHoverRegion?.(makeAnchor(event, marker.regionId, marker.code, marker.label, marker.color))
            }}
            onMouseMove={(event) => {
              onHoverRegion?.(makeAnchor(event, marker.regionId, marker.code, marker.label, marker.color))
            }}
            onMouseLeave={() => onHoverRegion?.(null)}
            onClick={(event) => {
              event.stopPropagation()
              if (shouldIgnoreClick?.()) return
              onClickRegion?.(makeAnchor(event, marker.regionId, marker.code, marker.label, marker.color))
            }}
          >
            <circle cx={marker.px} cy={marker.py} r={hitRadius} fill="transparent" />
            <circle
              cx={marker.px}
              cy={marker.py}
              r={radius}
              fill={hovered ? marker.color : 'none'}
              fillOpacity={hovered ? 0.25 : 0}
              stroke={marker.color}
              strokeWidth={Math.max(0.9, series.width * (active ? 0.0065 : 0.005) * strokeDamp)}
            />
          </g>
        )
      })}

      {overlays.focusCrosshair && (
        <g opacity={overlays.focusCrosshair.isNear ? 0.95 : 0.55} style={{ pointerEvents: 'none' }}>
          <line
            x1={0}
            y1={overlays.focusCrosshair.py}
            x2={series.width}
            y2={overlays.focusCrosshair.py}
            stroke="#38bdf8"
            strokeWidth={Math.max(0.6, series.width * 0.0032 * strokeDamp)}
            strokeDasharray="4 3"
          />
          <line
            x1={overlays.focusCrosshair.px}
            y1={0}
            x2={overlays.focusCrosshair.px}
            y2={series.height}
            stroke="#38bdf8"
            strokeWidth={Math.max(0.6, series.width * 0.0032 * strokeDamp)}
            strokeDasharray="4 3"
          />
          <circle
            cx={overlays.focusCrosshair.px}
            cy={overlays.focusCrosshair.py}
            r={Math.max(3, series.width * 0.02 * strokeDamp)}
            fill="none"
            stroke="#38bdf8"
            strokeWidth={Math.max(0.9, series.width * 0.005 * strokeDamp)}
          />
        </g>
      )}
    </svg>
  )
}
