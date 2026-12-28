import { Box, X } from 'lucide-react'
import { lazy, Suspense, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { isHarmonyPlatform } from '../platform/harmonyBridge'
import { DICOM_READ_CONCURRENCY } from '../services/cloudSync'
import { createDicomReader } from '../services/dicomSource'
import { useApp } from '../store/AppContext'
import type { Mri3dModel, StoredImage } from '../types'
import { isTopModal, registerModal, unregisterModal } from './modalStack'
import './mri3d/mri3d.css'

const Mri3dViewerModal = lazy(() => import('./mri3d/Mri3dViewerModal'))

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

export function OhifViewer({ images, archive, recordId, onClose }: {
  images: StoredImage[]
  archive?: { initialId: string; exams: OhifExam[] }
  recordId?: string
  onClose: () => void
}) {
  const app = useSafeApp()
  const [modalId] = useState(() => Symbol('ohif-viewer'))
  const [examId, setExamId] = useState(archive?.initialId ?? recordId)
  const [active3dModel, setActive3dModel] = useState<Mri3dModel | null>(null)
  const exam = archive?.exams.find((item) => item.id === examId)
  const catalog = useMemo(() => archive?.exams.map(({ id, date, title, bodyRegion }) => ({
    id, date, title, bodyRegion,
  })), [archive])

  const linkedModels = useMemo(() => {
    if (!app || !examId) return []
    return (app.mriModels ?? []).filter((model) => model.linkedRecordIds.includes(examId))
  }, [app, examId])

  const currentRecord = useMemo(
    () => (app && examId ? (app.records ?? []).find((r) => r.id === examId) : undefined),
    [app, examId],
  )

  const siblingRecords = useMemo(() => {
    if (!app || !active3dModel) return []
    const recs = app.records ?? []
    const catalogIds = catalog ? new Set(catalog.map((item) => item.id)) : null
    return active3dModel.linkedRecordIds
      .filter((id) => !catalogIds || catalogIds.has(id))
      .map((id) => recs.find((r) => r.id === id))
      .filter((r): r is NonNullable<typeof r> => Boolean(r))
  }, [active3dModel, app, catalog])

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

  const modelTrigger = linkedModels.length > 0 ? (
    <button
      type="button"
      className="ohif-mri3d-trigger"
      onClick={() => setActive3dModel(linkedModels[0])}
      title={`打开关联的 3D 核磁模型：${linkedModels[0].title}`}
    >
      <Box aria-hidden="true" />
      <span>3D 模型</span>
    </button>
  ) : null

  return createPortal(<div className="pdf-preview-backdrop ohif-preview" role="dialog" aria-modal="true" aria-label="OHIF 影像阅片">
    <OhifStudy key={exam?.id} images={exam?.images ?? images} examId={exam?.id}
      catalog={catalog} onSelectExam={setExamId} modalId={modalId} onClose={onClose}
      modelTrigger={modelTrigger} />
    {active3dModel && (
      <Suspense fallback={null}>
        <Mri3dViewerModal
          model={active3dModel}
          currentRecord={currentRecord}
          siblingRecords={siblingRecords}
          darkMode={app?.preferences.darkMode}
          onClose={() => setActive3dModel(null)}
          onOpenRecord={(rec) => {
            setActive3dModel(null)
            if (catalog?.some((item) => item.id === rec.id)) {
              setExamId(rec.id)
            }
          }}
        />
      </Suspense>
    )}
  </div>, document.body)
}

function OhifStudy({ images, examId, catalog, onSelectExam, modalId, onClose, modelTrigger }: {
  images: StoredImage[]
  examId?: string
  catalog?: Omit<OhifExam, 'images'>[]
  onSelectExam: (id: string) => void
  modalId: symbol
  onClose: () => void
  modelTrigger?: ReactNode
}) {
  const frame = useRef<HTMLIFrameElement>(null)
  const [error, setError] = useState('')
  const [connected, setConnected] = useState(false)
  const [opened, setOpened] = useState(false)
  const [progress, setProgress] = useState({ loaded: 0, loading: 0, failed: 0, queued: images.length })
  const viewerUrl = isHarmonyPlatform()
    ? new URL('https://carejournal-ohif.invalid/index.html?stream=3#/localbasic')
    : new URL('./ohif/index.html?stream=3#/localbasic', window.location.href)
  const { href, origin } = viewerUrl
  const nativeOrigin = `${viewerUrl.protocol}//${viewerUrl.host}`

  useEffect(() => {
    let active = true
    let port: MessagePort | undefined
    let index = 0
    let loading = 0
    let awaitingParse = 0
    let loaded = 0
    let failed = 0
    const readDicom = createDicomReader(images)
    const update = () => setProgress({ loaded, loading, failed, queued: images.length - index })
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
      setConnected(true)
      connection.onmessage = async ({ data }) => {
        if (!active) return
        if ((data?.type === 'escape' || data?.type === 'close') && isTopModal(modalId)) onClose()
        if (data?.type === 'opened') setOpened(true)
        if (data?.type === 'error') setError((message) => message || 'OHIF 无法打开本次检查的 DICOM 影像')
        if (data?.type === 'select-exam' && data.id !== examId && catalog?.some((item) => item.id === data.id)) {
          onSelectExam(data.id)
        }
        if (data?.type === 'parsed' && awaitingParse > 0) {
          awaitingParse -= 1
          loading -= 1
          if (data.ok === true) loaded += 1
          else failed += 1
          update()
          return
        }
        if (data?.type !== 'next' || loading >= DICOM_READ_CONCURRENCY || index >= images.length) return
        const image = images[index++]
        loading += 1
        update()
        try {
          const bytes = await readDicom(image)
          if (!active) return
          awaitingParse += 1
          connection.postMessage({
            type: 'file',
            file: new File([bytes], image.name, { type: 'application/dicom' }),
          })
        } catch {
          if (active) {
            loading -= 1
            failed += 1
            update()
            connection.postMessage({ type: 'skipped' })
          }
        }
      }
      connection.postMessage({ type: 'connect', total: images.length, concurrency: DICOM_READ_CONCURRENCY,
        ...(catalog && examId ? { catalog, examId } : {}) })
    }

    window.addEventListener('message', connect)
    return () => {
      active = false
      window.clearTimeout(timeout)
      window.removeEventListener('message', connect)
      port?.close()
    }
  }, [catalog, examId, images, modalId, nativeOrigin, onClose, onSelectExam, origin])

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
        {modelTrigger}
      </div>
      {connected && !error && (!opened || progress.loading > 0 || progress.queued > 0 || progress.failed > 0)
        && <div className="ohif-stream-status" role="status">
          <span>已加载 {progress.loaded} / {images.length}</span>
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
