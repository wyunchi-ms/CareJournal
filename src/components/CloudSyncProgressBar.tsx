import type { CloudSyncProgress } from '../services/cloudSync'

interface CloudSyncProgressBarProps {
  progress: CloudSyncProgress
  compact?: boolean
  embedded?: boolean
  className?: string
}

export function CloudSyncProgressBar({ progress, compact = false, embedded = false, className }: CloudSyncProgressBarProps) {
  const hasCount = Boolean(progress.count && progress.count.total > 0)
  const hasProcessed = !hasCount && typeof progress.processed === 'number' && progress.processed > 0
  const done = hasCount ? Math.min(progress.count!.total, Math.max(0, progress.count!.done)) : 0
  const total = hasCount ? progress.count!.total : 0
  const percent = hasCount ? Math.round((done / total) * 100) : null

  return (
    <div className={`cloud-sync-progress${compact ? ' compact' : ''}${embedded ? ' embedded' : ''}${className ? ` ${className}` : ''}`}>
      <div className="cloud-sync-progress-header" role="status" aria-atomic="true">
        <div className="cloud-sync-progress-copy">
          <strong>{progress.message}</strong>
        </div>
        {percent !== null ? (
          <span className="cloud-sync-metrics">
            <span className="cloud-sync-count">{done} / {total}</span>
            <span className="cloud-sync-percent">{percent}%</span>
          </span>
        ) : hasProcessed ? (
          <span className="cloud-sync-metrics">
            <span className="cloud-sync-count">{progress.processed}</span>
          </span>
        ) : null}
      </div>
      {hasCount ? (
        <progress aria-label={progress.message} value={done} max={total} />
      ) : (
        <progress className="indeterminate" aria-label={progress.message} />
      )}
    </div>
  )
}
