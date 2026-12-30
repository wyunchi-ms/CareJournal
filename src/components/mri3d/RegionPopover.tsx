import { Maximize2, X } from 'lucide-react'
import { createPortal } from 'react-dom'
import type { Mri3dMarkerData, Mri3dRegionSummary, Mri3dSeriesSummary } from '../../types'

export interface RegionPopoverAnchor {
  regionId: string
  x: number
  y: number
  fallbackCode?: string
  fallbackLabel?: string
  fallbackColor?: string
}

export interface RegionExplanationPopoverProps {
  anchor: RegionPopoverAnchor | null
  pinned: boolean
  regions: Mri3dRegionSummary[]
  markers?: Mri3dMarkerData[]
  seriesList?: Mri3dSeriesSummary[]
  onClose?: () => void
  onOpenReferenceSlice?: (seriesId: string, sliceIndex?: number) => void
  referenceActionLabel?: string
  portalContainer?: HTMLElement | null
}

function categoryLabel(category?: Mri3dRegionSummary['category']): string {
  if (category === 'anatomy') return '解剖结构'
  if (category === 'sample') return '参考区域'
  return '重点区域'
}

function anatomyLabel(region?: Mri3dRegionSummary['anatomyRegion']): string {
  if (region === 'head') return '头颅'
  if (region === 'spine') return '脊柱'
  if (region === 'combined') return '头颅 + 脊柱'
  return ''
}

const POPOVER_EST_WIDTH = 296
const POPOVER_EST_HEIGHT = 176
const VIEWPORT_MARGIN = 12
const CURSOR_OFFSET = 14

function computePopoverPosition(x: number, y: number, targetWindow?: Window | null): { left: number; top: number } {
  const win = targetWindow ?? (typeof window !== 'undefined' ? window : null)
  const vw = win ? win.innerWidth : 1280
  const vh = win ? win.innerHeight : 800

  let left = x + CURSOR_OFFSET
  if (left + POPOVER_EST_WIDTH > vw - VIEWPORT_MARGIN) {
    left = x - POPOVER_EST_WIDTH - CURSOR_OFFSET
  }
  left = Math.max(VIEWPORT_MARGIN, Math.min(vw - POPOVER_EST_WIDTH - VIEWPORT_MARGIN, left))

  let top = y + CURSOR_OFFSET
  if (top + POPOVER_EST_HEIGHT > vh - VIEWPORT_MARGIN) {
    top = y - POPOVER_EST_HEIGHT - CURSOR_OFFSET
  }
  top = Math.max(VIEWPORT_MARGIN, Math.min(vh - POPOVER_EST_HEIGHT - VIEWPORT_MARGIN, top))

  return { left: Math.round(left), top: Math.round(top) }
}

export function RegionExplanationPopover({
  anchor,
  pinned,
  regions,
  markers = [],
  seriesList = [],
  onClose,
  onOpenReferenceSlice,
  referenceActionLabel = '查看参考层',
  portalContainer,
}: RegionExplanationPopoverProps) {
  if (!anchor) return null

  const region = regions.find((item) => item.id === anchor.regionId)
  const marker = markers.find((item) => item.regionId === anchor.regionId)
  const label = region?.label || marker?.label || anchor.fallbackLabel || anchor.regionId
  const code = region?.code || marker?.code || anchor.fallbackCode
  const color = region?.color || marker?.color || anchor.fallbackColor || '#ef4444'
  const anatomy = anatomyLabel(region?.anatomyRegion)
  const refSeries = region?.defaultSeriesId
    ? seriesList.find((item) => item.id === region.defaultSeriesId)
    : undefined
  const refSliceIndex = region?.defaultSliceIndex

  const noteText = region?.note
    || (refSeries && refSliceIndex !== undefined
      ? `该区域在 3D 模型与「${refSeries.name}」第 ${refSliceIndex + 1} 层联动标注，点击可同步定位空间位置。`
      : '该区域在 3D 模型与多角度原片切片中联动标注，点击可同步定位空间位置。')

  const targetContainer = portalContainer ?? (typeof document !== 'undefined' ? document.body : null)
  const { left, top } = computePopoverPosition(anchor.x, anchor.y, targetContainer?.ownerDocument?.defaultView)

  const card = (
    <div
      className={`mri3d-region-popover${pinned ? ' pinned' : ''}`}
      style={{ left: `${left}px`, top: `${top}px`, '--popover-accent': color } as React.CSSProperties}
      role={pinned ? 'region' : 'tooltip'}
      aria-label={`重点区域说明：${label}`}
      onMouseDown={(event) => event.stopPropagation()}
      onClick={(event) => event.stopPropagation()}
    >
      <div className="mri3d-popover-head">
        <div className="mri3d-popover-title">
          <span className="mri3d-popover-swatch" style={{ backgroundColor: color }} aria-hidden="true" />
          {code && <span className="mri3d-popover-code">{code}</span>}
          <strong>{label}</strong>
        </div>
        <div className="mri3d-popover-head-right">
          <span className="mri3d-popover-category">{categoryLabel(region?.category)}</span>
          {pinned && onClose && (
            <button
              type="button"
              className="mri3d-popover-close"
              aria-label="关闭区域说明"
              onClick={onClose}
            >
              <X aria-hidden="true" />
            </button>
          )}
        </div>
      </div>

      <p className="mri3d-popover-note">{noteText}</p>

      {(anatomy || refSliceIndex !== undefined || (pinned && region?.defaultSeriesId && onOpenReferenceSlice)) && (
        <div className="mri3d-popover-meta">
          <div className="mri3d-popover-tags tabular-nums">
            {anatomy && <span>部位：{anatomy}</span>}
            {refSliceIndex !== undefined && (
              <span>
                参考：{refSeries ? `${refSeries.name} ` : ''}第 {refSliceIndex + 1} 层
              </span>
            )}
          </div>
          {pinned && region?.defaultSeriesId && onOpenReferenceSlice && (
            <button
              type="button"
              className="mri3d-popover-action"
              onClick={() => onOpenReferenceSlice(region.defaultSeriesId!, refSliceIndex)}
            >
              <Maximize2 aria-hidden="true" />
              <span>{referenceActionLabel}</span>
            </button>
          )}
        </div>
      )}
    </div>
  )

  return targetContainer ? createPortal(card, targetContainer) : card
}
