import { AlertCircle, Camera, CheckCircle2, Clock3, FileImage, FileText, FileUp, FolderOpen, RefreshCw, Settings2, Trash2, X, XCircle } from 'lucide-react'
import { Capacitor } from '@capacitor/core'
import { useRef, useState } from 'react'
import { Link } from 'react-router-dom'
import { ConfirmSheet } from '../components/ConfirmSheet'
import { ImagePreview } from '../components/ImagePreview'
import { PdfPreview } from '../components/PdfPreview'
import { SwipeableListItem } from '../components/SwipeableListItem'
import { canImportAndroidFolder, folderSourceToStoredImage, materializeStoredImage, pickAndroidImageFolder } from '../services/folderImport'
import { persistStoredImage } from '../services/imageStorage'
import { isLlmConfigured } from '../services/llmProviders'
import { prepareDicom, prepareImage, preparePdf } from '../services/images'
import { storedImageSource } from '../services/imageStorage'
import { useApp } from '../store/AppContext'
import { newId, type ExamRecord, type OcrQueueItem, type StoredImage } from '../types'

interface PreparationProgress {
  done: number
  total: number
  added: number
  skipped: number
  failed: number
}

const phaseLabel: Record<OcrQueueItem['phase'], string> = {
  waiting: '排队等待',
  extracting: '提取 PDF 文字',
  redacting: 'PaddleOCR 本地脱敏',
  recognizing: 'AI 识别中',
  saving: '写入本地数据库',
  done: '识别完成',
  error: '识别失败',
}

const directoryInputAttributes = { webkitdirectory: '', directory: '' }

function isImageFile(file: File) {
  return file.type.startsWith('image/') || /\.(?:jpe?g|png|webp)$/i.test(file.name)
}

function isPdfFile(file: File) {
  return file.type === 'application/pdf' || /\.pdf$/i.test(file.name)
}

function isDicomFile(file: File) {
  return file.type.toLowerCase().includes('dicom') || /\.(?:dcm|dicom)$/i.test(file.name)
}

function QueueRow({
  job,
  editMode,
  selected,
  onToggle,
  onEnterEdit,
  onRemove,
}: {
  job: OcrQueueItem
  editMode: boolean
  selected: boolean
  onToggle: () => void
  onEnterEdit: () => void
  onRemove: () => void
}) {
  const { retryOcrJob } = useApp()
  const previewSource = storedImageSource(job.image)
  const isPdf = job.image.mimeType === 'application/pdf' || /\.pdf$/i.test(job.image.name)
  return (
    <SwipeableListItem
      itemId={job.id}
      label={job.image.name}
      className={`ocr-job-row ${job.status}`}
      surfaceClassName={`ocr-job ${job.status}${editMode ? ' editing' : ''}`}
      editMode={editMode}
      onLongPress={job.status === 'processing' ? undefined : onEnterEdit}
      actions={[
        ...(job.status === 'failed' ? [{
          id: 'retry',
          label: '重试',
          accessibilityLabel: `重试 ${job.image.name}`,
          icon: <RefreshCw />,
          tone: 'primary' as const,
          onSelect: () => void retryOcrJob(job.id),
        }] : []),
        ...(job.status !== 'processing' ? [{
          id: 'remove',
          label: '移除',
          accessibilityLabel: `移除 ${job.image.name}`,
          icon: <Trash2 />,
          tone: 'danger' as const,
          onSelect: onRemove,
        }] : []),
      ]}
    >
      {editMode && <label className="ocr-job-select" aria-label={`选择 ${job.image.name}`}>
        <input type="checkbox" checked={selected} disabled={job.status === 'processing'} onChange={onToggle} />
      </label>}
      {previewSource && !isPdf
        ? <ImagePreview src={previewSource} alt={`待识别检查报告：${job.image.name}`} className="ocr-job-image" />
        : previewSource && isPdf
          ? <PdfPreview src={previewSource} name={job.image.name} className="ocr-job-image ocr-job-placeholder pdf" />
          : <div className={`ocr-job-image ocr-job-placeholder${isPdf ? ' pdf' : ''}`} aria-hidden="true">{isPdf ? <FileText /> : <FolderOpen />}</div>}
      <div className="ocr-job-body">
        <div className="ocr-job-heading">
          <span className="ocr-job-filename-wrap">
            <button
              type="button"
              className="ocr-job-filename"
              aria-label={`查看完整文件名：${job.image.name}`}
              aria-describedby={`ocr-filename-${job.id}`}
            >
              {job.image.name}
            </button>
            <span id={`ocr-filename-${job.id}`} className="ocr-job-filename-tooltip" role="tooltip">
              {job.image.name}
            </span>
          </span>
          <span className={`job-status ${job.status}`}>
            {job.status === 'processing' && <span className="spinner" />}
            {job.status === 'completed' && <CheckCircle2 />}
            {job.status === 'failed' && <XCircle />}
            {job.status === 'queued' && <Clock3 />}
            {phaseLabel[job.phase]}
          </span>
        </div>
        <div className="job-progress-line">
          <progress max="100" value={job.progress} aria-label={`${job.image.name} 处理进度`} />
          <span>{job.progress}%</span>
        </div>
        <small>
          {job.status === 'queued' ? '等待前面的文件完成' : job.attempts > 0 ? `已请求 ${job.attempts} 次` : '准备中'}
          {job.status === 'completed' && job.resultRecordIds.length > 0 ? ` · 写入 ${job.resultRecordIds.length} 份记录` : ''}
        </small>
        {job.error && <p className="job-error" role="alert">{job.error}</p>}
      </div>
    </SwipeableListItem>
  )
}

