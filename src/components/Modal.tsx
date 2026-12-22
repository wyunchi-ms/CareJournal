import { Pencil, X } from 'lucide-react'
import { useEffect, useId, useRef, useState, type ReactNode, type TouchEvent } from 'react'
import { createPortal } from 'react-dom'
import { isTopModal, registerModal, unregisterModal } from './modalStack'

let scrollLockCount = 0

export function DetailEditButton({ onClick, label = '编辑' }: { onClick: () => void; label?: string }) {
  return <button type="button" className="icon-button tonal" aria-label={label} title={label} onClick={onClick}><Pencil aria-hidden="true" /></button>
}
let scrollLockSnapshot: {
  scrollY: number
  htmlOverflow: string
  bodyOverflow: string
  bodyPosition: string
  bodyTop: string
  bodyLeft: string
  bodyRight: string
  bodyWidth: string
} | null = null

function lockPageScroll() {
  scrollLockCount += 1
  if (scrollLockCount > 1) return
  const { body, documentElement } = document
  scrollLockSnapshot = {
    scrollY: window.scrollY,
    htmlOverflow: documentElement.style.overflow,
    bodyOverflow: body.style.overflow,
    bodyPosition: body.style.position,
    bodyTop: body.style.top,
    bodyLeft: body.style.left,
    bodyRight: body.style.right,
    bodyWidth: body.style.width,
  }
  documentElement.style.overflow = 'hidden'
  body.style.overflow = 'hidden'
  body.style.position = 'fixed'
  body.style.top = `-${scrollLockSnapshot.scrollY}px`
  body.style.left = '0'
  body.style.right = '0'
  body.style.width = '100%'
}

function unlockPageScroll() {
  scrollLockCount = Math.max(0, scrollLockCount - 1)
  if (scrollLockCount > 0 || !scrollLockSnapshot) return
  const snapshot = scrollLockSnapshot
  scrollLockSnapshot = null
  const { body, documentElement } = document
  documentElement.style.overflow = snapshot.htmlOverflow
  body.style.overflow = snapshot.bodyOverflow
  body.style.position = snapshot.bodyPosition
  body.style.top = snapshot.bodyTop
  body.style.left = snapshot.bodyLeft
  body.style.right = snapshot.bodyRight
  body.style.width = snapshot.bodyWidth
  if (snapshot.scrollY > 0) window.scrollTo(0, snapshot.scrollY)
}

export function Modal({ title, onClose, children, wide = false, swipeToClose = false, bottomSheet = false, bodyClassName = '', headerAction, hideClose = false }: { title: string; onClose: () => void; children: ReactNode; wide?: boolean; swipeToClose?: boolean; bottomSheet?: boolean; bodyClassName?: string; headerAction?: ReactNode; hideClose?: boolean }) {
  const titleId = useId()
  const stackId = useRef(Symbol(title))
  const onCloseRef = useRef(onClose)
  const touchStart = useRef<{ x: number; y: number; enabled: boolean } | null>(null)
  const sheetDragRef = useRef<{ y: number; lastY: number; lastTime: number; velocity: number } | null>(null)
  const [sheetOffset, setSheetOffset] = useState(0)
  useEffect(() => { onCloseRef.current = onClose }, [onClose])
  useEffect(() => {
    const id = stackId.current
    const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null
    registerModal(id, () => onCloseRef.current())
    lockPageScroll()
    const handler = (event: KeyboardEvent) => { if (event.key === 'Escape' && isTopModal(id)) onCloseRef.current() }
    window.addEventListener('keydown', handler)
    return () => {
      window.removeEventListener('keydown', handler)
      unregisterModal(id)
      unlockPageScroll()
      if (previousFocus && previousFocus.isConnected && !document.querySelector('[role="dialog"]')) {
        previousFocus.focus({ preventScroll: true })
      }
    }
  }, [])

  const startSwipe = (event: TouchEvent<HTMLElement>) => {
    if (!swipeToClose || !isTopModal(stackId.current) || event.touches.length !== 1) return
    const target = event.target instanceof Element ? event.target : null
    const scroller = target?.closest('.indicator-table-wrap')
    const enabled = !target?.closest('.image-preview-backdrop') && (!(scroller instanceof HTMLElement) || scroller.scrollLeft === 0)
    touchStart.current = { x: event.touches[0].clientX, y: event.touches[0].clientY, enabled }
  }

  const finishSwipe = (event: TouchEvent<HTMLElement>) => {
    const start = touchStart.current
    touchStart.current = null
    if (!start?.enabled || !isTopModal(stackId.current) || event.changedTouches.length !== 1) return
    const deltaX = event.changedTouches[0].clientX - start.x
    const deltaY = event.changedTouches[0].clientY - start.y
    if (deltaX >= 90 && Math.abs(deltaX) > Math.abs(deltaY) * 1.35) onClose()
  }

  const startSheetDrag = (event: TouchEvent<HTMLElement>) => {
    if (!isTopModal(stackId.current) || event.touches.length !== 1) return
    const target = event.target instanceof Element ? event.target : null
    if (target?.closest('button, a, input, select, textarea')) return
    const y = event.touches[0].clientY
    sheetDragRef.current = { y, lastY: y, lastTime: performance.now(), velocity: 0 }
  }

  const moveSheetDrag = (event: TouchEvent<HTMLElement>) => {
    const drag = sheetDragRef.current
    if (!drag || event.touches.length !== 1) return
    const y = event.touches[0].clientY
    const delta = y - drag.y
    if (delta <= 0) {
      setSheetOffset(0)
      return
    }
    const now = performance.now()
    drag.velocity = (y - drag.lastY) / Math.max(1, now - drag.lastTime)
    drag.lastY = y
    drag.lastTime = now
    setSheetOffset(delta)
  }

  const endSheetDrag = () => {
    const drag = sheetDragRef.current
    sheetDragRef.current = null
    if (!drag) return
    if (sheetOffset > 96 || drag.velocity > 0.55) {
      setSheetOffset(0)
      onClose()
      return
    }
    setSheetOffset(0)
  }

  const content = (
    <div className={`modal-backdrop${bottomSheet ? ' bottom-sheet-backdrop' : ''}`} role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose() }}>
      <section
        className={`modal-card${wide ? ' wide' : ''}${bottomSheet ? ' bottom-sheet' : ''}${sheetOffset > 0 ? ' sheet-dragging' : ''}`}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        style={sheetOffset > 0 ? { transform: `translate3d(0, ${sheetOffset}px, 0)` } : undefined}
        onTouchStart={startSwipe}
        onTouchEnd={finishSwipe}
      >
        <div
          className="modal-sheet-drag-zone"
          onTouchStart={startSheetDrag}
          onTouchMove={moveSheetDrag}
          onTouchEnd={endSheetDrag}
          onTouchCancel={endSheetDrag}
        >
          <span className="modal-sheet-handle" aria-hidden="true" />
          <header className="modal-header">
            <h2 id={titleId}>{title}</h2>
            {headerAction}
            {!hideClose && <button className="icon-button" onClick={onClose} aria-label="关闭" title="关闭"><X /></button>}
          </header>
        </div>
        <div className={`modal-body${bodyClassName ? ` ${bodyClassName}` : ''}`}>{children}</div>
      </section>
    </div>
  )

  return typeof document !== 'undefined' ? createPortal(content, document.body) : content
}
