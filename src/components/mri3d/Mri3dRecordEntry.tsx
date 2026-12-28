import { Box, ChevronRight, Layers } from 'lucide-react'
import { lazy, Suspense, useMemo, useState } from 'react'
import { createPortal } from 'react-dom'
import { findMriModelsForRecord } from '../../services/mri3dProtocol'
import { recordDisplayTitle } from '../../services/recordDisplay'
import { useApp } from '../../store/AppContext'
import type { ExamRecord, Mri3dModel, Mri3dScope } from '../../types'
import './mri3d.css'

const LazyMri3dViewerModal = lazy(() => import('./Mri3dViewerModal'))

function scopeBadge(scope: Mri3dScope): string {
  if (scope === 'combined') return '头颅 + 脊柱联合'
  if (scope === 'head') return '头颅 3D'
  if (scope === 'spine') return '脊柱 3D'
  return '3D 模型'
}

export function Mri3dRecordEntry({
  record,
  onOpenRecord,
}: {
  record: ExamRecord
  onOpenRecord?: (record: ExamRecord) => void
}) {
  const { mriModels = [], records = [], preferences } = useApp()
  const [activeModel, setActiveModel] = useState<Mri3dModel | null>(null)

  const linkedModels = useMemo(
    () => findMriModelsForRecord(mriModels, record.id),
    [mriModels, record.id],
  )

  // Critical UX invariant: records without any linked 3D model render ZERO DOM and ZERO spacing.
  if (linkedModels.length === 0) return null

  const recordsById = new Map(records.map((item) => [item.id, item]))

  return (
    <>
      <section className="mri3d-record-entry" aria-label="核磁 3D 模型">
        <div className="mri3d-entry-heading">
          <h3><Box aria-hidden="true" /> 3D 模型与原片联动</h3>
          {linkedModels.length > 1 && <small className="tabular-nums">{linkedModels.length} 个模型</small>}
        </div>

        <div className="mri3d-entry-list">
          {linkedModels.map((model) => {
            const siblings = model.linkedRecordIds
              .map((id) => recordsById.get(id))
              .filter((item): item is ExamRecord => item !== undefined && item.id !== record.id)
            const regionCount = model.regions?.length ?? 0
            const seriesCount = model.stats?.seriesCount
              ?? model.assets.slicePacks?.reduce((sum, pack) => sum + (pack.seriesIds?.length ?? 0), 0)
              ?? 0

            return (
              <div key={model.id} className="mri3d-entry-card">
                <div className="mri3d-entry-info">
                  <div className="mri3d-entry-title-row">
                    <strong>{model.title}</strong>
                    <span className="mri3d-badge">{scopeBadge(model.scope)}</span>
                  </div>
                  <div className="mri3d-entry-meta">
                    {model.studyDate && <span className="tabular-nums">{model.studyDate}</span>}
                    {regionCount > 0 && <span>{regionCount} 处定位区域</span>}
                    {seriesCount > 0 && <span><Layers aria-hidden="true" /> {seriesCount} 组原片切片</span>}
                    {model.summary && <span>{model.summary}</span>}
                  </div>
                  {siblings.length > 0 && (
                    <div className="mri3d-entry-siblings">
                      <span>与同轮记录共享：</span>
                      {siblings.map((sibling) => (
                        <button
                          key={sibling.id}
                          type="button"
                          className="mri3d-shared-link"
                          onClick={() => onOpenRecord?.(sibling)}
                        >
                          {recordDisplayTitle(sibling)}
                        </button>
                      ))}
                    </div>
                  )}
                </div>

                <button
                  type="button"
                  className="button primary small mri3d-open-btn"
                  onClick={() => setActiveModel(model)}
                >
                  <span>打开 3D 模型</span>
                  <ChevronRight aria-hidden="true" />
                </button>
              </div>
            )
          })}
        </div>
      </section>

      {activeModel && (
        <Suspense
          fallback={
            typeof document !== 'undefined'
              ? createPortal(
                  <div className="mri3d-modal-backdrop" role="status" aria-live="polite">
                    <div className="mri3d-loading-sheet">
                      <span className="spinner" aria-hidden="true" />
                      <span>正在启动 3D 查看器…</span>
                    </div>
                  </div>,
                  document.body,
                )
              : null
          }
        >
          <LazyMri3dViewerModal
            model={activeModel}
            currentRecord={record}
            siblingRecords={activeModel.linkedRecordIds
              .map((id) => recordsById.get(id))
              .filter((item): item is ExamRecord => Boolean(item))}
            darkMode={Boolean(preferences?.darkMode)}
            onClose={() => setActiveModel(null)}
            onOpenRecord={onOpenRecord}
          />
        </Suspense>
      )}
    </>
  )
}