export function ImportPage() {
  const {
    preferences,
    ocrJobs,
    ocrQueueStats,
    enqueueOcrImage,
    retryAllFailedOcrJobs,
    removeOcrJob,
    saveRecord,
  } = useApp()
  const inputRef = useRef<HTMLInputElement>(null)
  const directoryRef = useRef<HTMLInputElement>(null)
  const cameraRef = useRef<HTMLInputElement>(null)
  const mriInputRef = useRef<HTMLInputElement>(null)
  const showWebDirectoryImport = !Capacitor.isNativePlatform()
  const showAndroidDirectoryImport = canImportAndroidFolder()
  const [preparing, setPreparing] = useState<PreparationProgress | null>(null)
  const [scanning, setScanning] = useState(false)
  const [dragOver, setDragOver] = useState(false)
  const [message, setMessage] = useState('')
  const [queueEditMode, setQueueEditMode] = useState(false)
  const [selectedJobIds, setSelectedJobIds] = useState<string[]>([])
  const [deletingJobIds, setDeletingJobIds] = useState<string[]>([])
  const [deleteBusy, setDeleteBusy] = useState(false)
  const [deleteError, setDeleteError] = useState('')
  const [mriImages, setMriImages] = useState<StoredImage[]>([])
  const [mriDate, setMriDate] = useState(() => new Date().toISOString().slice(0, 10))
  const [mriHospital, setMriHospital] = useState('')
  const [mriSummary, setMriSummary] = useState('')
  const [mriBusy, setMriBusy] = useState(false)
  const [mriSaving, setMriSaving] = useState(false)
  const [mriMessage, setMriMessage] = useState('')
  const [mriError, setMriError] = useState('')
  const llmConfigured = isLlmConfigured(preferences.llm)
  const activeCount = ocrQueueStats.queued + ocrQueueStats.processing
  const busy = scanning || Boolean(preparing)
  const removableJobIds = ocrJobs.filter((job) => job.status !== 'processing').map((job) => job.id)
  const allRemovableSelected = removableJobIds.length > 0 && removableJobIds.every((id) => selectedJobIds.includes(id))

  function enterQueueEditMode(id: string) {
    setQueueEditMode(true)
    setSelectedJobIds((current) => current.includes(id) ? current : [...current, id])
  }

  function exitQueueEditMode() {
    setQueueEditMode(false)
    setSelectedJobIds([])
  }

  async function confirmRemoveJobs() {
    setDeleteBusy(true)
    setDeleteError('')
    try {
      for (const id of deletingJobIds) await removeOcrJob(id)
      setDeletingJobIds([])
      exitQueueEditMode()
    } catch (error) {
      setDeleteError(error instanceof Error ? error.message : '移除任务失败，请重试')
    } finally {
      setDeleteBusy(false)
    }
  }

  async function selectFiles(files: FileList | null) {
    if (!files?.length) return
    const allFiles = Array.from(files)
    const selected = allFiles.filter((file) => isImageFile(file) || isPdfFile(file))
    const ignored = allFiles.length - selected.length
    if (!selected.length) {
      setMessage('所选位置中没有可导入的图片或 PDF。')
      return
    }
    const progress: PreparationProgress = { done: 0, total: selected.length, added: 0, skipped: 0, failed: 0 }
    setPreparing({ ...progress })
    setMessage('正在加入队列…')

    for (const file of selected) {
      try {
        const report = isPdfFile(file) ? await preparePdf(file) : await prepareImage(file)
        const added = await enqueueOcrImage(report)
        if (added) progress.added += 1
        else progress.skipped += 1
      } catch {
        progress.failed += 1
      } finally {
        progress.done += 1
        setPreparing({ ...progress })
      }
    }
    setMessage(`已加入 ${progress.added} 个文件${progress.skipped ? `，跳过 ${progress.skipped} 个重复` : ''}${ignored ? `，忽略 ${ignored} 个不支持格式` : ''}${progress.failed ? `，${progress.failed} 个读取失败` : ''}`)
    setPreparing(null)
  }

  async function selectMriFiles(files: FileList | null) {
    if (!files?.length) return
    const allFiles = Array.from(files)
    const selected = allFiles.filter((file) => isDicomFile(file) || isPdfFile(file) || isImageFile(file))
    const ignored = allFiles.length - selected.length
    if (!selected.length) {
      setMriMessage('所选位置中没有可导入的 DICOM、图片或 PDF 文件。')
      return
    }

    setMriBusy(true)
    setMriMessage('')
    setMriError('')
    const added: StoredImage[] = []
    const failures: string[] = []
    for (const file of selected) {
      try {
        const prepared = isDicomFile(file)
          ? await prepareDicom(file)
          : isPdfFile(file)
            ? await preparePdf(file)
            : await prepareImage(file)
        added.push(await persistStoredImage(prepared))
      } catch (error) {
        failures.push(`${file.name}: ${error instanceof Error ? error.message : '读取失败'}`)
      }
    }
    setMriImages((current) => [...current, ...added])
    setMriMessage(`已准备 ${added.length} 个文件${ignored ? `，忽略 ${ignored} 个不支持的文件` : ''}${failures.length ? `；${failures.join('；')}` : ''}`)
    setMriBusy(false)
  }

  async function saveMriRecord() {
    if (!mriImages.length) {
      setMriError('请先选择 MRI 原始影像或检查报告')
      return
    }
    setMriSaving(true)
    setMriError('')
    const now = new Date().toISOString()
    const id = newId()
    const record: ExamRecord = {
      id,
      reportType: '核磁检查',
      normalizedReportType: '核磁检查',
      sampleDate: mriDate,
      ...(mriHospital.trim() ? { hospital: mriHospital.trim() } : {}),
      ...(mriSummary.trim() ? { summary: mriSummary.trim() } : {}),
      indicators: [],
      images: mriImages,
      linkedEventIds: [],
      fingerprint: `mri-${id}`,
      ocrStatus: 'not_requested',
      ocrAttempts: 0,
      createdAt: now,
      updatedAt: now,
    }
    try {
      await saveRecord(record)
      setMriImages([])
      setMriHospital('')
      setMriSummary('')
      setMriMessage('MRI 检查记录已保存到本地记录。')
    } catch (error) {
      setMriError(error instanceof Error ? error.message : '保存 MRI 检查记录失败')
    } finally {
      setMriSaving(false)
    }
  }

  async function selectAndroidFolder() {
    setScanning(true)
    setMessage('正在扫描文件夹及子文件夹…')
    try {
      const result = await pickAndroidImageFolder()
      if (result.cancelled) {
        setMessage('已取消选择文件夹。')
        return
      }
      if (!result.files.length) {
        const folder = result.folderName ? `“${result.folderName}”` : '文件夹'
        setMessage(`${folder}及其子文件夹中没有可导入的图片。`)
        return
      }
      const progress: PreparationProgress = { done: 0, total: result.files.length, added: 0, skipped: 0, failed: 0 }
      setPreparing({ ...progress })
      for (const source of result.files) {
        try {
          // Copy into app-private storage while the SAF grant is definitely
          // valid. Queued jobs and later LAN sync must not depend on the
          // original folder permission still existing.
          const durable = await persistStoredImage(await materializeStoredImage(folderSourceToStoredImage(source)))
          const added = await enqueueOcrImage(durable)
          if (added) progress.added += 1
          else progress.skipped += 1
        } catch {
          progress.failed += 1
        } finally {
          progress.done += 1
          setPreparing({ ...progress })
        }
      }
      const folder = result.folderName ? `“${result.folderName}”` : '文件夹'
      setMessage(`${folder}扫描到 ${result.files.length} 张图片，已加入 ${progress.added} 张${progress.skipped ? `，跳过 ${progress.skipped} 张重复` : ''}${progress.failed ? `，${progress.failed} 张失败` : ''}`)
    } catch (error) {
      setMessage(error instanceof Error ? error.message : '文件夹扫描失败，请重试。')
    } finally {
      setPreparing(null)
      setScanning(false)
    }
  }

  return (
    <>
      <div className="import-layout">
        <section
          className={`upload-card card${dragOver ? ' dragging' : ''}`}
          aria-labelledby="report-upload-title"
          onDragOver={(event) => {
            if (busy || !Array.from(event.dataTransfer.types).includes('Files')) return
            event.preventDefault()
            event.dataTransfer.dropEffect = 'copy'
            if (!dragOver) setDragOver(true)
          }}
          onDragLeave={(event) => {
            if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDragOver(false)
          }}
          onDrop={(event) => {
            event.preventDefault()
            setDragOver(false)
            if (!busy) void selectFiles(event.dataTransfer.files)
          }}
        >
          <div className="section-heading">
            <h2 id="report-upload-title">导入检查报告</h2>
          </div>
          <input ref={inputRef} className="sr-only" type="file" accept="image/*,application/pdf,.pdf" multiple onChange={(event) => { void selectFiles(event.target.files); event.target.value = '' }} />
          {showWebDirectoryImport && <input ref={directoryRef} className="sr-only" type="file" accept="image/*" multiple {...directoryInputAttributes} onChange={(event) => { void selectFiles(event.target.files); event.target.value = '' }} />}
          <input ref={cameraRef} className="sr-only" type="file" accept="image/*" capture="environment" onChange={(event) => { void selectFiles(event.target.files); event.target.value = '' }} />
          <div className="source-actions" aria-label="导入方式">
            <div className="source-action-item">
              <button className="icon-button tonal" aria-label="拍照导入" title="拍照导入" disabled={busy} onClick={() => cameraRef.current?.click()}><Camera aria-hidden="true" /></button>
              <span aria-hidden="true">拍照</span>
            </div>
            <div className="source-action-item">
              <button className="icon-button primary" aria-label="选择图片/PDF" title="选择图片/PDF" disabled={busy} onClick={() => inputRef.current?.click()}><FileUp aria-hidden="true" /></button>
              <span aria-hidden="true">图片 / PDF</span>
            </div>
            {showWebDirectoryImport && <div className="source-action-item">
              <button className="icon-button" aria-label="导入文件夹" title="导入文件夹" disabled={busy} onClick={() => directoryRef.current?.click()}><FolderOpen aria-hidden="true" /></button>
              <span aria-hidden="true">文件夹</span>
            </div>}
            {showAndroidDirectoryImport && <div className="source-action-item">
              <button className="icon-button" aria-label="扫描文件夹" title="扫描文件夹" disabled={busy} onClick={() => void selectAndroidFolder()}><FolderOpen aria-hidden="true" /></button>
              <span aria-hidden="true">文件夹</span>
            </div>}
          </div>

          {!llmConfigured && <div className="llm-setup-callout callout warning" role="alert">
            <AlertCircle />
            <span><strong>识别检查报告前需要配置 LLM</strong><small>可先加入队列，配置后自动开始识别。</small></span>
            <Link className="button secondary llm-setup-link" to="/settings#llm-settings" aria-label="去配置 LLM"><Settings2 aria-hidden="true" />去配置</Link>
          </div>}

          {scanning && !preparing && <div className="preparation-progress" role="status"><div><span className="spinner" /><strong>正在扫描文件夹及子文件夹</strong></div></div>}

          {preparing && <div className="preparation-progress" role="status">
            <div><span className="spinner" /><strong>正在准备文件 {preparing.done}/{preparing.total}</strong><span>{Math.round(preparing.done / preparing.total * 100)}%</span></div>
            <progress max={preparing.total} value={preparing.done} aria-label="文件准备进度" />
          </div>}
          {message && <div className="status-message dismissible" role="status"><FileImage /><span>{message}</span><button type="button" className="icon-button status-dismiss" aria-label="关闭提示" onClick={() => setMessage('')}><X aria-hidden="true" /></button></div>}
          {ocrQueueStats.total > 0 && <section className="queue-summary" aria-label="OCR 总体进度">
            <div className="section-heading">
              <h2>{activeCount > 0 ? `正在处理 ${ocrQueueStats.completed + ocrQueueStats.failed + 1}/${ocrQueueStats.total}` : '识别队列'}</h2>
              <strong>{ocrQueueStats.progress}%</strong>
            </div>
            <progress max="100" value={ocrQueueStats.progress} />
            <div className="queue-counts">
              <span><i className="queued" />等待 {ocrQueueStats.queued}</span>
              <span><i className="processing" />处理中 {ocrQueueStats.processing}</span>
              <span><i className="completed" />完成 {ocrQueueStats.completed}</span>
              <span><i className="failed" />失败 {ocrQueueStats.failed}</span>
            </div>
            {ocrQueueStats.failed > 0 && <div className="queue-actions">
              <button className="button secondary" onClick={() => void retryAllFailedOcrJobs()}><RefreshCw />重试全部失败项</button>
            </div>}
          </section>}

          {queueEditMode && <div className="list-edit-toolbar" aria-label="批量管理识别任务">
            <label className="selection-control">
              <input type="checkbox" checked={allRemovableSelected} onChange={(event) => setSelectedJobIds(event.target.checked ? removableJobIds : [])} />
              <span>全选</span>
            </label>
            <span>已选 {selectedJobIds.length} 项</span>
            <button type="button" className="button danger ghost" disabled={!selectedJobIds.length} onClick={() => setDeletingJobIds(selectedJobIds)}><Trash2 />移除</button>
            <button type="button" className="text-button" onClick={exitQueueEditMode}>完成</button>
          </div>}
          <div className="ocr-job-list" aria-live="polite">
            {ocrJobs.map((job) => <QueueRow
              key={job.id}
              job={job}
              editMode={queueEditMode}
              selected={selectedJobIds.includes(job.id)}
              onToggle={() => setSelectedJobIds((current) => current.includes(job.id) ? current.filter((id) => id !== job.id) : [...current, job.id])}
              onEnterEdit={() => enterQueueEditMode(job.id)}
              onRemove={() => setDeletingJobIds([job.id])}
            />)}
          </div>
          {ocrJobs.length === 0 && !preparing && <div className="empty-queue"><FileImage /><h2>还没有识别任务</h2><p>选择图片或 PDF 后将在后台自动识别。</p></div>}
        </section>

        <section className="upload-card card mri-upload-card" aria-labelledby="mri-upload-title">
          <div className="section-heading">
            <h2 id="mri-upload-title">导入 MRI 影像</h2>
            {mriImages.length > 0 && <span className="muted-text">已选 {mriImages.length} 个文件</span>}
          </div>
          <p className="muted-text">支持 DICOM 原片与对应报告，合并保存为一条记录。</p>
          <input
            ref={mriInputRef}
            className="sr-only"
            type="file"
            accept=".dcm,.dicom,application/dicom,image/*,application/pdf,.pdf"
            multiple
            onChange={(event) => { void selectMriFiles(event.target.files); event.target.value = '' }}
          />
          <div className="mri-picker-row">
            <button type="button" className="button secondary" disabled={mriBusy || mriSaving} onClick={() => mriInputRef.current?.click()}><FileUp />选择 DICOM、图片或 PDF</button>
          </div>
          {mriImages.length > 0 && <>
            <ul className="mri-file-list">{mriImages.map((image, index) => (
              <li key={`${image.id}-${index}`}><span>{image.name}</span><small>{image.mimeType === 'application/dicom' ? 'DICOM' : image.mimeType}</small><button type="button" className="text-button" aria-label={`移除 ${image.name}`} onClick={() => setMriImages((current) => current.filter((_, itemIndex) => itemIndex !== index))}>移除</button></li>
            ))}</ul>
            <div className="mri-record-fields">
              <label>检查日期<input type="date" value={mriDate} onChange={(event) => setMriDate(event.target.value)} /></label>
              <label>医院（可选）<input value={mriHospital} onChange={(event) => setMriHospital(event.target.value)} /></label>
              <label>备注（可选）<textarea rows={2} value={mriSummary} onChange={(event) => setMriSummary(event.target.value)} /></label>
            </div>
            <button type="button" className="button primary" disabled={mriBusy || mriSaving} onClick={() => void saveMriRecord()}>
              {mriSaving ? <span className="spinner" /> : <CheckCircle2 />}保存 MRI 检查记录
            </button>
          </>}
          {mriBusy && <p className="status-message" role="status"><span className="spinner" />正在读取 MRI 文件…</p>}
          {mriMessage && <div className="status-message dismissible" role="status"><span>{mriMessage}</span><button type="button" className="icon-button status-dismiss" aria-label="关闭 MRI 提示" onClick={() => setMriMessage('')}><X aria-hidden="true" /></button></div>}
          {mriError && <p className="form-error" role="alert">{mriError}</p>}
        </section>
      </div>
      {deletingJobIds.length > 0 && <ConfirmSheet
        title={deletingJobIds.length > 1 ? '批量移除识别任务' : '移除识别任务'}
        message={`确定移除选中的 ${deletingJobIds.length} 个任务吗？`}
        description="不影响已生成的检查记录。"
        busy={deleteBusy}
        error={deleteError}
        onCancel={() => { setDeletingJobIds([]); setDeleteError('') }}
        onConfirm={() => void confirmRemoveJobs()}
      />}
    </>
  )
}
