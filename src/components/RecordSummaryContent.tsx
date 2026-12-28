import { ChevronRight } from 'lucide-react'
import { isMriRecord, recordDisplayBodyRegion, recordDisplayTitle } from '../services/recordDisplay'
import type { ExamRecord } from '../types'

export function RecordSummaryContent({ record, showDate = false, has3dModel = false }: { record: ExamRecord; showDate?: boolean; has3dModel?: boolean }) {
  const abnormalCount = record.indicators.filter((item) => ['high', 'low', 'critical'].includes(item.abnormalFlag)).length
  const metadata = [
    showDate ? record.sampleDate || '日期未识别' : '',
    record.hospital || '医院未记录',
    recordDisplayBodyRegion(record),
    (record.indicators.length > 0 || !isMriRecord(record)) && `${record.indicators.length} 项指标`,
  ].filter(Boolean).join(' · ')

  return <>
    <span className="record-main">
      <strong>{recordDisplayTitle(record)}</strong>
      <small>{metadata}</small>
    </span>
    {(has3dModel || abnormalCount > 0) && <span className="record-row-badges">
      {has3dModel && <span className="mri3d-list-badge" aria-label="包含 3D 模型">3D</span>}
      {abnormalCount > 0 && <span className="abnormal-badge">{abnormalCount} 项异常</span>}
    </span>}
    <ChevronRight aria-hidden="true" />
  </>
}
