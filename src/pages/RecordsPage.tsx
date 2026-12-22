import { format, parseISO } from 'date-fns'
import { zhCN } from 'date-fns/locale'
import { ChevronDown, FileImage, FileUp, Plus, RefreshCw, Save, ScanLine, Search, SlidersHorizontal, Trash2, TrendingUp, X } from 'lucide-react'
import { useDeferredValue, useMemo, useState, useSyncExternalStore } from 'react'
import { Link, useLocation, useNavigate, useSearchParams } from 'react-router-dom'
import { ChoicePicker } from '../components/ChoicePicker'
import { IndicatorTrendDetail } from '../components/ChartDetail'
import { ConfirmSheet } from '../components/ConfirmSheet'
import { DateFastScroller } from '../components/DateFastScroller'
import { HistoryCombobox } from '../components/HistoryCombobox'
import { DetailEditButton, Modal } from '../components/Modal'
import { ImagePreview } from '../components/ImagePreview'
import { PdfPreview } from '../components/PdfPreview'
import { DicomPreview } from '../components/DicomPreview'
import type { OhifExam } from '../components/OhifViewer'
import { RecordFilterPicker } from '../components/RecordFilterPicker'
import { RecordSummaryContent } from '../components/RecordSummaryContent'
import { RecordIndicatorEditor } from '../components/RecordIndicatorEditor'
import { IndicatorOrganizer } from '../components/IndicatorOrganizer'
import { SwipeableListItem } from '../components/SwipeableListItem'
import { REPORT_TYPES } from '../data/reportTypeAliases'
import { sha256 } from '../services/images'
import { storedImageSource } from '../services/imageStorage'
import { flagLabel, isMriRecord, recordDisplayBodyRegion, recordDisplayTitle, recordDisplayType, referenceRangeText, resultText } from '../services/recordDisplay'
import { editedIndicator, indicatorDraft, type IndicatorDraft } from '../services/indicatorEditing'
import { getBrowserCloudProfile } from '../services/browserCloudProfile'
import { isDicomImage } from '../services/dicomSource'
import { useApp } from '../store/AppContext'
import { newId, type ExamRecord, type LabIndicator } from '../types'

interface TypeGroup {
  label: string
  count: number
  aliases: string[]
}

const wideRecordsQuery = '(min-width: 1280px)'
function subscribeWideRecords(update: () => void) {
  const media = getBrowserCloudProfile() && window.matchMedia?.(wideRecordsQuery)
  if (!media) return () => undefined
  media.addEventListener('change', update)
  return () => media.removeEventListener('change', update)
}

function isWideBrowserRecords() {
  return Boolean(getBrowserCloudProfile() && window.matchMedia?.(wideRecordsQuery).matches)
}

