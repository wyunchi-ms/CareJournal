import { X } from 'lucide-react'
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { isHarmonyPlatform } from '../platform/harmonyBridge'
import { DICOM_READ_CONCURRENCY } from '../services/cloudSync'
import { createDicomReader } from '../services/dicomSource'
import { useApp } from '../store/AppContext'
import type { Mri3dModel, StoredImage } from '../types'
import { APP_BUILD } from '../version'
import { isTopModal, registerModal, unregisterModal } from './modalStack'
import './mri3d/mri3d.css'

const Mri3dViewportPane = lazy(() => import('./mri3d/Mri3dViewportPane'))
const modelThumbnailCache = new Map<string, string>()

function modelThumbKey(model: Mri3dModel): string {
  return `${model.id}:${model.updatedAt ?? ''}`
}

function useSafeApp() {
  try {
    return useApp()
  } catch {
    return null
  }
}

export interface OhifExam {
  id: string
  date: string
  title: string
  bodyRegion: string
  images: StoredImage[]
}

interface OhifMriModelMeta {
  id: string
  title: string
  scope: Mri3dModel['scope']
  regionCount: number
  thumbnailUrl?: string
}

function escapeAttrValue(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')
}

export function OhifViewer({ images, archive, recordId, onClose }: {
  images: StoredImage[]
  archive?: { initialId: string; exams: OhifExam[] }
  recordId?: string
  onClose: () => void
}) {
  const app = useSafeApp()
  const [modalId] = useState(() => Symbol('ohif-viewer'))
  const initialExamId = archive?.initialId ?? recordId
  const initialExam = archive?.exams.find((item) => item.id === initialExamId)
  const allModels = useMemo(() => app?.mriModels ?? [], [app?.mriModels])
  const catalog = useMemo(() => {
    return archive?.exams.map(({ id, date, title, bodyRegion }) => ({
      id,
      date,
      title,
      bodyRegion,
      has3d: allModels.some((model) => model.linkedRecordIds.includes(id)),
    }))
  }, [allModels, archive])

  useEffect(() => {
    const previousOverflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    registerModal(modalId, onClose)
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && isTopModal(modalId)) onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('keydown', onKey)
      unregisterModal(modalId)
      document.body.style.overflow = previousOverflow
    }
  }, [modalId, onClose])

  return createPortal(<div className="pdf-preview-backdrop ohif-preview" role="dialog" aria-modal="true" aria-label="OHIF 影像阅片">
    <OhifStudy
      initialImages={initialExam?.images ?? images}
      initialExamId={initialExam?.id ?? recordId}
      archiveExams={archive?.exams}
      catalog={catalog}
      modalId={modalId}
      onClose={onClose}
      allModels={allModels}
    />
  </div>, document.body)
}

interface ExamStreamState {
  examId?: string
  images: StoredImage[]
  index: number
  readDicom: ReturnType<typeof createDicomReader>
}

