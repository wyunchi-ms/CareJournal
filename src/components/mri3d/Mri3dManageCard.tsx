import { Box, CheckCircle2, ChevronDown, ChevronUp, Link2, Search, Trash2, Upload } from 'lucide-react'
import { useMemo, useRef, useState } from 'react'
import { isDicomImage } from '../../services/dicomSource'
import { importMri3dBundleFile } from '../../services/mri3dAssetStore'
import { isMriRecord, recordDisplayTitle } from '../../services/recordDisplay'
import { useApp } from '../../store/AppContext'
import type { ExamRecord, Mri3dModel } from '../../types'
import { ConfirmSheet } from '../ConfirmSheet'
import { SettingsCollapsibleCard } from '../SettingsCollapsibleCard'
import './mri3d.css'

function MriRecordLinkPicker({
  records,
  selectedIds,
  onToggle,
}: {
  records: ExamRecord[]
  selectedIds: string[]
  onToggle: (recordId: string) => void
}) {
  const [query, setQuery] = useState('')
  const selectedSet = useMemo(() => new Set(selectedIds), [selectedIds])

  const candidates = useMemo(() => {
    const q = query.trim().toLowerCase()
    const pool = records.filter((record) => isMriRecord(record) || selectedSet.has(record.id))
    const filtered = q
      ? pool.filter((record) => {
          const hay = `${record.sampleDate} ${recordDisplayTitle(record)} ${record.hospital ?? ''}`.toLowerCase()
          return hay.includes(q)
        })
      : pool
    return [...filtered].sort((a, b) => {
      const aSelected = selectedSet.has(a.id) ? 0 : 1
      const bSelected = selectedSet.has(b.id) ? 0 : 1
      if (aSelected !== bSelected) return aSelected - bSelected
      const dateDiff = b.sampleDate.localeCompare(a.sampleDate)
      if (dateDiff !== 0) return dateDiff
      const aDicom = a.images.some(isDicomImage) ? 0 : 1
      const bDicom = b.images.some(isDicomImage) ? 0 : 1
      return aDicom - bDicom
    })
  }, [query, records, selectedSet])

  return (
    <div className="mri3d-picker-panel">
      <label className="mri3d-picker-search">
        <Search aria-hidden="true" />
        <input
          type="search"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          placeholder="按日期（如 2025-08）或部位筛选核磁记录…"
          aria-label="筛选核磁记录"
        />
      </label>
      <div className="mri3d-picker-scroll">
        {candidates.length === 0 ? (
          <span className="mri3d-picker-empty">未找到匹配的核磁检查记录</span>
        ) : (
          <div className="mri3d-picker-chips">
            {candidates.map((record) => {
              const checked = selectedSet.has(record.id)
              const hasDicom = record.images.some(isDicomImage)
              return (
                <button
                  key={record.id}
                  type="button"
                  className={`mri3d-chip small${checked ? ' active' : ''}`}
                  aria-pressed={checked}
                  onClick={() => onToggle(record.id)}
                >
                  <span>{record.sampleDate} · {recordDisplayTitle(record)}</span>
                  {hasDicom && <small className="mri3d-chip-tag">影像</small>}
                </button>
              )
            })}
          </div>
        )}
      </div>
    </div>
  )
}