function RecordEditForm({ record, onCancel, onSaved }: { record: ExamRecord; onCancel: () => void; onSaved: (record: ExamRecord) => void }) {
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

function RecordDetail({ record, mriExams, onClose, onRecognized, onOpenRecord }: { record: ExamRecord; mriExams: OhifExam[]; onClose: () => void; onRecognized: (record: ExamRecord) => void; onOpenRecord: (record: ExamRecord) => void }) {
  const { deleteRecord, rerecognizeRecord } = useApp()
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
  const viewer = dicomImages.length > 0 && <DicomPreview key={record.id} images={dicomImages}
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
          <tbody>{record.indicators.map((item) => <tr key={item.id} className={`indicator-row ${item.abnormalFlag}`} aria-label={`${item.normalizedName}，${flagLabel(item.abnormalFlag) || '状态未标记'}`} onClick={() => setTrendIndicator(item)}>
            <td title={item.rawName !== item.normalizedName ? `医院原始名称：${item.rawName}` : undefined}>
              <button type="button" className="indicator-trend-trigger" aria-label={`查看指标趋势：${item.normalizedName}`} onClick={(event) => { event.stopPropagation(); setTrendIndicator(item) }}>
                <strong>{item.normalizedName}{item.unit && <span className="indicator-unit">（{item.unit}）</span>}</strong>
                <TrendingUp className="indicator-trend-cue" aria-hidden="true" />
              </button>
            </td>
            <td><strong>{resultText(item)}</strong><span className="sr-only">{flagLabel(item.abnormalFlag)}</span></td>
            <td>{referenceRangeText(item) || '—'}</td>
          </tr>)}</tbody>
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
    <div className="record-detail-actions">
      <button className="button danger ghost" aria-label="删除记录" title="删除记录" onClick={() => setDeleteConfirming(true)}><Trash2 aria-hidden="true" />删除</button>
      <button type="button" className="button secondary" aria-label={recognizing ? '重新识别中…' : '重新识别'} aria-busy={recognizing} disabled={recognizing || record.images.length === 0} onClick={() => void recognizeAgain()} title={record.images.length === 0 ? '这份记录没有原始文件' : '用原始文件重新识别并更新当前记录'}>
        {recognizing ? <span className="spinner" /> : <RefreshCw aria-hidden="true" />}{recognizing ? '识别中…' : '重新识别'}
      </button>
    </div>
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

export function RecordsPage() {
  const { records, deleteRecord } = useApp()
  const browser = Boolean(getBrowserCloudProfile())
  const wide = useSyncExternalStore(subscribeWideRecords, isWideBrowserRecords, () => false)
  const location = useLocation()
  const navigate = useNavigate()
  const [searchParams, setSearchParams] = useSearchParams()
  const requestedRecordId = searchParams.get('recordId')
  const recordDetailOrigin = typeof location.state?.recordDetailOrigin === 'string'
    ? location.state.recordDetailOrigin
    : null
  const [query, setQuery] = useState('')
  const deferredQuery = useDeferredValue(query.trim().toLowerCase())
  const [selectedTypes, setSelectedTypes] = useState<string[]>([])
  const [selectedHospitals, setSelectedHospitals] = useState<string[]>([])
  const [fromDate, setFromDate] = useState('')
  const [toDate, setToDate] = useState('')
  const [department, setDepartment] = useState('')
  const [attachment, setAttachment] = useState('')
  const [advancedOpen, setAdvancedOpen] = useState(false)
  const [selected, setSelected] = useState<ExamRecord | null>(() =>
    requestedRecordId ? records.find((record) => record.id === requestedRecordId) ?? null : null)
  const [editing, setEditing] = useState(false)
  const [listEditMode, setListEditMode] = useState(false)
  const [selectedRecordIds, setSelectedRecordIds] = useState<string[]>([])
  const [deletingRecordIds, setDeletingRecordIds] = useState<string[]>([])
  const [listDeleteBusy, setListDeleteBusy] = useState(false)
  const [listDeleteError, setListDeleteError] = useState('')

  const mriExams = useMemo(() => records.filter(isMriRecord)
    .sort((a, b) => b.sampleDate.localeCompare(a.sampleDate))
    .map((record) => ({
      id: record.id,
      date: record.sampleDate,
      title: recordDisplayTitle(record),
      bodyRegion: recordDisplayBodyRegion(record) ?? '',
      images: record.images.filter(isDicomImage),
    })).filter((exam) => exam.images.length > 0), [records])

  const typeGroups = useMemo<TypeGroup[]>(() => {
    const groups = new Map<string, { count: number; aliases: Set<string> }>()
    records.forEach((record) => {
      const label = recordDisplayType(record)
      const current = groups.get(label) ?? { count: 0, aliases: new Set<string>() }
      current.count += 1
      current.aliases.add(record.reportType)
      groups.set(label, current)
    })
    return [...groups.entries()].map(([label, value]) => ({ label, count: value.count, aliases: [...value.aliases].sort() })).sort((a, b) => a.label.localeCompare(b.label, 'zh-CN'))
  }, [records])

  const hospitalGroups = useMemo(() => {
    const groups = new Map<string, number>()
    records.forEach((record) => {
      const hospital = record.hospital?.trim()
      if (hospital) groups.set(hospital, (groups.get(hospital) ?? 0) + 1)
    })
    return [...groups.entries()]
      .map(([label, count]) => ({ label, count }))
      .sort((a, b) => a.label.localeCompare(b.label, 'zh-CN'))
  }, [records])
  const mriGroup = typeGroups.find((group) => group.label === '磁共振（MRI）')
  const mriSelected = selectedTypes.length === 1 && selectedTypes[0] === mriGroup?.label
  const departments = useMemo(() => [...new Set(records.map((record) => record.department?.trim()).filter(Boolean))]
    .sort((a, b) => a!.localeCompare(b!, 'zh-CN')), [records])
  const advancedFilterCount = (fromDate || toDate ? 1 : 0) + (department ? 1 : 0) + (attachment ? 1 : 0)
  const attachmentLabel = attachment === 'attached' ? '有附件' : attachment === 'none' ? '无附件' : attachment === 'dicom' ? '有 DICOM 原件' : ''
  const hasAnyFilters = selectedTypes.length > 0 || selectedHospitals.length > 0 || advancedFilterCount > 0

  const filtered = useMemo(() => records.filter((record) => {
    const normalizedType = recordDisplayType(record)
    if (selectedTypes.length && !selectedTypes.includes(normalizedType)) return false
    if (selectedHospitals.length && !selectedHospitals.includes(record.hospital?.trim() ?? '')) return false
    if ((fromDate && record.sampleDate < fromDate) || (toDate && (!record.sampleDate || record.sampleDate > toDate))) return false
    if (department && record.department?.trim() !== department) return false
    if (attachment === 'attached' && !record.images.length) return false
    if (attachment === 'none' && record.images.length) return false
    if (attachment === 'dicom' && !record.images.some(isDicomImage)) return false
    if (deferredQuery && ![normalizedType, record.reportType, record.examTitle, recordDisplayBodyRegion(record), record.bodyRegion, record.hospital, record.department, record.summary, ...record.indicators.map((item) => item.rawName)].filter(Boolean).join(' ').toLowerCase().includes(deferredQuery)) return false
    return true
  }).sort((a, b) => b.sampleDate.localeCompare(a.sampleDate)), [records, selectedTypes, selectedHospitals, deferredQuery, fromDate, toDate, department, attachment])

  const dateGroups = useMemo(() => {
    const groups = new Map<string, ExamRecord[]>()
    filtered.forEach((record) => groups.set(record.sampleDate, [...(groups.get(record.sampleDate) ?? []), record]))
    return [...groups.entries()].map(([date, items]) => ({
      date,
      targetId: `record-day-${date || 'unknown'}`,
      records: items,
    }))
  }, [filtered])

  const toggleType = (label: string) => setSelectedTypes((current) => current.includes(label) ? current.filter((item) => item !== label) : [...current, label])
  const toggleHospital = (label: string) => setSelectedHospitals((current) => current.includes(label) ? current.filter((item) => item !== label) : [...current, label])

  function closeRecordDetail() {
    setSelected(null)
    setEditing(false)
    if (requestedRecordId && recordDetailOrigin) {
      navigate(-1)
      return
    }
    if (!requestedRecordId) return
    const nextSearchParams = new URLSearchParams(searchParams)
    nextSearchParams.delete('recordId')
    setSearchParams(nextSearchParams, { replace: true })
  }

  function enterListEditMode(id: string) {
    setListEditMode(true)
    setSelectedRecordIds((current) => current.includes(id) ? current : [...current, id])
  }

  async function confirmDeleteRecords() {
    setListDeleteBusy(true)
    setListDeleteError('')
    try {
      for (const id of deletingRecordIds) await deleteRecord(id)
      setDeletingRecordIds([])
      setSelectedRecordIds([])
      setListEditMode(false)
    } catch (error) {
      setListDeleteError(error instanceof Error ? error.message : '删除检查记录失败，请重试')
    } finally {
      setListDeleteBusy(false)
    }
  }

  return <>
    {records.length > 0 && <section className="toolbar card compact records-toolbar">
      <label className="search-box"><Search /><span className="sr-only">搜索记录</span><input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="搜索医院、报告或指标" /></label>
      <RecordFilterPicker
        typeOptions={typeGroups.map((group) => ({ value: group.label, label: group.label, description: `${group.count} 份记录${group.aliases.some((alias) => alias !== group.label) ? ` · 原名称：${group.aliases.join('、')}` : ''}` }))}
        hospitalOptions={hospitalGroups.map((group) => ({ value: group.label, label: group.label, description: `${group.count} 份记录` }))}
        selectedTypes={selectedTypes}
        selectedHospitals={selectedHospitals}
        onTypesChange={setSelectedTypes}
        onHospitalsChange={setSelectedHospitals}
      />
      <Link className="icon-button records-import-button" to="/import" aria-label="导入报告" title="导入报告"><FileUp /></Link>
    </section>}
    {records.length > 0 && (browser || mriGroup) && <div className="records-subbar">
      {mriGroup && <button type="button" className="button secondary records-mri-shortcut" aria-pressed={mriSelected} onClick={() => {
        setSelectedTypes(mriSelected ? [] : [mriGroup.label])
        if (!mriSelected) setSelectedHospitals([])
      }}><ScanLine aria-hidden="true" />核磁影像 <small>{mriGroup.count} 份检查</small></button>}
      {browser && <button type="button" className={`button secondary records-advanced-toggle${advancedOpen ? ' open' : ''}`} aria-expanded={advancedOpen} aria-pressed={advancedOpen || advancedFilterCount > 0} onClick={() => setAdvancedOpen((current) => !current)}>
        <SlidersHorizontal aria-hidden="true" />
        <span>更多筛选</span>
        {advancedFilterCount > 0 && <small className="records-advanced-count">{advancedFilterCount}</small>}
        <ChevronDown className="records-advanced-chevron" aria-hidden="true" />
      </button>}
      {browser && advancedOpen && <div className="records-advanced-bar" role="region" aria-label="更多筛选条件">
        <div className="records-filter-field records-filter-dates">
          <span className="records-filter-label">日期</span>
          <div className="records-date-range">
            <input type="date" aria-label="起始日期" value={fromDate} max={toDate || undefined} onChange={(event) => setFromDate(event.target.value)} />
            <span className="records-date-sep" aria-hidden="true">至</span>
            <input type="date" aria-label="结束日期" value={toDate} min={fromDate || undefined} onChange={(event) => setToDate(event.target.value)} />
          </div>
        </div>
        {departments.length > 0 && <label className="records-filter-field">
          <span className="records-filter-label">科室</span>
          <select value={department} onChange={(event) => setDepartment(event.target.value)}>
            <option value="">不限</option>
            {departments.map((item) => <option key={item}>{item}</option>)}
          </select>
        </label>}
        <label className="records-filter-field">
          <span className="records-filter-label">文件</span>
          <select value={attachment} onChange={(event) => setAttachment(event.target.value)}>
            <option value="">不限</option>
            <option value="attached">有附件</option>
            <option value="none">无附件</option>
            <option value="dicom">有 DICOM 原件</option>
          </select>
        </label>
      </div>}
    </div>}
    {records.length > 0 && hasAnyFilters && <div className="active-filter-row" aria-label="已选筛选条件">
      {selectedTypes.map((type) => <button key={`type:${type}`} type="button" className="filter-chip" onClick={() => toggleType(type)} aria-label={`移除类型筛选：${type}`}><span>类型：{type}</span><X /></button>)}
      {selectedHospitals.map((hospital) => <button key={`hospital:${hospital}`} type="button" className="filter-chip hospital" onClick={() => toggleHospital(hospital)} aria-label={`移除医院筛选：${hospital}`}><span>医院：{hospital}</span><X /></button>)}
      {(fromDate || toDate) && <button type="button" className="filter-chip" onClick={() => { setFromDate(''); setToDate('') }} aria-label="移除日期筛选"><span>日期：{fromDate || '不限'} ~ {toDate || '不限'}</span><X /></button>}
      {department && <button type="button" className="filter-chip" onClick={() => setDepartment('')} aria-label={`移除科室筛选：${department}`}><span>科室：{department}</span><X /></button>}
      {attachmentLabel && <button type="button" className="filter-chip" onClick={() => setAttachment('')} aria-label={`移除文件筛选：${attachmentLabel}`}><span>文件：{attachmentLabel}</span><X /></button>}
      <button type="button" className="text-button" onClick={() => { setSelectedTypes([]); setSelectedHospitals([]); setFromDate(''); setToDate(''); setDepartment(''); setAttachment('') }}>清除全部</button>
    </div>}
    {listEditMode && <div className="list-edit-toolbar records-edit-toolbar" aria-label="批量管理检查记录">
      <label className="selection-control"><input type="checkbox" checked={filtered.length > 0 && filtered.every((record) => selectedRecordIds.includes(record.id))} onChange={(event) => setSelectedRecordIds(event.target.checked ? filtered.map((record) => record.id) : [])} /><span>全选</span></label>
      <span>已选 {selectedRecordIds.length} 项</span>
      <button type="button" className="button danger ghost" disabled={!selectedRecordIds.length} onClick={() => setDeletingRecordIds(selectedRecordIds)}><Trash2 />删除</button>
      <button type="button" className="text-button" onClick={() => { setListEditMode(false); setSelectedRecordIds([]) }}>完成</button>
    </div>}
    <div className={wide && selected ? 'browser-records-split' : undefined}>
    <section className="record-list card">
      {records.length > 0 && <div className="section-heading record-list-bar"><div className="record-list-heading-actions"><small>显示 {filtered.length} 条</small><IndicatorOrganizer /></div></div>}
      {filtered.length === 0 && (records.length === 0
        ? <div className="empty-state collection-empty-state"><FileImage /><h2>还没有检查记录</h2><p>导入报告后，自动提取日期、指标与异常项。</p><Link className="button primary" to="/import"><FileUp />导入第一份报告</Link></div>
        : <div className="empty-state filtered-empty-state"><Search /><h3>没有符合条件的记录</h3><p>换个关键词或清除筛选试试。</p></div>)}
      <div className="record-date-groups">
        {dateGroups.map((group) => {
          const hasDate = /^\d{4}-\d{2}-\d{2}$/.test(group.date)
          const date = hasDate ? parseISO(group.date) : null
          return <div className="record-day-group" id={group.targetId} key={group.date}>
            <h3 className="record-day-heading"><strong>{date ? format(date, 'yyyy年M月d日') : '日期未识别'}</strong>{date && <span>{format(date, 'EEEE', { locale: zhCN })}</span>}<small>{group.records.length} 份</small></h3>
            {group.records.map((record) => {
              const title = recordDisplayTitle(record)
              return <SwipeableListItem
                itemId={record.id}
                label={title}
                className="record-row-container"
                surfaceClassName={`record-row-surface${listEditMode ? ' editing' : ''}`}
                editMode={listEditMode}
                onLongPress={() => enterListEditMode(record.id)}
                actions={[{
                  id: 'delete',
                  label: '删除',
                  accessibilityLabel: `删除检查记录：${title}`,
                  icon: <Trash2 />,
                  tone: 'danger',
                  onSelect: () => setDeletingRecordIds([record.id]),
                }]}
                key={record.id}
              >
                {listEditMode && <label className="record-row-select" aria-label={`选择 ${title}`}><input type="checkbox" checked={selectedRecordIds.includes(record.id)} onChange={() => setSelectedRecordIds((current) => current.includes(record.id) ? current.filter((id) => id !== record.id) : [...current, record.id])} /></label>}
                <button className="record-row" aria-pressed={wide ? selected?.id === record.id : undefined} onClick={() => {
                  if (listEditMode) setSelectedRecordIds((current) => current.includes(record.id) ? current.filter((id) => id !== record.id) : [...current, record.id])
                  else { setSelected(record); setEditing(false) }
                }}><RecordSummaryContent record={record} /></button>
              </SwipeableListItem>
            })}
          </div>
        })}
      </div>
    </section>
    {selected && wide && <section className="card browser-records-detail" aria-labelledby="browser-records-detail-title">
      <div className="section-heading">
        <h2 id="browser-records-detail-title">{editing ? '编辑检查报告' : recordDisplayTitle(selected)}</h2>
        <div className="record-list-heading-actions">
          {!editing && <DetailEditButton label="编辑报告" onClick={() => setEditing(true)} />}
          <button type="button" className="icon-button" aria-label="关闭详情" onClick={closeRecordDetail}><X aria-hidden="true" /></button>
        </div>
      </div>
      {editing ? <RecordEditForm record={selected} onCancel={() => setEditing(false)} onSaved={(updated) => { setSelected(updated); setEditing(false) }} /> : <RecordDetail record={selected} mriExams={mriExams} onClose={closeRecordDetail} onRecognized={setSelected} onOpenRecord={setSelected} />}
    </section>}
    </div>
    {dateGroups.length > 0 && !(wide && selected) && <DateFastScroller items={dateGroups.map(({ date, targetId }) => ({ date: date || '日期未识别', targetId }))} />}
    {selected && !wide && <Modal title={editing ? '编辑检查报告' : recordDisplayTitle(selected)} onClose={closeRecordDetail} wide swipeToClose={!editing} hideClose={!editing} headerAction={!editing ? <DetailEditButton label="编辑报告" onClick={() => setEditing(true)} /> : undefined}>{editing ? <RecordEditForm record={selected} onCancel={() => setEditing(false)} onSaved={(updated) => { setSelected(updated); setEditing(false) }} /> : <RecordDetail record={selected} mriExams={mriExams} onClose={closeRecordDetail} onRecognized={setSelected} onOpenRecord={setSelected} />}</Modal>}
    {deletingRecordIds.length > 0 && <ConfirmSheet
      title={deletingRecordIds.length > 1 ? '批量删除检查记录' : '删除检查记录'}
      message={`确定删除选中的 ${deletingRecordIds.length} 份检查记录吗？`}
      description="关联的检查事件也会一并删除，此操作无法撤销。"
      busy={listDeleteBusy}
      error={listDeleteError}
      onCancel={() => { setDeletingRecordIds([]); setListDeleteError('') }}
      onConfirm={() => void confirmDeleteRecords()}
    />}
  </>
}
