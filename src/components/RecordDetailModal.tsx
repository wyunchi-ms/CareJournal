import { ArrowDown, ArrowUp, Plus, RefreshCw, Save, Trash2, TrendingUp } from 'lucide-react'
import { useMemo, useState } from 'react'
import { REPORT_TYPES } from '../data/reportTypeAliases'
import { isDicomImage } from '../services/dicomSource'
import { sha256 } from '../services/images'
import { storedImageSource } from '../services/imageStorage'
import { editedIndicator, indicatorDraft, type IndicatorDraft } from '../services/indicatorEditing'
import {
  flagLabel,
  indicatorDirection,
  indicatorRangeFlag,
  isMriRecord,
  recordDisplayBodyRegion,
  recordDisplayTitle,
  recordDisplayType,
  referenceRangeText,
  resultText,
} from '../services/recordDisplay'
import { useApp } from '../store/AppContext'
import { newId, type ExamRecord, type LabIndicator } from '../types'
import { IndicatorTrendDetail } from './ChartDetail'
import { ChoicePicker } from './ChoicePicker'
import { ConfirmSheet } from './ConfirmSheet'
import { DicomPreview } from './DicomPreview'
import { HistoryCombobox } from './HistoryCombobox'
import { ImagePreview } from './ImagePreview'
import { DetailEditButton, Modal } from './Modal'
import type { OhifExam } from './OhifViewer'
import { PdfPreview } from './PdfPreview'
import { RecordIndicatorEditor } from './RecordIndicatorEditor'

export function buildMriExams(records: ExamRecord[]): OhifExam[] {
  return records
    .filter(isMriRecord)
    .sort((a, b) => b.sampleDate.localeCompare(a.sampleDate))
    .map((record) => ({
      id: record.id,
      date: record.sampleDate,
      title: recordDisplayTitle(record),
      bodyRegion: recordDisplayBodyRegion(record) ?? '',
      images: record.images.filter(isDicomImage),
    }))
    .filter((exam) => exam.images.length > 0)
}

export function RecordEditForm({ record, onCancel, onSaved }: { record: ExamRecord; onCancel: () => void; onSaved: (record: ExamRecord) => void }) {
  const { saveRecord, vocabulary } = useApp()
  const [form, setForm] = useState(() => ({
    reportType: record.reportType,
    normalizedReportType: recordDisplayType(record),
    sampleDate: record.sampleDate,
    hospital: record.hospital ?? '',
    department: record.department ?? '',
    summary: record.summary ?? '',
  }))
  const [indicators, setIndicators] = useState<IndicatorDraft[]>(() => record.indicators.map(indicatorDraft))
  const [error, setError] = useState('')
  const [saving, setSaving] = useState(false)
  const set = (key: keyof typeof form, value: string) => setForm((current) => ({ ...current, [key]: value }))
  const setIndicator = (id: string, changes: Partial<IndicatorDraft>) => setIndicators((current) => current.map((item) => item.id === id ? { ...item, ...changes } : item))

  async function submit(event: React.FormEvent) {
    event.preventDefault()
    setError('')
    if (!form.reportType.trim()) return setError('请输入医院原报告名称')
    const unnamed = indicators.find((item) => !item.normalizedName.trim())
    if (unnamed) return setError('请填写每一项指标的名称，或移除空白指标')
    setSaving(true)
    try {
      const normalizedIndicators = indicators.map((item) => editedIndicator(item, record.indicators.find((original) => original.id === item.id)))
      const now = new Date().toISOString()
      const fingerprintSource = [form.hospital.trim(), form.sampleDate, form.normalizedReportType, ...normalizedIndicators.map((item) => `${item.normalizedCode}:${item.rawValue}`)].join('|')
      const updated: ExamRecord = {
        ...record,
        reportType: form.reportType.trim(),
        normalizedReportType: form.normalizedReportType,
        sampleDate: form.sampleDate,
        hospital: form.hospital.trim() || undefined,
        department: form.department.trim() || undefined,
        summary: form.summary.trim() || undefined,
        indicators: normalizedIndicators,
        fingerprint: await sha256(fingerprintSource),
        updatedAt: now,
      }
      await saveRecord(updated)
      onSaved(updated)
    } catch (saveError) {
      setError(saveError instanceof Error ? saveError.message : '保存失败，请重试')
    } finally {
      setSaving(false)
    }
  }

  return <form className="record-edit-form" onSubmit={submit}>
    <section className="edit-section">
      <div className="edit-section-heading"><h3>报告信息</h3></div>
      <div className="form-grid">
        <ChoicePicker label="标准报告类型" options={REPORT_TYPES.map((item) => ({ value: item.label, label: item.label }))} value={form.normalizedReportType} onChange={(value) => set('normalizedReportType', value as string)} />
        <label>医院原报告名称<input value={form.reportType} onChange={(event) => set('reportType', event.target.value)} placeholder="例如：血细胞分析报告" /></label>
        <label>检查日期<input type="date" value={form.sampleDate} onChange={(event) => set('sampleDate', event.target.value)} /></label>
        <HistoryCombobox label="医院" value={form.hospital} onChange={(value) => set('hospital', value)} options={vocabulary.hospitals} placeholder="输入或选择历史医院" />
        <HistoryCombobox label="科室" value={form.department} onChange={(value) => set('department', value)} options={vocabulary.departments} placeholder="输入或选择历史科室" />
        <label className="full-width">报告结论<textarea rows={4} value={form.summary} onChange={(event) => set('summary', event.target.value)} placeholder="填写报告中的结论或描述" /></label>
      </div>
    </section>
    <section className="edit-section">
      <div className="edit-section-heading"><h3>指标明细 <small>{indicators.length} 项</small></h3><button type="button" className="icon-button tonal" aria-label="添加指标" title="添加指标" onClick={() => setIndicators((current) => [...current, { id: newId(), rawName: '', normalizedCode: 'OTHER', normalizedName: '', result: '', unit: '', referenceText: '' }])}><Plus aria-hidden="true" /></button></div>
      <div className="indicator-editor-list">
        {indicators.length === 0 && <p className="muted-text">这份报告暂时没有结构化指标。</p>}
        {indicators.map((item) => <RecordIndicatorEditor key={item.id} draft={item} original={record.indicators.find((original) => original.id === item.id)} onChange={(changes) => setIndicator(item.id, changes)} onRemove={() => setIndicators((current) => current.filter((candidate) => candidate.id !== item.id))} />)}
      </div>
    </section>
    {error && <p className="form-error" role="alert">{error}</p>}
    <div className="form-actions record-edit-actions"><span className="spacer" /><button type="button" className="button secondary" onClick={onCancel} disabled={saving}>取消</button><button className="button primary" type="submit" disabled={saving}><Save />{saving ? '保存中…' : '保存修改'}</button></div>
  </form>
}

