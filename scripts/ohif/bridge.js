/* global window, document */

const assetBase = new URL('./', window.location.href).href
const narrowScreen = window.matchMedia('(max-width: 760px)').matches
const narrowPanelConfig = {
  routes: {
    0: { layoutInstance: { props: {
      leftPanelClosed: { $set: true },
      rightPanelClosed: { $set: true },
      rightPanels: { $set: [] },
    } } },
  },
}
console.time('scriptToView')
window.PUBLIC_URL = assetBase
window.config = {
  routerBasename: '/',
  showStudyList: false,
  showLoadingIndicator: true,
  showWarningMessageForCrossOrigin: false,
  maxNumberOfWebWorkers: 2,
  investigationalUseDialog: { option: 'never' },
  extensions: [],
  modes: [],
  modesConfiguration: narrowScreen ? {
    '@ohif/mode-basic': narrowPanelConfig,
    '@ohif/mode-longitudinal': narrowPanelConfig,
  } : {},
  customizationService: { 'ohif.captureViewportModal': { enabled: false } },
  dataSources: [{
    namespace: '@ohif/extension-default.dataSourcesModule.dicomlocal',
    sourceName: 'dicomlocal',
    configuration: { name: 'dicomlocal', friendlyName: 'CareJournal' },
  }],
  defaultDataSourceName: 'dicomlocal',
}

let port
let openRoute
let gridService
let ohifServices
const routeReady = new Promise(resolve => { openRoute = resolve })
const MRI3D_UID_PREFIX = 'cj-mri3d:'
const mri3dThumbSvg = encodeURIComponent(
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 128 114">' +
  '<defs><radialGradient id="bg" cx="50%" cy="46%" r="58%">' +
  '<stop offset="0%" stop-color="#1e293b"/>' +
  '<stop offset="100%" stop-color="#04070f"/></radialGradient></defs>' +
  '<rect width="128" height="114" fill="url(#bg)"/>' +
  '<ellipse cx="64" cy="52" rx="31" ry="26" fill="#334155" fill-opacity="0.62"/>' +
  '<ellipse cx="66" cy="48" rx="18" ry="13" fill="#475569" fill-opacity="0.5"/>' +
  '<circle cx="64" cy="55" r="5" fill="#f59e0b" fill-opacity="0.85"/>' +
  '</svg>'
)
const mri3dThumbUrl = `data:image/svg+xml;charset=utf-8,${mri3dThumbSvg}`
const activeMri3dViewports = new Map()
const mri3dListeners = new Set()
const examStates = new Map()
const expandedExams = new Set()
const studyToExam = new Map()
const seriesToExam = new Map()
let streamMessageHandler = null
let requestExamStream = null
let releaseFileCredit = null
let initialExamSeeded = false

function emitMri3dChange() {
  for (const listener of mri3dListeners) {
    try { listener() } catch { /* ignore */ }
  }
}

function handleIncomingPortMessage({ data }) {
  if (!data) return
  if (data.type === 'mri-models') {
    window.CareJournalOhif.mriModels = Array.isArray(data.mriModels) ? data.mriModels : []
    if (data.mriModelsByExam && typeof data.mriModelsByExam === 'object') {
      window.CareJournalOhif.mriModelsByExam = data.mriModelsByExam
    }
    emitMri3dChange()
    return
  }
  if (data.type === 'mri3d-clear' && typeof data.viewportId === 'string') {
    if (activeMri3dViewports.delete(data.viewportId)) emitMri3dChange()
    return
  }
  if (data.type === 'mri3d-sync-point') {
    window.CareJournalOhif.syncViewportsTo3dPoint(data)
    return
  }
  if (data.type === 'mri3d-sync-camera') {
    window.CareJournalOhif.syncViewportsTo3dCamera(data)
    return
  }
  streamMessageHandler?.(data)
}

