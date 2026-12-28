import { format, parseISO } from 'date-fns'
import { zhCN } from 'date-fns/locale'
import { AlertTriangle, CheckCircle2, ChevronDown, FileImage, FileUp, RefreshCw, ScanLine, Search, SlidersHorizontal, Trash2, X } from 'lucide-react'
import { useCallback, useDeferredValue, useEffect, useMemo, useRef, useState, useSyncExternalStore, type TouchEvent } from 'react'
import { Link, useLocation, useNavigate, useSearchParams } from 'react-router-dom'
import { CloudSyncProgressBar } from '../components/CloudSyncProgressBar'
import { ConfirmSheet } from '../components/ConfirmSheet'
import { DateFastScroller } from '../components/DateFastScroller'
import { DetailEditButton } from '../components/Modal'
import { RecordDetail, RecordDetailModal, RecordEditForm, buildMriExams } from '../components/RecordDetailModal'
import { RecordFilterPicker } from '../components/RecordFilterPicker'
import { RecordSummaryContent } from '../components/RecordSummaryContent'
import { IndicatorOrganizer } from '../components/IndicatorOrganizer'
import { SwipeableListItem } from '../components/SwipeableListItem'
import { recordDisplayBodyRegion, recordDisplayTitle, recordDisplayType } from '../services/recordDisplay'
import { getBrowserCloudProfile } from '../services/browserCloudProfile'
import { isDicomImage } from '../services/dicomSource'
import { useApp } from '../store/AppContext'
import type { ExamRecord } from '../types'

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

const PULL_REFRESH_THRESHOLD = 52
const PULL_REFRESH_MAX = 84

