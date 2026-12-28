const COMPACT_VIEWPORT_MAX_WIDTH = 720
const KEYBOARD_OPEN_DROP_PX = 120
const KEYBOARD_CLOSE_DROP_PX = 80
const ORIENTATION_WIDTH_CHANGE_PX = 80
const BLUR_SETTLE_MS = 60
const OPTIMISTIC_FALLBACK_MS = 700

const NON_KEYBOARD_INPUT_TYPES = new Set([
  'button',
  'checkbox',
  'color',
  'date',
  'datetime-local',
  'file',
  'hidden',
  'image',
  'month',
  'radio',
  'range',
  'reset',
  'submit',
  'time',
  'week',
])

export function isTextInputElement(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false
  if (target instanceof HTMLTextAreaElement) {
    return !target.disabled && !target.readOnly
  }
  if (target instanceof HTMLInputElement) {
    if (target.disabled || target.readOnly) return false
    const type = (target.getAttribute('type') || 'text').toLowerCase()
    return !NON_KEYBOARD_INPUT_TYPES.has(type)
  }
  return target instanceof HTMLElement && target.isContentEditable
}

export function installMobileKeyboardTracking(
  win: Window = window,
  doc: Document = document,
): () => void {
  const root = doc.documentElement
  const viewport = win.visualViewport

  const getViewportHeight = () =>
    Math.min(win.innerHeight, viewport?.height ?? win.innerHeight)

  const isCompactViewport = () => win.innerWidth <= COMPACT_VIEWPORT_MAX_WIDTH

  const isTouchPrimary = () =>
    typeof win.matchMedia === 'function' &&
    (win.matchMedia('(pointer: coarse)').matches || win.matchMedia('(hover: none)').matches)

  let baselineWidth = win.innerWidth
  let baselineHeight = Math.max(win.innerHeight, viewport?.height ?? win.innerHeight)
  let confirmedByResize = false
  let blurTimer: number | null = null
  let fallbackTimer: number | null = null

  const clearTimers = () => {
    if (blurTimer !== null) {
      win.clearTimeout(blurTimer)
      blurTimer = null
    }
    if (fallbackTimer !== null) {
      win.clearTimeout(fallbackTimer)
      fallbackTimer = null
    }
  }

  const setOpen = (open: boolean) => {
    root.classList.toggle('mobile-keyboard-open', open)
  }

  const syncBaseline = () => {
    const currentHeight = getViewportHeight()
    if (Math.abs(win.innerWidth - baselineWidth) > ORIENTATION_WIDTH_CHANGE_PX) {
      baselineWidth = win.innerWidth
      baselineHeight = currentHeight
    } else if (currentHeight > baselineHeight) {
      baselineHeight = currentHeight
    }
    return baselineHeight - currentHeight
  }

  const engageForActiveInput = () => {
    if (!isCompactViewport()) {
      confirmedByResize = false
      setOpen(false)
      return
    }
    clearTimers()
    const drop = syncBaseline()
    if (drop >= KEYBOARD_OPEN_DROP_PX) {
      confirmedByResize = true
      setOpen(true)
      return
    }
    if (!isTouchPrimary()) return
    confirmedByResize = false
    setOpen(true)
    fallbackTimer = win.setTimeout(() => {
      fallbackTimer = null
      if (!confirmedByResize && syncBaseline() < KEYBOARD_OPEN_DROP_PX) {
        setOpen(false)
      }
    }, OPTIMISTIC_FALLBACK_MS)
  }

  const handleFocusIn = (event: FocusEvent) => {
    if (!isTextInputElement(event.target)) return
    engageForActiveInput()
  }

  const handleClick = (event: MouseEvent) => {
    if (event.target !== doc.activeElement || !isTextInputElement(event.target)) return
    if (!root.classList.contains('mobile-keyboard-open')) {
      engageForActiveInput()
    }
  }

  const handleFocusOut = () => {
    if (blurTimer !== null) win.clearTimeout(blurTimer)
    blurTimer = win.setTimeout(() => {
      blurTimer = null
      if (isTextInputElement(doc.activeElement)) return
      clearTimers()
      confirmedByResize = false
      setOpen(false)
    }, BLUR_SETTLE_MS)
  }

  const handleViewportChange = () => {
    const drop = syncBaseline()
    if (!isCompactViewport()) {
      clearTimers()
      confirmedByResize = false
      setOpen(false)
      return
    }
    if (drop >= KEYBOARD_OPEN_DROP_PX && isTextInputElement(doc.activeElement)) {
      if (fallbackTimer !== null) {
        win.clearTimeout(fallbackTimer)
        fallbackTimer = null
      }
      confirmedByResize = true
      setOpen(true)
      return
    }
    if (confirmedByResize && drop <= KEYBOARD_CLOSE_DROP_PX) {
      clearTimers()
      confirmedByResize = false
      setOpen(false)
    }
  }

  doc.addEventListener('focusin', handleFocusIn, true)
  doc.addEventListener('focusout', handleFocusOut, true)
  doc.addEventListener('click', handleClick, { capture: true, passive: true })
  win.addEventListener('resize', handleViewportChange, { passive: true })
  viewport?.addEventListener('resize', handleViewportChange, { passive: true })

  return () => {
    clearTimers()
    doc.removeEventListener('focusin', handleFocusIn, true)
    doc.removeEventListener('focusout', handleFocusOut, true)
    doc.removeEventListener('click', handleClick, true)
    win.removeEventListener('resize', handleViewportChange)
    viewport?.removeEventListener('resize', handleViewportChange)
    setOpen(false)
  }
}