function OhifStudy({ initialImages, initialExamId, archiveExams, catalog, modalId, onClose, allModels }: {
  initialImages: StoredImage[]
  initialExamId?: string
  archiveExams?: OhifExam[]
  catalog?: Array<Omit<OhifExam, 'images'> & { has3d?: boolean }>
  modalId: symbol
  onClose: () => void
  allModels: Mri3dModel[]
}) {
  const frame = useRef<HTMLIFrameElement>(null)
  const portRef = useRef<MessagePort | undefined>(undefined)
  const [error, setError] = useState('')
  const [connected, setConnected] = useState(false)
  const [opened, setOpened] = useState(false)
  const [progress, setProgress] = useState({ loaded: 0, loading: 0, failed: 0, queued: initialImages.length, total: initialImages.length })
  const [loadedExamIds, setLoadedExamIds] = useState<string[]>(() => (initialExamId ? [initialExamId] : []))
  const [viewportAssignments, setViewportAssignments] = useState<Record<string, string>>({})
  const [layoutTick, setLayoutTick] = useState(0)
  const [thumbTick, setThumbTick] = useState(0)
  const [viewportHosts, setViewportHosts] = useState<Record<string, { host: HTMLDivElement; doc: Document }>>({})
  const [viewportRects, setViewportRects] = useState<Record<string, { left: number; top: number; width: number; height: number }>>({})
  const hostsRef = useRef<Record<string, HTMLDivElement>>({})
  const viewerUrl = isHarmonyPlatform()
    ? new URL('https://carejournal-ohif.invalid/index.html?stream=4#/localbasic')
    : new URL(`./ohif/index.html?stream=4&v=${encodeURIComponent(APP_BUILD)}#/localbasic`, window.location.href)
  const { href, origin } = viewerUrl
  const nativeOrigin = `${viewerUrl.protocol}//${viewerUrl.host}`

  const toModelMeta = useCallback((m: Mri3dModel): OhifMriModelMeta => ({
    id: m.id,
    title: m.title,
    scope: m.scope,
    regionCount: m.regions?.length ?? 0,
    thumbnailUrl: modelThumbnailCache.get(modelThumbKey(m)),
  }), [])

  const { mriModelMetas, mriModelsByExam } = useMemo(() => {
    void thumbTick
    const byExam: Record<string, OhifMriModelMeta[]> = {}
    if (archiveExams) {
      for (const exam of archiveExams) {
        const linked = allModels.filter((m) => m.linkedRecordIds.includes(exam.id)).map(toModelMeta)
        if (linked.length) byExam[exam.id] = linked
      }
    }
    const initialList = initialExamId
      ? allModels.filter((m) => m.linkedRecordIds.includes(initialExamId)).map(toModelMeta)
      : []
    return { mriModelMetas: initialList, mriModelsByExam: byExam }
  }, [allModels, archiveExams, initialExamId, thumbTick, toModelMeta])

  const mriModelMetasRef = useRef<OhifMriModelMeta[]>(mriModelMetas)
  const mriModelsByExamRef = useRef<Record<string, OhifMriModelMeta[]>>(mriModelsByExam)

  useEffect(() => {
    mriModelMetasRef.current = mriModelMetas
    mriModelsByExamRef.current = mriModelsByExam
    portRef.current?.postMessage({
      type: 'mri-models',
      mriModels: mriModelMetas,
      ...(archiveExams ? { mriModelsByExam } : {}),
    })
  }, [archiveExams, mriModelMetas, mriModelsByExam])

  // Render real 3D model preview thumbnails offscreen for loaded exams
  const activeModelsForThumbnails = useMemo(() => {
    const idSet = new Set(loadedExamIds)
    return allModels.filter((model) => model.linkedRecordIds.some((id) => idSet.has(id)))
  }, [allModels, loadedExamIds])

  useEffect(() => {
    const pending = activeModelsForThumbnails.filter((model) => !modelThumbnailCache.has(modelThumbKey(model)))
    if (pending.length === 0) return
    const controller = new AbortController()
    void (async () => {
      try {
        const [{ loadModelSceneData }, { renderMri3dThumbnailDataUrl }] = await Promise.all([
          import('../services/mri3dAssetStore'),
          import('./mri3d/webglEngine'),
        ])
        for (const model of pending) {
          if (controller.signal.aborted) return
          try {
            const scene = await loadModelSceneData(model, { signal: controller.signal })
            if (controller.signal.aborted) return
            const dataUrl = renderMri3dThumbnailDataUrl({
              meshes: scene.meshes,
              traces: scene.bundle?.traces,
              defaultViews: scene.bundle?.defaultViews,
            })
            if (dataUrl) {
              modelThumbnailCache.set(modelThumbKey(model), dataUrl)
              setThumbTick((n) => n + 1)
            }
          } catch {
            // Keep placeholder thumbnail when model preview cannot be rendered
          }
        }
      } catch {
        // Ignore dynamic import failure
      }
    })()
    return () => controller.abort()
  }, [activeModelsForThumbnails])

  const catalogRef = useRef(catalog)
  useEffect(() => {
    catalogRef.current = catalog
  }, [catalog])

  useEffect(() => {
    let active = true
    let port: MessagePort | undefined
    let loading = 0
    let awaitingParse = 0
    let loaded = 0
    let failed = 0
    let total = initialImages.length
    const queuedExamIds = new Set<string>(initialExamId ? [initialExamId] : [])
    const streams: ExamStreamState[] = [{
      examId: archiveExams ? initialExamId : undefined,
      images: initialImages,
      index: 0,
      readDicom: createDicomReader(initialImages),
    }]
    const countQueued = () => streams.reduce((sum, s) => sum + (s.images.length - s.index), 0)
    const update = () => setProgress({ loaded, loading, failed, queued: countQueued(), total })
    const timeout = window.setTimeout(() => {
      active = false
      setError('OHIF 启动超时，请关闭后重试')
    }, 30_000)

    function connect(event: MessageEvent) {
      const child = frame.current?.contentWindow
      const localOrigin = event.origin === origin || (origin === 'null' && event.origin === nativeOrigin)
      const connection = event.ports[0]
      if (!active || !child || port || event.source !== child || !localOrigin
        || event.data?.type !== 'carejournal-ohif:ready' || !connection) return
      window.clearTimeout(timeout)
      port = connection
      portRef.current = connection
      setConnected(true)
      connection.onmessage = async ({ data }) => {
        if (!active) return
        if ((data?.type === 'escape' || data?.type === 'close') && isTopModal(modalId)) onClose()
        if (data?.type === 'opened') setOpened(true)
        if (data?.type === 'error') setError((message) => message || 'OHIF 无法打开本次检查的 DICOM 影像')
        if ((data?.type === 'load-exam' || data?.type === 'select-exam') && typeof data.id === 'string' && archiveExams) {
          const target = archiveExams.find((item) => item.id === data.id)
          if (!target || queuedExamIds.has(target.id)) return
          queuedExamIds.add(target.id)
          setLoadedExamIds((prev) => (prev.includes(target.id) ? prev : [...prev, target.id]))
          // Prioritize the newly requested comparison exam at the front of the read queue
          streams.unshift({
            examId: target.id,
            images: target.images,
            index: 0,
            readDicom: createDicomReader(target.images),
          })
          total += target.images.length
          update()
          connection.postMessage({ type: 'exam-stream', examId: target.id, total: target.images.length })
          return
        }
        if (data?.type === 'mri3d-assign' && typeof data.viewportId === 'string' && typeof data.modelId === 'string') {
          setViewportAssignments((prev) => {
            const next: Record<string, string> = {}
            for (const [vpId, assignedModelId] of Object.entries(prev)) {
              if (assignedModelId !== data.modelId) next[vpId] = assignedModelId
            }
            next[data.viewportId] = data.modelId
            return next
          })
          setLayoutTick((tick) => tick + 1)
          return
        }
        if (data?.type === 'mri3d-clear' && typeof data.viewportId === 'string') {
          setViewportAssignments((prev) => {
            if (!(data.viewportId in prev)) return prev
            const next = { ...prev }
            delete next[data.viewportId]
            return next
          })
          return
        }
        if (data?.type === 'mri3d-viewports' && Array.isArray(data.viewportIds)) {
          const valid = new Set<string>(data.viewportIds.filter((id: unknown): id is string => typeof id === 'string'))
          if (data.viewportRects && typeof data.viewportRects === 'object') {
            setViewportRects(data.viewportRects as Record<string, { left: number; top: number; width: number; height: number }>)
          }
          setViewportAssignments((prev) => {
            let changed = false
            const next: Record<string, string> = {}
            for (const [vpId, assignedModelId] of Object.entries(prev)) {
              if (valid.has(vpId)) next[vpId] = assignedModelId
              else changed = true
            }
            return changed ? next : prev
          })
          setLayoutTick((tick) => tick + 1)
          return
        }
        if (data?.type === 'parsed' && awaitingParse > 0) {
          awaitingParse -= 1
          loading -= 1
          if (data.ok === true) loaded += 1
          else failed += 1
          update()
          return
        }
        if (data?.type !== 'next' || loading >= DICOM_READ_CONCURRENCY) return
        const stream = streams.find((s) => s.index < s.images.length)
        if (!stream) return
        const image = stream.images[stream.index++]
        loading += 1
        update()
        try {
          const bytes = await stream.readDicom(image)
          if (!active) return
          awaitingParse += 1
          connection.postMessage({
            type: 'file',
            ...(stream.examId ? { examId: stream.examId } : {}),
            file: new File([bytes], image.name, { type: 'application/dicom' }),
          })
        } catch {
          if (active) {
            loading -= 1
            failed += 1
            update()
            connection.postMessage({
              type: 'skipped',
              ...(stream.examId ? { examId: stream.examId } : {}),
            })
          }
        }
      }
      connection.postMessage({
        type: 'connect',
        total: initialImages.length,
        concurrency: DICOM_READ_CONCURRENCY,
        mriModels: mriModelMetasRef.current,
        ...(catalogRef.current && initialExamId
          ? { catalog: catalogRef.current, examId: initialExamId, mriModelsByExam: mriModelsByExamRef.current }
          : {}),
      })
    }

    window.addEventListener('message', connect)
    return () => {
      active = false
      window.clearTimeout(timeout)
      window.removeEventListener('message', connect)
      port?.close()
      if (portRef.current === port) portRef.current = undefined
    }
  }, [archiveExams, initialExamId, initialImages, modalId, nativeOrigin, onClose, origin])

  // Sync portal host containers inside OHIF's same-origin viewport panes
  useEffect(() => {
    let iframeDoc: Document | null = null
    try {
      iframeDoc = frame.current?.contentDocument ?? null
    } catch {
      iframeDoc = null
    }
    if (!iframeDoc) return

    const assignedIds = new Set(Object.keys(viewportAssignments))
    for (const [vpId, existingHost] of Object.entries(hostsRef.current)) {
      if (!assignedIds.has(vpId) || !existingHost.isConnected) {
        existingHost.remove()
        delete hostsRef.current[vpId]
      }
    }

    const nextHosts: Record<string, { host: HTMLDivElement; doc: Document }> = {}
    for (const vpId of assignedIds) {
      const pane = iframeDoc.querySelector<HTMLElement>(`[data-viewport-id="${escapeAttrValue(vpId)}"]`)
      if (!pane) continue
      let host = hostsRef.current[vpId]
      if (!host || host.parentElement !== pane) {
        host?.remove()
        host = iframeDoc.createElement('div')
        host.className = 'cj-mri3d-viewport-host'
        host.setAttribute('data-cj-mri3d-viewport', vpId)
        pane.appendChild(host)
        hostsRef.current[vpId] = host
      }
      nextHosts[vpId] = { host, doc: iframeDoc }
    }
    setViewportHosts(nextHosts)
  }, [viewportAssignments, layoutTick])

  useEffect(() => {
    const hosts = hostsRef.current
    return () => {
      for (const host of Object.values(hosts)) {
        host.remove()
      }
    }
  }, [])

  return <div className="ohif-preview-stage" aria-busy={!connected && !error}>
      <div className="ohif-viewport-frame">
        <iframe ref={frame} src={href} title="OHIF DICOM 阅片器" sandbox="allow-scripts allow-same-origin" referrerPolicy="no-referrer" />
        {(!opened || error) && <button type="button" className="icon-button ohif-preview-close" autoFocus onClick={onClose}
          aria-label="关闭 DICOM 阅片" title="关闭"><X aria-hidden="true" /></button>}
        {(!connected || error) && <div className="ohif-preview-overlay">
          <div className="ohif-preview-feedback">
            {error ? <span className="pdf-preview-status error" role="alert">{error}</span>
              : <span className="pdf-preview-status" role="status"><span className="spinner" />正在启动 OHIF…</span>}
          </div>
        </div>}
        {Object.entries(viewportAssignments).map(([viewportId, modelId]) => {
          if (viewportHosts[viewportId]) return null
          const model = allModels.find((m) => m.id === modelId)
          const rect = viewportRects[viewportId]
          if (!model || !rect || rect.width < 24 || rect.height < 24) return null
          return (
            <div
              key={`mri3d-overlay-${viewportId}`}
              className="cj-mri3d-viewport-host cj-mri3d-cross-origin-host"
              style={{
                position: 'absolute',
                left: `${rect.left}px`,
                top: `${rect.top}px`,
                width: `${rect.width}px`,
                height: `${rect.height}px`,
                zIndex: 6,
              }}
            >
              <Suspense fallback={<div className="cj-mri3d-status"><span className="cj-mri3d-spinner" /><span>正在初始化 3D 视窗…</span></div>}>
                <Mri3dViewportPane
                  key={`${viewportId}:${model.id}`}
                  model={model}
                  portalDocument={document}
                  onSyncPoint={(payload) => {
                    portRef.current?.postMessage({
                      type: 'mri3d-sync-point',
                      sourceViewportId: viewportId,
                      ...payload,
                    })
                  }}
                  onSyncCamera={(payload) => {
                    portRef.current?.postMessage({
                      type: 'mri3d-sync-camera',
                      sourceViewportId: viewportId,
                      ...payload,
                    })
                  }}
                />
              </Suspense>
            </div>
          )
        })}
      </div>
      {Object.entries(viewportAssignments).map(([viewportId, modelId]) => {
        const entry = viewportHosts[viewportId]
        const model = allModels.find((m) => m.id === modelId)
        if (!entry || !model) return null
        return createPortal(
          <Suspense fallback={<div className="cj-mri3d-status"><span className="cj-mri3d-spinner" /><span>正在初始化 3D 视窗…</span></div>}>
            <Mri3dViewportPane
              key={`${viewportId}:${model.id}`}
              model={model}
              portalDocument={entry.doc}
              onSyncPoint={(payload) => {
                portRef.current?.postMessage({
                  type: 'mri3d-sync-point',
                  sourceViewportId: viewportId,
                  ...payload,
                })
              }}
              onSyncCamera={(payload) => {
                portRef.current?.postMessage({
                  type: 'mri3d-sync-camera',
                  sourceViewportId: viewportId,
                  ...payload,
                })
              }}
            />
          </Suspense>,
          entry.host,
          `mri3d-vp-${viewportId}`,
        )
      })}
      {connected && !error && (!opened || progress.loading > 0 || progress.queued > 0 || progress.failed > 0)
        && <div className="ohif-stream-status" role="status">
          <span>已加载 {progress.loaded} / {progress.total}</span>
          {progress.loading > 0 && <span className="ohif-stream-active"><span className="spinner" />加载中 {progress.loading}</span>}
          {progress.queued > 0 && <span className="ohif-stream-queued">待加载 {progress.queued}</span>}
          {progress.failed > 0 && <span className="ohif-stream-failed">失败 {progress.failed}</span>}
          <div className="ohif-stream-track" aria-hidden="true">
            {progress.loaded > 0 && <span className="ohif-stream-loaded" style={{ flexGrow: progress.loaded }} />}
            {progress.loading > 0 && <span className="ohif-stream-active" style={{ flexGrow: progress.loading }} />}
            {progress.queued > 0 && <span className="ohif-stream-queued" style={{ flexGrow: progress.queued }} />}
            {progress.failed > 0 && <span className="ohif-stream-failed" style={{ flexGrow: progress.failed }} />}
          </div>
        </div>}
    </div>
}