function syncViewportsToParent() {
  if (!port || !gridService) return
  const state = gridService.getState?.()
  const viewportIds = state?.viewports ? [...state.viewports.keys()] : []
  let changed = false
  for (const vpId of [...activeMri3dViewports.keys()]) {
    if (!viewportIds.includes(vpId)) {
      activeMri3dViewports.delete(vpId)
      changed = true
    }
  }
  if (changed) emitMri3dChange()
  const viewportRects = {}
  for (const vpId of viewportIds) {
    const escaped = vpId.replace(/\\/g, '\\\\').replace(/"/g, '\\"')
    const el = document.querySelector(`[data-viewport-id="${escaped}"]`)
    if (el && typeof el.getBoundingClientRect === 'function') {
      const r = el.getBoundingClientRect()
      viewportRects[vpId] = { left: r.left, top: r.top, width: r.width, height: r.height }
    }
  }
  port.postMessage({ type: 'mri3d-viewports', viewportIds, viewportRects })
}

function createFileStream(initialExamId, initialTotal, concurrency) {
  const queue = []
  let wake
  let expected = initialTotal
  let requested = 0
  let inflight = 0
  let closed = false

  const pump = () => {
    while (!closed && requested < expected && inflight < concurrency) {
      requested += 1
      inflight += 1
      port.postMessage({ type: 'next' })
    }
  }

  const releaseCredit = () => {
    inflight = Math.max(0, inflight - 1)
    pump()
    if (!window.CareJournalOhif.catalog.length && requested >= expected && inflight === 0) wake?.()
  }
  releaseFileCredit = releaseCredit

  streamMessageHandler = (data) => {
    if (!data) return
    if (data.type === 'exam-stream' && typeof data.examId === 'string') {
      const total = Math.max(0, Number(data.total) || 0)
      const existing = examStates.get(data.examId)
      const state = existing || { status: 'loading', loaded: 0, failed: 0, total: 0 }
      state.total = total
      state.status = total > 0 ? 'loading' : 'loaded'
      examStates.set(data.examId, state)
      expected += total
      emitMri3dChange()
      pump()
      return
    }
    if (data.type !== 'file' && data.type !== 'skipped') return
    const examId = typeof data.examId === 'string' ? data.examId : initialExamId
    if (data.type === 'skipped') {
      if (examId) {
        const state = examStates.get(examId)
        if (state) {
          state.failed += 1
          finishExamIfComplete(examId, state)
        }
      }
      releaseCredit()
      return
    }
    queue.push({ file: data.file, examId })
    wake?.()
  }

  requestExamStream = (examId) => {
    if (!examId || examStates.has(examId)) return
    examStates.set(examId, { status: 'loading', loaded: 0, failed: 0, total: 0 })
    expandedExams.add(examId)
    emitMri3dChange()
    port?.postMessage({ type: 'load-exam', id: examId })
  }

  if (initialExamId) {
    examStates.set(initialExamId, {
      status: initialTotal > 0 ? 'loading' : 'loaded',
      loaded: 0,
      failed: 0,
      total: initialTotal,
    })
    expandedExams.add(initialExamId)
  }

  pump()

  async function* generator() {
    while (!closed) {
      if (!queue.length) {
        // Non-archive single study can terminate naturally once all expected files are processed
        if (!window.CareJournalOhif.catalog.length && requested >= expected && inflight === 0) break
        await new Promise(resolve => { wake = resolve })
        wake = undefined
        if (!queue.length) continue
      }
      const item = queue.shift()
      if (item) yield item
    }
  }

  return {
    stream: generator(),
    close() {
      closed = true
      if (releaseFileCredit === releaseCredit) releaseFileCredit = null
      wake?.()
    },
  }
}

function finishExamIfComplete(examId, state) {
  if (!state || state.total <= 0) return
  const processed = state.loaded + state.failed
  if (processed >= state.total) {
    state.status = 'loaded'
    if (examId === window.CareJournalOhif.examId && !initialExamSeeded) {
      notify('error')
    } else {
      window.CareJournalOhif.syncStreamingViewports()
    }
    emitMri3dChange()
  } else if (processed === 1 || processed % 15 === 0) {
    emitMri3dChange()
  }
}

function parseNumVec(value, expectedLen) {
  let parts
  if (Array.isArray(value)) parts = value.map(Number)
  else if (typeof value === 'string') parts = value.split('\\').map(Number)
  else return null
  if (parts.length < expectedLen) return null
  for (let i = 0; i < expectedLen; i += 1) {
    if (!Number.isFinite(parts[i])) return null
  }
  return parts.slice(0, expectedLen)
}

function dot3(a, b) {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
}

function cross3(a, b) {
  return [
    a[1] * b[2] - a[2] * b[1],
    a[2] * b[0] - a[0] * b[2],
    a[0] * b[1] - a[1] * b[0],
  ]
}

function normalize3(v) {
  const len = Math.hypot(v[0], v[1], v[2])
  if (!Number.isFinite(len) || len < 1e-8) return null
  return [v[0] / len, v[1] / len, v[2] / len]
}

function isAnatomicallyCompatible(modelScope, examRegion) {
  if (!modelScope || modelScope === 'combined' || modelScope === 'other' || !examRegion) return true
  if (modelScope === 'head' && /脊柱|颈椎|胸椎|腰椎|骶|spine/i.test(examRegion)) return false
  if (modelScope === 'spine' && /头|颅|脑|head|brain/i.test(examRegion)) return false
  return true
}

function extractStackGeometry(displaySet, imageIds) {
  const instances = Array.isArray(displaySet?.instances) ? displaySet.instances : []
  if (!imageIds?.length || imageIds.length < 2 || !instances.length) return null
  const byId = new Map()
  for (const inst of instances) {
    if (inst?.imageId) byId.set(inst.imageId, inst)
    if (inst?.url) byId.set(inst.url, inst)
  }
  const ordered = imageIds.map((id, idx) => byId.get(id) || (instances.length === imageIds.length ? instances[idx] : null))
  let refIop = null
  let refInst = null
  const ipps = ordered.map((inst) => {
    if (!inst) return null
    const ipp = parseNumVec(inst.ImagePositionPatient, 3)
    if (!refIop) {
      const iop = parseNumVec(inst.ImageOrientationPatient, 6)
      if (iop) {
        refIop = iop
        refInst = inst
      }
    }
    return ipp
  })
  if (!refIop) return null
  const row = normalize3([refIop[0], refIop[1], refIop[2]])
  const col = normalize3([refIop[3], refIop[4], refIop[5]])
  if (!row || !col) return null
  let normal = normalize3(cross3(row, col))
  if (!normal) return null

  let firstIdx = -1
  let lastIdx = -1
  for (let i = 0; i < ipps.length; i += 1) {
    if (!ipps[i]) continue
    if (firstIdx < 0) firstIdx = i
    lastIdx = i
  }
  if (firstIdx < 0 || lastIdx <= firstIdx) return null
  const sFirst = dot3(ipps[firstIdx], normal)
  const sLast = dot3(ipps[lastIdx], normal)
  if (sLast < sFirst) normal = [-normal[0], -normal[1], -normal[2]]

  const sValues = ipps.map((ipp) => (ipp ? dot3(ipp, normal) : null))
  let sMin = Infinity
  let sMax = -Infinity
  for (const val of sValues) {
    if (val === null) continue
    if (val < sMin) sMin = val
    if (val > sMax) sMax = val
  }
  const slabThickness = sMax - sMin
  if (!Number.isFinite(slabThickness) || slabThickness < 0.05) return null

  const rows = Number(refInst?.Rows) || 256
  const cols = Number(refInst?.Columns) || 256
  const ps = parseNumVec(refInst?.PixelSpacing, 2) || [1, 1]
  const widthMm = cols * ps[1]
  const heightMm = rows * ps[0]
  const firstIpp = ipps[firstIdx]
  const lastIpp = ipps[lastIdx]
  const stackCenter = [
    0.5 * (firstIpp[0] + lastIpp[0]) + 0.5 * widthMm * row[0] + 0.5 * heightMm * col[0],
    0.5 * (firstIpp[1] + lastIpp[1]) + 0.5 * widthMm * row[1] + 0.5 * heightMm * col[1],
    0.5 * (firstIpp[2] + lastIpp[2]) + 0.5 * widthMm * row[2] + 0.5 * heightMm * col[2],
  ]
  const stackRadius = 0.5 * Math.hypot(widthMm, heightMm, slabThickness)
  const avgStep = slabThickness / Math.max(1, lastIdx - firstIdx)
  return { normal, sValues, sMin, sMax, avgStep, stackCenter, stackRadius }
}

const COORD_CANDIDATES = [
  { map: (p) => [p[0], -p[2], p[1]], invNormal: (n) => [n[0], n[2], -n[1]] },
  { map: (p) => [p[0], p[2], p[1]], invNormal: (n) => [n[0], n[2], n[1]] },
  { map: (p) => [-p[0], p[2], p[1]], invNormal: (n) => [-n[0], n[2], n[1]] },
  { map: (p) => [p[0], p[1], p[2]], invNormal: (n) => [n[0], n[1], n[2]] },
]

function resolveCoordTransform(bounds, stackCenter, stackRadius, normal) {
  let modelCenter = bounds?.center
  let modelRadius = Number(bounds?.radius) || 0
  if ((!Array.isArray(modelCenter) || modelCenter.length !== 3) && Array.isArray(bounds?.min) && Array.isArray(bounds?.max)) {
    modelCenter = [
      0.5 * (bounds.min[0] + bounds.max[0]),
      0.5 * (bounds.min[1] + bounds.max[1]),
      0.5 * (bounds.min[2] + bounds.max[2]),
    ]
    if (!modelRadius) {
      modelRadius = 0.5 * Math.hypot(
        bounds.max[0] - bounds.min[0],
        bounds.max[1] - bounds.min[1],
        bounds.max[2] - bounds.min[2],
      )
    }
  }
  modelRadius = modelRadius || 80
  if (Array.isArray(modelCenter) && modelCenter.length === 3) {
    let best = null
    let bestDist = Infinity
    for (const candidate of COORD_CANDIDATES) {
      const mapped = candidate.map(modelCenter)
      const dist = Math.hypot(mapped[0] - stackCenter[0], mapped[1] - stackCenter[1], mapped[2] - stackCenter[2])
      if (dist + 1e-3 < bestDist) {
        bestDist = dist
        best = candidate
      }
    }
    if (best && bestDist <= Math.max(stackRadius, modelRadius) * 0.95) {
      const n3d = normalize3(best.invNormal(normal)) || [normal[0], normal[2], -normal[1]]
      return { exact: true, mapPoint: best.map, n3d }
    }
  }
  const n3d = normalize3([normal[0], normal[2], -normal[1]]) || normal
  return { exact: false, mapPoint: null, n3d }
}

function projectBoundsRange(bounds, axis) {
  const min = bounds?.min
  const max = bounds?.max
  if (!Array.isArray(min) || !Array.isArray(max)) return null
  let lo = Infinity
  let hi = -Infinity
  for (let ix = 0; ix < 2; ix += 1) {
    const x = ix === 0 ? min[0] : max[0]
    for (let iy = 0; iy < 2; iy += 1) {
      const y = iy === 0 ? min[1] : max[1]
      for (let iz = 0; iz < 2; iz += 1) {
        const z = iz === 0 ? min[2] : max[2]
        const proj = x * axis[0] + y * axis[1] + z * axis[2]
        if (proj < lo) lo = proj
        if (proj > hi) hi = proj
      }
    }
  }
  return hi > lo ? [lo, hi] : null
}

function nearestSliceIndex(sValues, targetS) {
  let bestIdx = -1
  let bestDiff = Infinity
  for (let i = 0; i < sValues.length; i += 1) {
    const val = sValues[i]
    if (val === null) continue
    const diff = Math.abs(val - targetS)
    if (diff < bestDiff) {
      bestDiff = diff
      bestIdx = i
    }
  }
  return bestIdx
}

function forEach2dStackViewport(sourceViewportId, modelScope, visitor) {
  const dsService = ohifServices?.displaySetService
  const csService = ohifServices?.cornerstoneViewportService
  if (!dsService || !csService || !gridService) return
  const vpIds = [...(gridService.getState?.()?.viewports?.keys?.() ?? [])]
  for (const vpId of vpIds) {
    if (vpId === sourceViewportId || activeMri3dViewports.has(vpId)) continue
    try {
      const vp = csService.getCornerstoneViewport?.(vpId)
      if (!vp || typeof vp.setImageIdIndex !== 'function' || typeof vp.getImageIds !== 'function') continue
      const imageIds = vp.getImageIds()
      if (!Array.isArray(imageIds) || imageIds.length < 2) continue
      const info = csService.getViewportInfo?.(vpId)
      const vpData = info?.getViewportData?.()
      const gridVp = gridService.getState?.()?.viewports?.get?.(vpId)
      const uid = (Array.isArray(vpData?.data) ? vpData.data[0]?.displaySetInstanceUID : vpData?.data?.displaySetInstanceUID)
        || gridVp?.displaySetInstanceUIDs?.[0]
      if (!uid) continue
      const displaySet = dsService.getDisplaySetByUID?.(uid)
      if (!displaySet) continue
      const examId = window.CareJournalOhif.examIdForDisplaySet(displaySet)
      const examRegion = examId
        ? window.CareJournalOhif.catalog.find((item) => item.id === examId)?.bodyRegion || ''
        : ''
      if (!isAnatomicallyCompatible(modelScope, examRegion)) continue
      visitor({ vpId, vp, imageIds, displaySet })
    } catch {
      // Ignore individual viewport errors so other panes stay synchronized
    }
  }
}

function jumpViewportToSlice(vp, targetIdx) {
  if (targetIdx < 0 || vp.getCurrentImageIdIndex?.() === targetIdx) return
  try {
    const res = vp.setImageIdIndex(targetIdx)
    if (res && typeof res.catch === 'function') res.catch(() => {})
  } catch {
    // Ignore transient viewport jump errors
  }
}

const notify = (type) => port?.postMessage({ type })

window.CareJournalOhif = {
  assetBase,
  notify,
  parsed(ok, examId) {
    port?.postMessage({ type: 'parsed', ok })
    releaseFileCredit?.()
    const targetId = examId || window.CareJournalOhif.examId
    if (ok && targetId === window.CareJournalOhif.examId) initialExamSeeded = true
    if (targetId) {
      const state = examStates.get(targetId)
      if (state) {
        if (ok) state.loaded += 1
        else state.failed += 1
        finishExamIfComplete(targetId, state)
      }
    }
  },
  mriModels: [],
  mriModelsByExam: {},
  isMri3dUid: (uid) => typeof uid === 'string' && uid.startsWith(MRI3D_UID_PREFIX),
  subscribeMri3d(listener) {
    mri3dListeners.add(listener)
    return () => { mri3dListeners.delete(listener) }
  },
  registerDatasetExam(studyUid, seriesUid, examId) {
    if (!examId) return
    if (seriesUid && !seriesToExam.has(seriesUid)) seriesToExam.set(seriesUid, examId)
    if (studyUid && !studyToExam.has(studyUid)) studyToExam.set(studyUid, examId)
  },
  examIdForDisplaySet(ds) {
    if (!ds) return undefined
    const uid = ds.displaySetInstanceUID
    const liveDs = uid ? ohifServices?.displaySetService?.getDisplaySetByUID?.(uid) : undefined
    const seriesUid = ds.SeriesInstanceUID || liveDs?.SeriesInstanceUID
    if (seriesUid && seriesToExam.has(seriesUid)) return seriesToExam.get(seriesUid)
    const studyUid = ds.StudyInstanceUID || ds.studyInstanceUid || liveDs?.StudyInstanceUID
    if (studyUid && studyToExam.has(studyUid)) return studyToExam.get(studyUid)
    return window.CareJournalOhif.examId
  },
  getExamState(examId) {
    return examStates.get(examId) || null
  },
  isExamExpanded(examId) {
    return expandedExams.has(examId)
  },
  toggleExamExpanded(examId) {
    if (!examId) return
    if (expandedExams.has(examId)) expandedExams.delete(examId)
    else expandedExams.add(examId)
    emitMri3dChange()
  },
  loadExam(examId) {
    if (!examId) return
    if (examStates.has(examId)) {
      window.CareJournalOhif.toggleExamExpanded(examId)
      return
    }
    requestExamStream?.(examId)
  },
  mri3dDisplaySets(examId) {
    const models = examId && window.CareJournalOhif.mriModelsByExam
      ? window.CareJournalOhif.mriModelsByExam[examId]
      : window.CareJournalOhif.mriModels
    if (!Array.isArray(models) || !models.length) return []
    return models.map((model) => {
      const uid = `${MRI3D_UID_PREFIX}${model.id}`
      return {
        displaySetInstanceUID: uid,
        description: model.title || '3D 核磁模型',
        seriesNumber: '3D',
        modality: '3D',
        numInstances: Number(model.regionCount) > 0 ? Number(model.regionCount) : 1,
        imageSrc: model.thumbnailUrl || mri3dThumbUrl,
        imageAltText: model.title || '3D 核磁模型',
        componentType: 'thumbnail',
        dragData: {
          type: 'displayset',
          displaySetInstanceUID: uid,
        },
      }
    })
  },
  displaySetsForExam(examId, allDisplaySets) {
    const mri3d = window.CareJournalOhif.mri3dDisplaySets(examId)
    const dicom = (allDisplaySets || []).filter(ds => {
      if (window.CareJournalOhif.isMri3dUid(ds?.displaySetInstanceUID)) return false
      return window.CareJournalOhif.examIdForDisplaySet(ds) === examId
    })
    return [...mri3d, ...dicom]
  },
  activeMri3dUids() {
    return [...new Set([...activeMri3dViewports.values()].map(id => `${MRI3D_UID_PREFIX}${id}`))]
  },
  handleMri3dDrop(viewportId, displaySetInstanceUID) {
    if (!viewportId) return false
    if (window.CareJournalOhif.isMri3dUid(displaySetInstanceUID)) {
      const modelId = displaySetInstanceUID.slice(MRI3D_UID_PREFIX.length)
      for (const [vpId, assignedId] of [...activeMri3dViewports.entries()]) {
        if (assignedId === modelId && vpId !== viewportId) {
          activeMri3dViewports.delete(vpId)
          port?.postMessage({ type: 'mri3d-clear', viewportId: vpId })
        }
      }
      activeMri3dViewports.set(viewportId, modelId)
      emitMri3dChange()
      syncViewportsToParent()
      port?.postMessage({ type: 'mri3d-assign', viewportId, modelId })
      return true
    }
    if (activeMri3dViewports.delete(viewportId)) {
      emitMri3dChange()
      port?.postMessage({ type: 'mri3d-clear', viewportId })
    }
    return false
  },
  toggleLeftPanel() {
    const toggle = document.querySelector('[data-cy="side-panel-header-left"]')
    if (toggle && typeof toggle.click === 'function') {
      toggle.click()
      window.requestAnimationFrame(syncViewportsToParent)
    }
  },
  collapseLeftPanelOnNarrow() {
    if (!window.matchMedia?.('(max-width: 760px)')?.matches) return
    if (!document.querySelector('[data-cy="studyBrowser-panel"]')) return
    const toggle = document.querySelector('[data-cy="side-panel-header-left"]')
    if (toggle && typeof toggle.click === 'function') {
      toggle.click()
      window.requestAnimationFrame(syncViewportsToParent)
    }
  },
  handleThumbnailClick(displaySetInstanceUID, onClickThumbnail, onDoubleClickThumbnail) {
    const isTouchOrNarrow = Boolean(
      window.matchMedia?.('(pointer: coarse)')?.matches || window.matchMedia?.('(max-width: 760px)')?.matches,
    )
    if (window.CareJournalOhif.isMri3dUid(displaySetInstanceUID)) {
      if (isTouchOrNarrow) {
        window.CareJournalOhif.handleMri3dDoubleClick(displaySetInstanceUID)
      }
      return true
    }
    if (isTouchOrNarrow && typeof onDoubleClickThumbnail === 'function') {
      window.CareJournalOhif.handleMri3dDoubleClick(displaySetInstanceUID)
      onDoubleClickThumbnail(displaySetInstanceUID)
      window.CareJournalOhif.collapseLeftPanelOnNarrow()
      return true
    }
    if (typeof onClickThumbnail === 'function') onClickThumbnail(displaySetInstanceUID)
    return false
  },
  handleMri3dClick(displaySetInstanceUID) {
    if (!window.CareJournalOhif.isMri3dUid(displaySetInstanceUID)) return false
    // Touch screens (Android / HarmonyOS phones & tablets) lack HTML5 drag-and-drop;
    // open the 3D model directly into the active viewport on single tap.
    if (window.matchMedia?.('(pointer: coarse)')?.matches || window.matchMedia?.('(max-width: 760px)')?.matches) {
      window.CareJournalOhif.handleMri3dDoubleClick(displaySetInstanceUID)
    }
    return true
  },
  handleMri3dDoubleClick(displaySetInstanceUID) {
    const state = gridService?.getState?.()
    const targetViewportId = gridService?.getActiveViewportId?.()
      || (state?.viewports ? [...state.viewports.keys()][0] : undefined)
    if (window.CareJournalOhif.isMri3dUid(displaySetInstanceUID)) {
      if (!targetViewportId) return false
      const assigned = window.CareJournalOhif.handleMri3dDrop(targetViewportId, displaySetInstanceUID)
      window.CareJournalOhif.collapseLeftPanelOnNarrow()
      return assigned
    }
    if (targetViewportId && activeMri3dViewports.delete(targetViewportId)) {
      emitMri3dChange()
      port?.postMessage({ type: 'mri3d-clear', viewportId: targetViewportId })
    }
    return false
  },
  async waitForRoute() {
    let timeout
    try {
      await Promise.race([routeReady, new Promise((_, reject) => {
        timeout = window.setTimeout(() => reject(new Error('OHIF viewer route timed out')), 30_000)
      })])
    } finally {
      window.clearTimeout(timeout)
    }
  },
  routeReady(services) {
    if (!port) return
    window.requestAnimationFrame(() => window.requestAnimationFrame(() => {
      ohifServices = services
      gridService = services.viewportGridService
      if (gridService?.subscribe && gridService?.EVENTS) {
        const onGridEvent = () => {
          window.requestAnimationFrame(syncViewportsToParent)
        }
        if (gridService.EVENTS.LAYOUT_CHANGED) gridService.subscribe(gridService.EVENTS.LAYOUT_CHANGED, onGridEvent)
        if (gridService.EVENTS.GRID_STATE_CHANGED) gridService.subscribe(gridService.EVENTS.GRID_STATE_CHANGED, onGridEvent)
      }
      window.addEventListener('resize', () => window.requestAnimationFrame(syncViewportsToParent))
      if (!window.__cjMobileDrawerDismissBound) {
        window.__cjMobileDrawerDismissBound = true
        document.addEventListener('pointerdown', (event) => {
          if (!window.matchMedia?.('(max-width: 760px)')?.matches) return
          const drawerPanel = document.querySelector('[data-panel]:has([data-cy="studyBrowser-panel"])')
          if (!drawerPanel) return
          const target = event.target
          if (target instanceof Element && (drawerPanel.contains(target) || target.closest('.cj-mobile-studies-btn'))) {
            return
          }
          event.stopPropagation()
          event.preventDefault()
          window.CareJournalOhif.collapseLeftPanelOnNarrow()
        }, true)
      }
      window.CareJournalOhif.collapseLeftPanelOnNarrow()
      openRoute()
      notify('opened')
      syncViewportsToParent()
    }))
  },
  syncStreamingViewports(onlyViewportId) {
    const dsService = ohifServices?.displaySetService
    const csService = ohifServices?.cornerstoneViewportService
    if (!dsService || !csService) return
    const ids = onlyViewportId
      ? [onlyViewportId]
      : [...(gridService?.getState?.()?.viewports?.keys?.() ?? [])]
    const invalidated = new Set()
    for (const vpId of ids) {
      const info = csService.getViewportInfo?.(vpId)
      const vpData = info?.getViewportData?.()
      const items = Array.isArray(vpData?.data) ? vpData.data : []
      for (const item of items) {
        const uid = item?.displaySetInstanceUID
        if (!uid || invalidated.has(uid)) continue
        const ds = dsService.getDisplaySetByUID?.(uid)
        const expected = ds?.instances?.length ?? 0
        const mounted = item?.imageIds?.length ?? 0
        const vp = csService.getCornerstoneViewport?.(vpId)
        const liveCount = typeof vp?.getImageIds === 'function' ? vp.getImageIds().length : mounted
        if (expected > 0 && (mounted < expected || liveCount < expected)) {
          invalidated.add(uid)
          dsService.setDisplaySetMetadataInvalidated?.(uid, true)
        }
      }
    }
  },
  syncViewportsTo3dPoint(payload) {
    if (!payload || !Array.isArray(payload.point) || payload.point.length !== 3) return
    const point = payload.point
    const bounds = payload.bounds
    forEach2dStackViewport(payload.sourceViewportId, payload.modelScope, ({ vp, imageIds, displaySet }) => {
      if (
        payload.preferDefaultSeries
        && payload.defaultSeriesId !== undefined
        && payload.defaultSeriesId !== null
        && Number.isInteger(payload.defaultSliceIndex)
        && String(displaySet.SeriesNumber) === String(payload.defaultSeriesId)
      ) {
        const clamped = Math.max(0, Math.min(imageIds.length - 1, payload.defaultSliceIndex))
        jumpViewportToSlice(vp, clamped)
        return
      }
      const geom = extractStackGeometry(displaySet, imageIds)
      if (!geom) return
      const xf = resolveCoordTransform(bounds, geom.stackCenter, geom.stackRadius, geom.normal)
      let targetS
      if (xf.exact && xf.mapPoint) {
        const pLps = xf.mapPoint(point)
        targetS = dot3(pLps, geom.normal)
        const margin = Math.max(30, geom.avgStep * 3)
        if (targetS < geom.sMin - margin || targetS > geom.sMax + margin) return
      } else {
        const range = projectBoundsRange(bounds, xf.n3d)
        if (!range) return
        const t = Math.max(0, Math.min(1, (dot3(point, xf.n3d) - range[0]) / Math.max(1e-4, range[1] - range[0])))
        targetS = geom.sMin + t * (geom.sMax - geom.sMin)
      }
      jumpViewportToSlice(vp, nearestSliceIndex(geom.sValues, targetS))
    })
  },
  syncViewportsTo3dCamera(payload) {
    if (!payload || !Array.isArray(payload.viewDirection) || payload.viewDirection.length !== 3) return
    const eyeDir = normalize3([-payload.viewDirection[0], -payload.viewDirection[1], -payload.viewDirection[2]])
    if (!eyeDir) return
    const bounds = payload.bounds
    forEach2dStackViewport(payload.sourceViewportId, payload.modelScope, ({ vp, imageIds, displaySet }) => {
      const geom = extractStackGeometry(displaySet, imageIds)
      if (!geom) return
      const xf = resolveCoordTransform(bounds, geom.stackCenter, geom.stackRadius, geom.normal)
      const alignment = dot3(eyeDir, xf.n3d)
      const u = Math.max(0, Math.min(1, 0.5 + 0.45 * alignment))
      const targetS = geom.sMin + u * (geom.sMax - geom.sMin)
      jumpViewportToSlice(vp, nearestSliceIndex(geom.sValues, targetS))
    })
  },
  fillGrid(added) {
    if (!gridService || !added?.length) return
    const { layout, isHangingProtocolLayout, viewports } = gridService.getState()
    if (!isHangingProtocolLayout || layout.numRows !== 2 || layout.numCols !== 2) return
    const initialExamId = window.CareJournalOhif.examId
    const initialSets = added.filter(set => {
      if (set.unsupported) return false
      if (!initialExamId) return true
      const owner = window.CareJournalOhif.examIdForDisplaySet(set)
      return !owner || owner === initialExamId
    })
    if (!initialSets.length) return
    const empty = [...viewports.values()].filter(viewport => !viewport.displaySetInstanceUIDs?.length)
    const updates = initialSets.slice(0, empty.length).map((set, index) => ({
      viewportId: empty[index].viewportId,
      displaySetInstanceUIDs: [set.displaySetInstanceUID],
    }))
    if (updates.length) gridService.setDisplaySetsForViewports(updates)
  },
  isConnected: () => Boolean(port),
  defaultGridProtocol(service, fallback) {
    if (!port || !window.matchMedia('(min-width: 1100px) and (min-height: 700px)').matches) return fallback
    const id = 'carejournal-2x2'
    const base = service.getProtocolById('default')
    const stage = base.stages[0]
    const first = stage.viewports[0]
    service.addProtocol(id, {
      ...base,
      id,
      name: '2×2',
      stages: [{
        ...stage,
        viewportStructure: { ...stage.viewportStructure, properties: { rows: 2, columns: 2 } },
        viewports: [first, ...[1, 2, 3].map(index => ({
          ...first,
          viewportOptions: { ...first.viewportOptions, viewportId: `carejournal-viewport-${index}` },
          displaySets: first.displaySets.map(set => ({ ...set, matchedDisplaySetsIndex: index })),
        }))],
      }],
    })
    return id
  },
  catalog: [],
  selectExam(id) {
    window.CareJournalOhif.loadExam(id)
  },
  connect(importFiles) {
    if (window.parent === window || port) return
    const channel = new MessageChannel()
    channel.port1.onmessage = ({ data }) => {
      if (data?.type !== 'connect') return
      port = channel.port1
      port.onmessage = handleIncomingPortMessage
      window.CareJournalOhif.catalog = Array.isArray(data.catalog) ? data.catalog : []
      window.CareJournalOhif.examId = data.examId
      window.CareJournalOhif.mriModels = Array.isArray(data.mriModels) ? data.mriModels : []
      window.CareJournalOhif.mriModelsByExam = data.mriModelsByExam && typeof data.mriModelsByExam === 'object'
        ? data.mriModelsByExam
        : {}
      const { stream, close } = createFileStream(data.examId, Math.max(0, Number(data.total) || 0), data.concurrency || 4)
      window.addEventListener('unload', close, { once: true })
      emitMri3dChange()
      importFiles(stream).catch(() => notify('error'))
    }
    // The parent can have an opaque origin in an embedded WebView. No data are sent here.
    window.parent.postMessage({ type: 'carejournal-ohif:ready' }, '*', [channel.port2])
  },
}

document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && !event.defaultPrevented) notify('escape')
})
