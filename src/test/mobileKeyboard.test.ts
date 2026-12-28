import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { installMobileKeyboardTracking, isTextInputElement } from '../utils/mobileKeyboard'

function setViewportSize(width: number, height: number) {
  Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: width })
  Object.defineProperty(window, 'innerHeight', { configurable: true, writable: true, value: height })
}

function mockTouchDevice(isTouch: boolean) {
  window.matchMedia = vi.fn().mockImplementation((query: string) => ({
    matches: isTouch && (query.includes('pointer: coarse') || query.includes('hover: none')),
    media: query,
    onchange: null,
    addListener: vi.fn(),
    removeListener: vi.fn(),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    dispatchEvent: vi.fn(),
  }))
}

describe('mobileKeyboard', () => {
  let cleanup: (() => void) | undefined

  beforeEach(() => {
    vi.useFakeTimers()
    document.body.innerHTML = ''
    document.documentElement.classList.remove('mobile-keyboard-open')
    setViewportSize(412, 915)
    mockTouchDevice(true)
  })

  afterEach(() => {
    cleanup?.()
    cleanup = undefined
    vi.useRealTimers()
  })

  it('distinguishes keyboard-opening inputs from non-text controls', () => {
    const searchInput = document.createElement('input')
    searchInput.type = 'search'
    const checkbox = document.createElement('input')
    checkbox.type = 'checkbox'
    const readonlyInput = document.createElement('input')
    readonlyInput.readOnly = true
    const textarea = document.createElement('textarea')

    expect(isTextInputElement(searchInput)).toBe(true)
    expect(isTextInputElement(textarea)).toBe(true)
    expect(isTextInputElement(checkbox)).toBe(false)
    expect(isTextInputElement(readonlyInput)).toBe(false)
  })

  it('hides mobile nav immediately on touch text focus, stays hidden while keyboard resizes viewport, and restores on keyboard dismiss even while focused', () => {
    cleanup = installMobileKeyboardTracking()
    const input = document.createElement('input')
    document.body.appendChild(input)

    input.focus()
    expect(document.documentElement.classList.contains('mobile-keyboard-open')).toBe(true)

    // Android IME opens and shrinks viewport height
    setViewportSize(412, 560)
    window.dispatchEvent(new Event('resize'))
    vi.advanceTimersByTime(800)
    expect(document.documentElement.classList.contains('mobile-keyboard-open')).toBe(true)

    // User dismisses IME with keyboard arrow / Back while input remains focused
    setViewportSize(412, 915)
    window.dispatchEvent(new Event('resize'))
    expect(document.documentElement.classList.contains('mobile-keyboard-open')).toBe(false)

    // User taps the already-focused input again to reopen IME
    input.click()
    expect(document.documentElement.classList.contains('mobile-keyboard-open')).toBe(true)
  })

  it('restores mobile nav on blur without flickering when moving focus directly to another text input', () => {
    cleanup = installMobileKeyboardTracking()
    const first = document.createElement('input')
    const second = document.createElement('input')
    document.body.append(first, second)

    first.focus()
    setViewportSize(412, 560)
    window.dispatchEvent(new Event('resize'))
    expect(document.documentElement.classList.contains('mobile-keyboard-open')).toBe(true)

    first.blur()
    second.focus()
    vi.advanceTimersByTime(100)
    expect(document.documentElement.classList.contains('mobile-keyboard-open')).toBe(true)

    second.blur()
    vi.advanceTimersByTime(100)
    expect(document.documentElement.classList.contains('mobile-keyboard-open')).toBe(false)
  })

  it('does not hide nav on desktop fine-pointer narrow windows without viewport shrink, and falls back if touch device has hardware keyboard', () => {
    mockTouchDevice(false)
    cleanup = installMobileKeyboardTracking()
    const input = document.createElement('input')
    document.body.appendChild(input)

    input.focus()
    expect(document.documentElement.classList.contains('mobile-keyboard-open')).toBe(false)

    cleanup()
    mockTouchDevice(true)
    cleanup = installMobileKeyboardTracking()

    input.blur()
    input.focus()
    expect(document.documentElement.classList.contains('mobile-keyboard-open')).toBe(true)
    // No viewport shrink occurs (e.g. Bluetooth keyboard attached)
    vi.advanceTimersByTime(750)
    expect(document.documentElement.classList.contains('mobile-keyboard-open')).toBe(false)
  })
})
