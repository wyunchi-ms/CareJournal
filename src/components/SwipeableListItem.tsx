import { useEffect, useRef, useState, type CSSProperties, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react'

export interface SwipeableListAction {
  id: string
  label: string
  accessibilityLabel?: string
  icon: ReactNode
  tone?: 'default' | 'primary' | 'success' | 'danger'
  disabled?: boolean
  onSelect: () => void
}

interface SwipeableListItemProps {
  itemId: string
  label: string
  actions?: SwipeableListAction[]
  children: ReactNode
  className?: string
  surfaceClassName?: string
  editMode?: boolean
  revealed?: boolean
  onRevealedChange?: (revealed: boolean) => void
  onLongPress?: () => void
  longPressDelay?: number
  itemDataAttribute?: `data-${string}`
  as?: 'div' | 'article'
}

const ACTION_WIDTH = 76
const REVEAL_THRESHOLD = .42
const FLING_VELOCITY_THRESHOLD = 0.32

function rubberband(overshoot: number, dimension: number, constant = 0.55) {
  if (overshoot <= 0 || dimension <= 0) return 0
  return (overshoot * dimension * constant) / (dimension + constant * overshoot)
}

export function SwipeableListItem({
  itemId,
  label,
  actions = [],
  children,
  className = '',
  surfaceClassName = '',
  editMode = false,
  revealed,
  onRevealedChange,
  onLongPress,
  longPressDelay = 500,
  itemDataAttribute,
  as: Element = 'div',
}: SwipeableListItemProps) {
  const [internalRevealed, setInternalRevealed] = useState(false)
  const [dragOffset, setDragOffset] = useState<number | null>(null)
  const startRef = useRef<{ x: number; y: number; offset: number; lastX: number; lastTime: number; velocity: number } | null>(null)
  const offsetRef = useRef(0)
  const movedRef = useRef(false)
  const suppressClickRef = useRef(false)
  const longPressTimerRef = useRef<number | null>(null)
  const isRevealed = revealed ?? internalRevealed
  const actionWidth = actions.length * ACTION_WIDTH

  function setRevealed(next: boolean) {
    if (revealed === undefined) setInternalRevealed(next)
    onRevealedChange?.(next)
  }

  function clearLongPress() {
    if (longPressTimerRef.current !== null) window.clearTimeout(longPressTimerRef.current)
    longPressTimerRef.current = null
  }

  useEffect(() => () => clearLongPress(), [])

  function start(event: ReactPointerEvent<HTMLDivElement>) {
    if (editMode || event.pointerType === 'mouse') return
    if ((event.target as HTMLElement).closest('[data-list-gesture-ignore]')) return
    const offset = isRevealed ? -actionWidth : 0
    const now = performance.now()
    startRef.current = { x: event.clientX, y: event.clientY, offset, lastX: event.clientX, lastTime: now, velocity: 0 }
    offsetRef.current = offset
    movedRef.current = false
    if (onLongPress) {
      clearLongPress()
      longPressTimerRef.current = window.setTimeout(() => {
        longPressTimerRef.current = null
        suppressClickRef.current = true
        startRef.current = null
        setDragOffset(null)
        setRevealed(false)
        navigator.vibrate?.(20)
        onLongPress()
      }, longPressDelay)
    }
    event.currentTarget.setPointerCapture?.(event.pointerId)
  }

  function move(event: ReactPointerEvent<HTMLDivElement>) {
    const startPoint = startRef.current
    if (!startPoint) return
    const deltaX = event.clientX - startPoint.x
    const deltaY = event.clientY - startPoint.y
    if (Math.hypot(deltaX, deltaY) > 9) clearLongPress()
    if (!actions.length || Math.abs(deltaX) < 8 || Math.abs(deltaX) <= Math.abs(deltaY)) return
    event.preventDefault()
    movedRef.current = true
    suppressClickRef.current = true
    const now = performance.now()
    const dt = Math.max(1, now - startPoint.lastTime)
    startPoint.velocity = (event.clientX - startPoint.lastX) / dt
    startPoint.lastX = event.clientX
    startPoint.lastTime = now
    const rawOffset = startPoint.offset + deltaX
    const offset = rawOffset < -actionWidth
      ? -actionWidth - rubberband(-actionWidth - rawOffset, actionWidth * 0.75)
      : rawOffset > 0
        ? rubberband(rawOffset, 48, 0.35)
        : rawOffset
    offsetRef.current = offset
    setDragOffset(offset)
  }

  function end(event: ReactPointerEvent<HTMLDivElement>) {
    clearLongPress()
    const startPoint = startRef.current
    if (startPoint && movedRef.current && actionWidth) {
      const shouldReveal = startPoint.velocity < -FLING_VELOCITY_THRESHOLD
        ? true
        : startPoint.velocity > FLING_VELOCITY_THRESHOLD
          ? false
          : offsetRef.current <= -actionWidth * REVEAL_THRESHOLD
      setRevealed(shouldReveal)
    }
    startRef.current = null
    setDragOffset(null)
    if (event.currentTarget.hasPointerCapture?.(event.pointerId)) event.currentTarget.releasePointerCapture?.(event.pointerId)
  }

  function handleClickCapture(event: React.MouseEvent<HTMLDivElement>) {
    if (!suppressClickRef.current) return
    suppressClickRef.current = false
    event.preventDefault()
    event.stopPropagation()
  }

  function handleKeyDown(event: React.KeyboardEvent<HTMLDivElement>) {
    if (editMode || !actions.length) return
    if (event.key === 'ArrowLeft') {
      event.preventDefault()
      setRevealed(true)
    } else if (event.key === 'ArrowRight' || event.key === 'Escape') {
      event.preventDefault()
      setRevealed(false)
    }
  }

  const offset = editMode ? 0 : dragOffset ?? (isRevealed ? -actionWidth : 0)
  const style = {
    '--swipe-action-count': actions.length,
    '--swipe-action-width': `${actionWidth}px`,
  } as CSSProperties

  return <Element
    className={`swipeable-list-item${editMode ? ' editing' : ''}${isRevealed ? ' revealed' : ''}${className ? ` ${className}` : ''}`}
    data-list-item-id={itemId}
    {...(itemDataAttribute ? { [itemDataAttribute]: itemId } : {})}
    style={style}
  >
    {!editMode && actions.length > 0 && <div
      className="swipeable-list-actions"
      aria-label={`${label}操作`}
      aria-hidden={!isRevealed}
    >
      {actions.map((action) => <button
        type="button"
        className={`swipeable-list-action ${action.tone ?? 'default'}`}
        key={action.id}
        tabIndex={isRevealed ? 0 : -1}
        disabled={action.disabled}
        aria-label={action.accessibilityLabel ?? `${action.label}：${label}`}
        onClick={() => {
          action.onSelect()
          setRevealed(false)
        }}
      >{action.icon}<span>{action.label}</span></button>)}
    </div>}
    <div
      className={`swipeable-list-surface${dragOffset !== null ? ' dragging' : ''}${surfaceClassName ? ` ${surfaceClassName}` : ''}`}
      style={{ transform: `translate3d(${offset}px, 0, 0)` }}
      onPointerDown={start}
      onPointerMove={move}
      onPointerUp={end}
      onPointerCancel={end}
      onClickCapture={handleClickCapture}
      onContextMenu={(event) => {
        if (!editMode && onLongPress) {
          event.preventDefault()
          suppressClickRef.current = true
          setRevealed(false)
          onLongPress()
        }
      }}
      onKeyDown={handleKeyDown}
    >
      {children}
    </div>
  </Element>
}
