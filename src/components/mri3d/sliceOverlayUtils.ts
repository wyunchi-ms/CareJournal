import type { Mri3dMarkerData, Mri3dRegionSummary, Mri3dSeriesSummary, Mri3dSliceSeriesData } from '../../types'
import { projectWorldPointToSlice } from '../../services/mri3dProtocol'

export function planeLabel(plane?: Mri3dSeriesSummary['plane']): string {
  if (plane === 'axial') return '轴位'
  if (plane === 'sagittal') return '矢状位'
  if (plane === 'coronal') return '冠状位'
  if (plane === 'paired') return '配对对比'
  return ''
}

/**
 * Computes exact pixel coordinates inside an `object-fit: contain` image box.
 * Also works accurately when the element has CSS transform (translate3d + scale),
 * because getBoundingClientRect() returns the transformed bounding box.
 */
export function clientPointToSlicePixel(
  clientX: number,
  clientY: number,
  rect: DOMRect,
  width: number,
  height: number,
): { x: number; y: number } | null {
  if (rect.width <= 0 || rect.height <= 0 || width <= 0 || height <= 0) return null
  const scale = Math.min(rect.width / width, rect.height / height)
  const drawW = width * scale
  const drawH = height * scale
  const offsetX = (rect.width - drawW) / 2
  const offsetY = (rect.height - drawH) / 2
  const localX = clientX - rect.left - offsetX
  const localY = clientY - rect.top - offsetY
  if (localX < 0 || localX > drawW || localY < 0 || localY > drawH) return null
  return {
    x: Math.max(0, Math.min(width - 1, localX / scale)),
    y: Math.max(0, Math.min(height - 1, localY / scale)),
  }
}

export interface SliceContourOverlay {
  regionId: string
  code?: string
  label?: string
  color: string
  pointsAttr: string
}

export interface SliceMarkerOverlay extends Mri3dMarkerData {
  px: number
  py: number
  isNear: boolean
  inFrame: boolean
}

export interface SliceFocusCrosshair {
  px: number
  py: number
  isNear: boolean
}

export interface SliceOverlayData {
  contours: SliceContourOverlay[]
  projMarkers: SliceMarkerOverlay[]
  focusCrosshair: SliceFocusCrosshair | null
}

export function buildSliceOverlays(params: {
  series: Mri3dSliceSeriesData
  sliceIndex: number
  showOverlays: boolean
  markers: Mri3dMarkerData[]
  regions: Mri3dRegionSummary[]
  selectedRegionId: string | null
  focusWorldPoint: [number, number, number] | null
}): SliceOverlayData {
  const { series, sliceIndex, showOverlays, markers, regions, selectedRegionId, focusWorldPoint } = params

  const contours: SliceContourOverlay[] = []
  const contourRegionIds = new Set<string>()
  const pointProjections: SliceMarkerOverlay[] = []

  if (series.projections && showOverlays) {
    for (let i = 0; i < series.projections.length; i += 1) {
      const proj = series.projections[i]
      if (proj.sliceIndex !== sliceIndex) continue
      const region = regions.find((r) => r.id === proj.regionId)
      const color = proj.color || region?.color || '#ef4444'
      if (proj.contour && proj.contour.length >= 3) {
        contourRegionIds.add(proj.regionId)
        contours.push({
          regionId: proj.regionId,
          code: proj.code || region?.code,
          label: proj.label || region?.label,
          color,
          pointsAttr: proj.contour.map((pt) => `${pt[0].toFixed(1)},${pt[1].toFixed(1)}`).join(' '),
        })
      } else {
        const inFrame = proj.x >= -10 && proj.x <= series.width + 10 && proj.y >= -10 && proj.y <= series.height + 10
        if (inFrame) {
          pointProjections.push({
            id: `proj-${proj.regionId}-${i}`,
            regionId: proj.regionId,
            code: proj.code || region?.code,
            label: proj.label || region?.label || proj.regionId,
            color,
            point: [0, 0, 0],
            px: proj.x,
            py: proj.y,
            isNear: true,
            inFrame: true,
          })
        }
      }
    }
  }

  const stepMm = Math.max(1, Math.hypot(series.dz[0], series.dz[1], series.dz[2]))
  const nearThresholdMm = Math.max(10, stepMm * 2.5)
  const markerRegionIds = new Set<string>()
  const projMarkers: SliceMarkerOverlay[] = (showOverlays && markers.length > 0)
    ? markers
        .map((marker) => {
          const proj = projectWorldPointToSlice(series, marker.point, sliceIndex)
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

  for (const m of projMarkers) markerRegionIds.add(m.regionId)
  for (const pp of pointProjections) {
    if (!markerRegionIds.has(pp.regionId) && !contourRegionIds.has(pp.regionId)) {
      projMarkers.push(pp)
    }
  }

  let focusCrosshair: SliceFocusCrosshair | null = null
  if (focusWorldPoint) {
    const proj = projectWorldPointToSlice(series, focusWorldPoint, sliceIndex)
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