export function Mri3dManageCard() {
  const { mriModels = [], records = [], saveMriModel, deleteMriModel } = useApp()
  const [expanded, setExpanded] = useState(false)
  const [importPickerOpen, setImportPickerOpen] = useState(false)
  const [selectedRecordIds, setSelectedRecordIds] = useState<string[]>([])
  const [importing, setImporting] = useState(false)
  const [message, setMessage] = useState('')
  const [error, setError] = useState('')
  const [editingLinksId, setEditingLinksId] = useState<string | null>(null)
  const [pendingDelete, setPendingDelete] = useState<Mri3dModel | null>(null)
  const fileInputRef = useRef<HTMLInputElement>(null)

  const mriRecordCount = useMemo(
    () => records.filter((item) => isMriRecord(item)).length,
    [records],
  )

  const recordsById = useMemo(
    () => new Map(records.map((item) => [item.id, item])),
    [records],
  )

  const toggleImportRecord = (recordId: string) => {
    setSelectedRecordIds((current) => (
      current.includes(recordId)
        ? current.filter((id) => id !== recordId)
        : [...current, recordId]
    ))
  }

  const handleImportFile = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0]
    if (!file) return
    setImporting(true)
    setError('')
    setMessage('')
    try {
      const model = await importMri3dBundleFile(file, {
        linkedRecordIds: selectedRecordIds,
      })
      await saveMriModel(model)
      setMessage(`已导入 3D 模型「${model.title}」，并关联 ${model.linkedRecordIds.length} 份检查记录。`)
      setSelectedRecordIds([])
      setImportPickerOpen(false)
    } catch (importError) {
      setError(importError instanceof Error ? importError.message : '导入 3D 模型包失败')
    } finally {
      setImporting(false)
      if (fileInputRef.current) fileInputRef.current.value = ''
    }
  }

  const toggleModelRecordLink = async (model: Mri3dModel, recordId: string) => {
    const hasLink = model.linkedRecordIds.includes(recordId)
    const nextIds = hasLink
      ? model.linkedRecordIds.filter((id) => id !== recordId)
      : [...model.linkedRecordIds, recordId]
    await saveMriModel({ ...model, linkedRecordIds: nextIds })
  }

  const summary = mriModels.length > 0
    ? `已管理 ${mriModels.length} 个 3D 模型 · 支持导入新重建与多记录共享`
    : '导入 .cj3d.zip / .glb 模型包并关联同轮核磁记录'

  return (
    <>
      <SettingsCollapsibleCard
        className="mri3d-manage-card"
        icon={<Box />}
        title="核磁 3D 模型"
        summary={summary}
        expanded={expanded}
        onToggle={() => setExpanded((value) => !value)}
      >
        <div className="mri3d-manage-import">
          <p className="muted-text">
            支持导入 CareJournal 模型包（<code>.cj3d.zip</code>）、场景数据（<code>.json/.json.gz</code>）或通用 <code>.glb</code> 模型。导入前后均可勾选同轮头颅、脊柱等多份核磁记录共享同一模型。
          </p>

          <div className="form-actions mri3d-import-actions">
            <button
              type="button"
              className="button secondary"
              disabled={importing}
              onClick={() => fileInputRef.current?.click()}
            >
              <Upload aria-hidden="true" />
              {importing ? '正在校验与导入…' : '导入 3D 模型包'}
            </button>
            {mriRecordCount > 0 && (
              <button
                type="button"
                className="button secondary"
                aria-expanded={importPickerOpen}
                onClick={() => setImportPickerOpen((open) => !open)}
              >
                <Link2 aria-hidden="true" />
                <span>预先关联记录{selectedRecordIds.length > 0 ? `（已选 ${selectedRecordIds.length} 份）` : ''}</span>
                {importPickerOpen ? <ChevronUp aria-hidden="true" /> : <ChevronDown aria-hidden="true" />}
              </button>
            )}
            <input
              ref={fileInputRef}
              type="file"
              style={{ display: 'none' }}
              accept=".zip,.cj3d.zip,.glb,.json,.gz,application/zip,model/gltf-binary,application/json,application/gzip"
              onChange={(event) => void handleImportFile(event)}
            />
          </div>

          {importPickerOpen && mriRecordCount > 0 && (
            <div className="mri3d-record-picker">
              <span className="mri3d-picker-label">导入后关联到核磁记录（可多选，支持同轮头颅 + 脊柱共享）：</span>
              <MriRecordLinkPicker
                records={records}
                selectedIds={selectedRecordIds}
                onToggle={toggleImportRecord}
              />
            </div>
          )}

          {error && <p className="connection-status failed" role="alert">{error}</p>}
          {message && <p className="connection-status success" role="status"><CheckCircle2 />{message}</p>}
        </div>

        {mriModels.length > 0 && (
          <div className="mri3d-manage-list">
            {mriModels.map((model) => {
              const editing = editingLinksId === model.id
              return (
                <div key={model.id} className="mri3d-manage-item">
                  <div className="mri3d-manage-item-head">
                    <div>
                      <strong>{model.title}</strong>
                      <small>
                        {model.studyDate || '日期未填'} · 已关联 {model.linkedRecordIds.length} 份记录
                        {model.regions?.length ? ` · ${model.regions.length} 处区域` : ''}
                      </small>
                    </div>
                    <div className="mri3d-manage-item-actions">
                      <button
                        type="button"
                        className="button secondary small"
                        onClick={() => setEditingLinksId(editing ? null : model.id)}
                      >
                        <Link2 aria-hidden="true" />
                        {editing ? '完成关联' : '关联记录'}
                      </button>
                      <button
                        type="button"
                        className="icon-button danger"
                        aria-label={`删除模型 ${model.title}`}
                        onClick={() => setPendingDelete(model)}
                      >
                        <Trash2 aria-hidden="true" />
                      </button>
                    </div>
                  </div>

                  {model.linkedRecordIds.length > 0 && !editing && (
                    <div className="mri3d-manage-linked-tags">
                      {model.linkedRecordIds.map((id) => {
                        const rec = recordsById.get(id)
                        return (
                          <span key={id} className="mri3d-tag">
                            {rec ? `${rec.sampleDate} ${recordDisplayTitle(rec)}` : `记录 ${id}`}
                          </span>
                        )
                      })}
                    </div>
                  )}

                  {editing && (
                    <MriRecordLinkPicker
                      records={records}
                      selectedIds={model.linkedRecordIds}
                      onToggle={(recordId) => void toggleModelRecordLink(model, recordId)}
                    />
                  )}
                </div>
              )
            })}
          </div>
        )}
      </SettingsCollapsibleCard>

      {pendingDelete && (
        <ConfirmSheet
          title="删除核磁 3D 模型"
          message={`确定删除「${pendingDelete.title}」吗？`}
          description="仅删除该 3D 模型及本机缓存，不会删除任何核磁检查报告记录。"
          confirmLabel="确认删除"
          onCancel={() => setPendingDelete(null)}
          onConfirm={async () => {
            await deleteMriModel(pendingDelete.id)
            setPendingDelete(null)
          }}
        />
      )}
    </>
  )
}