export function RecordDetail({ record, mriExams, onClose, onRecognized, onOpenRecord }: { record: ExamRecord; mriExams: OhifExam[]; onClose: () => void; onRecognized: (record: ExamRecord) => void; onOpenRecord: (record: ExamRecord) => void }) {
  const { deleteRecord, rerecognizeRecord, readOnlyShare } = useApp()
  const [deleteConfirming, setDeleteConfirming] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const [deleteError, setDeleteError] = useState('')
  const [recognizing, setRecognizing] = useState(false)
  const [recognizeError, setRecognizeError] = useState('')
  const [trendIndicator, setTrendIndicator] = useState<LabIndicator | null>(null)
  const dicomImages = useMemo(() => record.images.filter(isDicomImage), [record.images])
  const reportImages = record.images.filter((image) => !isDicomImage(image))
  const mri = isMriRecord(record)
  const bodyRegion = recordDisplayBodyRegion(record)
  const viewer = dicomImages.length > 0 && <DicomPreview key={record.id} images={dicomImages} recordId={record.id}
    archive={mri ? { initialId: record.id, exams: mriExams } : undefined} />
  const reportFiles = reportImages.length > 0 && <div className="image-gallery">{reportImages.map((image) => {
    const source = storedImageSource(image)
    if (image.mimeType === 'application/pdf' || /\.pdf$/i.test(image.name)) {
      return <PdfPreview key={image.id} src={source} image={image} name={image.name} description="PDF 检查报告" className="record-pdf-file" />
    }
    return <ImagePreview key={image.id} src={source} image={image} alt={`检查报告：${image.name}`} />
  })}</div>

  async function confirmDelete() {
    setDeleting(true)
    setDeleteError('')
    try {
      await deleteRecord(record.id)
      onClose()
    } catch (error) {
      setDeleteError(error instanceof Error ? error.message : '删除失败，请重试')
      setDeleting(false)
    }
  }

  async function recognizeAgain() {
    setRecognizing(true)
    setRecognizeError('')
    try {
      const updated = await rerecognizeRecord(record.id)
      onRecognized(updated)
    } catch (error) {
      setRecognizeError(error instanceof Error ? error.message : '重新识别失败，请重试')
    } finally {
      setRecognizing(false)
    }
  }

  return <div className="record-detail">
    <div className="detail-summary"><div><span>检查日期</span><strong className="tabular-nums">{record.sampleDate || '日期未识别'}</strong></div><div><span>医院</span><strong title={record.hospital || '未记录'}>{record.hospital || '未记录'}</strong></div>{bodyRegion && <div><span>检查部位</span><strong>{bodyRegion}</strong></div>}</div>
    {(!mri || record.indicators.length > 0) && <section>
      <div className="record-section-heading"><h3>指标明细 <small className="tabular-nums">{record.indicators.length} 项</small></h3></div>
      {record.indicators.length ? <div className="indicator-table-wrap">
        <table className="indicator-table tabular-nums">
          <thead><tr><th>指标</th><th>结果</th><th>参考范围</th></tr></thead>
          <tbody>{record.indicators.map((item) => {
            const flag = indicatorRangeFlag(item)
            const direction = indicatorDirection(item)
            const DirectionIcon = direction === 'high' ? ArrowUp : direction === 'low' ? ArrowDown : null
            const label = flagLabel(flag)
            return <tr key={item.id} className={`indicator-row ${flag}`} aria-label={`${item.normalizedName}，${label || '状态未标记'}`} onClick={() => setTrendIndicator(item)}>
              <td title={item.rawName !== item.normalizedName ? `医院原始名称：${item.rawName}` : undefined}>
                <button type="button" className="indicator-trend-trigger" aria-label={`查看指标趋势：${item.normalizedName}`} onClick={(event) => { event.stopPropagation(); setTrendIndicator(item) }}>
                  <strong>{item.normalizedName}{item.unit && <span className="indicator-unit">（{item.unit}）</span>}</strong>
                  <TrendingUp className="indicator-trend-cue" aria-hidden="true" />
                </button>
              </td>
              <td>
                <span className="indicator-result">
                  <strong>{resultText(item)}</strong>
                  {DirectionIcon && <DirectionIcon className={`indicator-direction ${direction}`} aria-hidden="true" />}
                </span>
                <span className="sr-only">{label}</span>
              </td>
              <td>{referenceRangeText(item) || '—'}</td>
            </tr>
          })}</tbody>
        </table>
      </div> : <p className="muted-text">这份报告没有结构化数值指标。</p>}
    </section>}
    {trendIndicator && <IndicatorTrendDetail indicator={trendIndicator} onClose={() => setTrendIndicator(null)} onOpenRecord={onOpenRecord} />}
    {mri ? <>
      <section className="report-conclusion"><h3>核磁报告</h3>
        {record.summary && <p className="summary-text">{record.summary}</p>}
        {reportFiles}
        {!record.summary && !reportImages.length && <p className="muted-text">未附报告</p>}
      </section>
      {viewer && <div>{viewer}</div>}
    </> : <>
      {record.images.length > 0 && <section><h3>原始文件</h3>{viewer}{reportFiles}</section>}
      {record.summary && <section className="report-conclusion"><h3>报告结论</h3><p className="summary-text">{record.summary}</p></section>}
    </>}
    {recognizeError && <p className="form-error record-detail-action-error" role="alert">{recognizeError}</p>}
    {!readOnlyShare && <div className="record-detail-actions">
      <button className="button danger ghost" aria-label="删除记录" title="删除记录" onClick={() => setDeleteConfirming(true)}><Trash2 aria-hidden="true" />删除</button>
      <button type="button" className="button secondary" aria-label={recognizing ? '重新识别中…' : '重新识别'} aria-busy={recognizing} disabled={recognizing || record.images.length === 0} onClick={() => void recognizeAgain()} title={record.images.length === 0 ? '这份记录没有原始文件' : '用原始文件重新识别并更新当前记录'}>
        {recognizing ? <span className="spinner" /> : <RefreshCw aria-hidden="true" />}{recognizing ? '识别中…' : '重新识别'}
      </button>
    </div>}
    {deleteConfirming && <ConfirmSheet
      title="删除检查记录"
      message="确定删除这份记录吗？"
      description="关联的检查事件也会一并删除，此操作无法撤销。"
      busy={deleting}
      error={deleteError}
      onCancel={() => setDeleteConfirming(false)}
      onConfirm={() => void confirmDelete()}
    />}
  </div>
}

export function RecordDetailModal({ record, editing, mriExams, onClose, onEdit, onCancelEdit, onSaved, onRecognized, onOpenRecord }: {
  record: ExamRecord
  editing: boolean
  mriExams: OhifExam[]
  onClose: () => void
  onEdit: () => void
  onCancelEdit: () => void
  onSaved: (record: ExamRecord) => void
  onRecognized: (record: ExamRecord) => void
  onOpenRecord: (record: ExamRecord) => void
}) {
  const { readOnlyShare } = useApp()
  const effectiveEditing = editing && !readOnlyShare
  return <Modal
    title={effectiveEditing ? '编辑检查报告' : recordDisplayTitle(record)}
    onClose={onClose}
    wide
    swipeToClose={!effectiveEditing}
    hideClose={!effectiveEditing}
    headerAction={!effectiveEditing && !readOnlyShare ? <DetailEditButton label="编辑报告" onClick={onEdit} /> : undefined}
  >
    {effectiveEditing
      ? <RecordEditForm record={record} onCancel={onCancelEdit} onSaved={onSaved} />
      : <RecordDetail record={record} mriExams={mriExams} onClose={onClose} onRecognized={onRecognized} onOpenRecord={onOpenRecord} />}
  </Modal>
}
