import { ChevronDown } from 'lucide-react'
import type { ReactNode } from 'react'

export interface SettingsCardProgress {
  label: string
  done?: number
  total?: number
  processed?: number
  percent: number | null
}

interface SettingsCollapsibleCardProps {
  id?: string
  className?: string
  icon: ReactNode
  title: string
  summary?: ReactNode
  expanded: boolean
  onToggle: () => void
  progress?: SettingsCardProgress | null
  children: ReactNode
}

export function SettingsCollapsibleCard({
  id,
  className = '',
  icon,
  title,
  summary,
  expanded,
  onToggle,
  progress,
  children,
}: SettingsCollapsibleCardProps) {
  const contentId = `${id ?? title.replace(/\s+/g, '-').toLowerCase()}-content`
  const showCardProgress = !expanded && Boolean(progress)
  const hasCount = showCardProgress && typeof progress!.done === 'number' && typeof progress!.total === 'number' && progress!.total > 0
  const hasProcessed = showCardProgress && !hasCount && typeof progress!.processed === 'number' && progress!.processed > 0
  const clampedDone = hasCount ? Math.min(progress!.total!, Math.max(0, progress!.done!)) : 0
  const clampedPercent = showCardProgress && progress!.percent !== null
    ? Math.max(0, Math.min(100, progress!.percent))
    : null
  const showProgressMeta = showCardProgress && (hasCount || clampedPercent !== null || hasProcessed)

  return <section id={id} className={`settings-section card settings-collapsible-card${expanded ? ' expanded' : ''}${showCardProgress ? ' has-card-progress' : ''}${className ? ` ${className}` : ''}`}>
    <div className="settings-collapse-header">
      {showCardProgress && (
        <>
          <div
            className={`settings-card-progress-bg${clampedPercent === null ? ' indeterminate' : ''}${clampedPercent !== null && clampedPercent > 0 ? ' nonzero' : ''}`}
            style={clampedPercent !== null ? { width: `${clampedPercent}%` } : undefined}
            role="progressbar"
            aria-label={progress!.label}
            aria-valuemin={hasCount ? 0 : clampedPercent !== null ? 0 : undefined}
            aria-valuemax={hasCount ? progress!.total : clampedPercent !== null ? 100 : undefined}
            aria-valuenow={hasCount ? clampedDone : clampedPercent ?? undefined}
          />
          <div className="settings-card-progress-track" aria-hidden="true">
            <div
              className={`settings-card-progress-bar${clampedPercent === null ? ' indeterminate' : ''}${clampedPercent !== null && clampedPercent > 0 ? ' nonzero' : ''}`}
              style={clampedPercent !== null ? { width: `${clampedPercent}%` } : undefined}
            />
          </div>
        </>
      )}
      <button
        type="button"
        className={`settings-collapse-trigger${showProgressMeta ? ' has-progress-meta' : ''}`}
        aria-expanded={expanded}
        aria-controls={contentId}
        onClick={onToggle}
      >
        <span className="settings-icon">{icon}</span>
        <span className="settings-collapse-copy"><strong>{title}</strong>{summary ? <small>{summary}</small> : null}</span>
        {showProgressMeta && (
          <span className="settings-collapse-progress-meta" role="status" aria-atomic="true">
            {clampedPercent !== null && <strong className="settings-collapse-progress-percent">{clampedPercent}%</strong>}
            {hasCount && <small className="settings-collapse-progress-count">{clampedDone} / {progress!.total}</small>}
            {hasProcessed && <small className="settings-collapse-progress-count">{progress!.processed}</small>}
          </span>
        )}
        <ChevronDown className="settings-collapse-chevron" aria-hidden="true" />
      </button>
    </div>
    {expanded && <div id={contentId} className="settings-collapsible-content">{children}</div>}
  </section>
}