export function RecordsPage() {
  const { records, mriModels = [], deleteRecord, cloudSyncAvailable, cloudSync, syncCloudNow, clearCloudSyncError } = useApp()
  const modelRecordIds = useMemo(() => {
    const ids = new Set<string>()
    for (const model of mriModels) {
      for (const id of model.linkedRecordIds) ids.add(id)
    }
    return ids
  }, [mriModels])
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
  const [closingDetail, setClosingDetail] = useState<ExamRecord | null>(null)
  const [editing, setEditing] = useState(false)
  const [listEditMode, setListEditMode] = useState(false)
  const [selectedRecordIds, setSelectedRecordIds] = useState<string[]>([])
  const [deletingRecordIds, setDeletingRecordIds] = useState<string[]>([])
  const [listDeleteBusy, setListDeleteBusy] = useState(false)
  const [listDeleteError, setListDeleteError] = useState('')
  const [pullDistance, setPullDistance] = useState(0)
  const [syncNotice, setSyncNotice] = useState<string | null>(null)
  const pullStartRef = useRef<{ x: number; y: number; active: boolean } | null>(null)
  const pullDistanceRef = useRef(0)
  const closeDetailTimerRef = useRef<number | null>(null)
  const lastCompletedSyncRef = useRef<number | null>(cloudSync?.lastResult?.completedAt ?? null)

  const clearClosingDetail = useCallback(() => {
    if (closeDetailTimerRef.current !== null) {
      window.clearTimeout(closeDetailTimerRef.current)
      closeDetailTimerRef.current = null
    }
    setClosingDetail(null)
  }, [])

  useEffect(() => () => {
    if (closeDetailTimerRef.current !== null) window.clearTimeout(closeDetailTimerRef.current)
  }, [])

  const triggerCloudRefresh = useCallback(() => {
    if (!cloudSyncAvailable || !syncCloudNow || cloudSync?.syncing) return
    setSyncNotice(null)
    void syncCloudNow({ silent: false }).catch(() => undefined)
  }, [cloudSyncAvailable, syncCloudNow, cloudSync?.syncing])

  useEffect(() => {
    const result = cloudSync?.lastResult
    if (!result || result.completedAt === lastCompletedSyncRef.current) return
    lastCompletedSyncRef.current = result.completedAt
    if (!result.silent || result.received > 0) {
      setSyncNotice(result.received > 0
        ? `已同步 ${result.received} 条云端变更，核磁影像点开后再缓存`
        : '检查记录已是最新')
    }
  }, [cloudSync?.lastResult])

  useEffect(() => {
    if (!syncNotice) return
    const timer = window.setTimeout(() => setSyncNotice(null), 3500)
    return () => window.clearTimeout(timer)
  }, [syncNotice])

  function handlePullStart(event: TouchEvent<HTMLDivElement>) {
    if (!cloudSyncAvailable || cloudSync?.syncing || selected || listEditMode || event.touches.length !== 1) return
    const scrollTop = Math.max(window.scrollY ?? 0, document.documentElement.scrollTop ?? 0)
    if (scrollTop > 2) return
    const target = event.target as HTMLElement | null
    if (target?.closest('input, textarea, select, [role="dialog"]')) return
    const touch = event.touches[0]
    pullStartRef.current = { x: touch.clientX, y: touch.clientY, active: false }
    pullDistanceRef.current = 0
  }

  function handlePullMove(event: TouchEvent<HTMLDivElement>) {
    const start = pullStartRef.current
    if (!start || event.touches.length !== 1) return
    const touch = event.touches[0]
    const dx = touch.clientX - start.x
    const dy = touch.clientY - start.y
    if (!start.active) {
      if (dy <= 4 || Math.abs(dx) > Math.abs(dy)) {
        if (Math.abs(dx) > 6 || dy < -4) pullStartRef.current = null
        return
      }
      const scrollTop = Math.max(window.scrollY ?? 0, document.documentElement.scrollTop ?? 0)
      if (scrollTop > 2) {
        pullStartRef.current = null
        return
      }
      start.active = true
    }
    const distance = Math.max(0, Math.min(PULL_REFRESH_MAX, Math.round(dy * 0.45)))
    pullDistanceRef.current = distance
    setPullDistance(distance)
  }

  function handlePullEnd() {
    const shouldRefresh = pullStartRef.current?.active && pullDistanceRef.current >= PULL_REFRESH_THRESHOLD
    pullStartRef.current = null
    pullDistanceRef.current = 0
    setPullDistance(0)
    if (shouldRefresh) triggerCloudRefresh()
  }

  const mriExams = useMemo(() => buildMriExams(records), [records])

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

  function openRecordDetail(record: ExamRecord) {
    clearClosingDetail()
    setSelected(record)
    setEditing(false)
  }

  function closeRecordDetail() {
    const closingSnapshot = wide && selected ? selected : null
    const reducedMotion = Boolean(window.matchMedia?.('(prefers-reduced-motion: reduce)').matches)
    setSelected(null)
    setEditing(false)
    if (closingSnapshot && !reducedMotion && !(requestedRecordId && recordDetailOrigin)) {
      if (closeDetailTimerRef.current !== null) window.clearTimeout(closeDetailTimerRef.current)
      setClosingDetail(closingSnapshot)
      closeDetailTimerRef.current = window.setTimeout(() => {
        closeDetailTimerRef.current = null
        setClosingDetail(null)
      }, 240)
    } else {
      clearClosingDetail()
    }
    if (requestedRecordId && recordDetailOrigin) {
      navigate(-1)
      return
    }
    if (!requestedRecordId) return
    const nextSearchParams = new URLSearchParams(searchParams)
    nextSearchParams.delete('recordId')
    setSearchParams(nextSearchParams, { replace: true })
  }

  const wideDetailRecord = wide ? (selected ?? closingDetail) : null
  const wideDetailOpen = Boolean(wide && selected)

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

  return <div
    className="records-page-shell"
    onTouchStart={handlePullStart}
    onTouchMove={handlePullMove}
    onTouchEnd={handlePullEnd}
    onTouchCancel={handlePullEnd}
  >
    {pullDistance > 6 && <div className="records-pull-indicator" style={{ height: `${pullDistance}px` }} aria-live="polite">
      <RefreshCw className={pullDistance >= PULL_REFRESH_THRESHOLD ? 'ready' : undefined} aria-hidden="true" />
      <span>{pullDistance >= PULL_REFRESH_THRESHOLD ? '松开立即同步最新记录' : '下拉同步最新检查记录'}</span>
    </div>}
    {cloudSync?.syncing && <CloudSyncProgressBar
      progress={cloudSync.progress ?? { message: '正在同步云端记录…', detail: '仅更新记录与附件索引，核磁原图点开后再缓存' }}
      compact
      className="records-sync-progress"
    />}
    {!cloudSync?.syncing && cloudSync?.error && <div className="records-sync-notice error" role="alert">
      <AlertTriangle aria-hidden="true" />
      <span>云同步失败：{cloudSync.error}</span>
      <button type="button" className="text-button" onClick={triggerCloudRefresh}>重试</button>
      <button type="button" className="icon-button" aria-label="关闭同步提示" onClick={() => clearCloudSyncError?.()}><X aria-hidden="true" /></button>
    </div>}
    {!cloudSync?.syncing && !cloudSync?.error && syncNotice && <div className="records-sync-notice success" role="status">
      <CheckCircle2 aria-hidden="true" />
      <span>{syncNotice}</span>
    </div>}
    {records.length > 0 && <section className="toolbar card compact records-toolbar">
      <div className="records-toolbar-main">
        <label className="search-box"><Search /><span className="sr-only">搜索记录</span><input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="搜索医院、报告或指标" /></label>
        {(mriGroup || browser) && <div className="records-toolbar-shortcuts">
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
        </div>}
        <div className="records-toolbar-icons">
          <RecordFilterPicker
            typeOptions={typeGroups.map((group) => ({ value: group.label, label: group.label, description: `${group.count} 份记录${group.aliases.some((alias) => alias !== group.label) ? ` · 原名称：${group.aliases.join('、')}` : ''}` }))}
            hospitalOptions={hospitalGroups.map((group) => ({ value: group.label, label: group.label, description: `${group.count} 份记录` }))}
            selectedTypes={selectedTypes}
            selectedHospitals={selectedHospitals}
            onTypesChange={setSelectedTypes}
            onHospitalsChange={setSelectedHospitals}
          />
          <Link className="icon-button records-import-button" to="/import" aria-label="导入报告" title="导入报告"><FileUp /></Link>
        </div>
      </div>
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
    </section>}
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
    <div className={wide ? `browser-records-split${wideDetailOpen ? ' detail-open' : ''}` : undefined}>
    <section className="record-list card">
      {records.length > 0 && <div className="section-heading record-list-bar"><div className="record-list-heading-actions"><small>显示 {filtered.length} 条</small><IndicatorOrganizer /></div></div>}
      {filtered.length === 0 && (records.length === 0
        ? (cloudSync?.syncing
          ? <div className="empty-state collection-empty-state"><RefreshCw className="spin" /><h2>正在同步云端检查记录…</h2><p>记录更新后将自动显示在此处，核磁影像点开后再按需缓存。</p></div>
          : <div className="empty-state collection-empty-state"><FileImage /><h2>还没有检查记录</h2><p>{cloudSyncAvailable ? '下拉或刷新页面可拉取云端最新记录，或导入本地报告。' : '导入报告后，自动提取日期、指标与异常项。'}</p><div className="empty-state-actions">{cloudSyncAvailable && <button type="button" className="button secondary" onClick={triggerCloudRefresh}><RefreshCw aria-hidden="true" />拉取云端记录</button>}<Link className="button primary" to="/import"><FileUp />导入第一份报告</Link></div></div>)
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
                  else openRecordDetail(record)
                }}><RecordSummaryContent record={record} has3dModel={modelRecordIds.has(record.id) && record.images.some(isDicomImage)} /></button>
              </SwipeableListItem>
            })}
          </div>
        })}
      </div>
    </section>
    {wide && <div className={`browser-records-detail-slot${wideDetailOpen ? ' open' : ''}`} aria-hidden={!wideDetailOpen}>
      {wideDetailRecord && <section className={`card browser-records-detail${wideDetailOpen ? ' open' : ' closing'}`} aria-labelledby="browser-records-detail-title">
        <div className="detail-pane-header">
          <h2 id="browser-records-detail-title">{editing ? '编辑检查报告' : recordDisplayTitle(wideDetailRecord)}</h2>
          <div className="detail-pane-actions">
            {!editing && <DetailEditButton label="编辑报告" onClick={() => setEditing(true)} />}
            <button type="button" className="icon-button detail-close-button" aria-label="关闭详情" title="关闭详情" onClick={closeRecordDetail}><X aria-hidden="true" /></button>
          </div>
        </div>
        <div key={`${wideDetailRecord.id}-${editing ? 'edit' : 'view'}`} className="browser-records-detail-body">
          {editing ? <RecordEditForm record={wideDetailRecord} onCancel={() => setEditing(false)} onSaved={(updated) => { setSelected(updated); setEditing(false) }} /> : <RecordDetail record={wideDetailRecord} mriExams={mriExams} onClose={closeRecordDetail} onRecognized={setSelected} onOpenRecord={openRecordDetail} />}
        </div>
      </section>}
    </div>}
    </div>
    {dateGroups.length > 0 && !wideDetailOpen && <DateFastScroller items={dateGroups.map(({ date, targetId }) => ({ date: date || '日期未识别', targetId }))} />}
    {selected && !wide && <RecordDetailModal
      record={selected}
      editing={editing}
      mriExams={mriExams}
      onClose={closeRecordDetail}
      onEdit={() => setEditing(true)}
      onCancelEdit={() => setEditing(false)}
      onSaved={(updated) => { setSelected(updated); setEditing(false) }}
      onRecognized={setSelected}
      onOpenRecord={openRecordDetail}
    />}
    {deletingRecordIds.length > 0 && <ConfirmSheet
      title={deletingRecordIds.length > 1 ? '批量删除检查记录' : '删除检查记录'}
      message={`确定删除选中的 ${deletingRecordIds.length} 份检查记录吗？`}
      description="关联的检查事件也会一并删除，此操作无法撤销。"
      busy={listDeleteBusy}
      error={listDeleteError}
      onCancel={() => { setDeletingRecordIds([]); setListDeleteError('') }}
      onConfirm={() => void confirmDeleteRecords()}
    />}
  </div>
}
