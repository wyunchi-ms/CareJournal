import { ChevronLeft, ChevronRight, Minus, Plus, X } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { isTopModal, registerModal, unregisterModal } from './modalStack'
import { materializeStoredImage } from '../services/folderImport'
import { downloadCloudAsset } from '../services/cloudSync'
import { renderDicomFrame } from '../services/dicom'
import type { StoredImage } from '../types'

export function DicomPreview({ image, images = [image] }: { image: StoredImage; images?: StoredImage[] }) {
  const [open, setOpen] = useState(false)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [sliceIndex, setSliceIndex] = useState(0)
  const [frameNumber, setFrameNumber] = useState(0)
  const [frameCount, setFrameCount] = useState(1)
  const [windowCenter, setWindowCenter] = useState<number>()
  const [windowWidth, setWindowWidth] = useState<number>()
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const bytesRef = useRef<ArrayBuffer | null>(null)
  const stackId = useRef(Symbol('dicom-preview'))
  const selected = images[sliceIndex] ?? image
  const lastSlice = images.length - 1
  const goToSlice = useCallback((index: number) => {
    if (index < 0 || index > lastSlice || index === sliceIndex) return
    setFrameNumber(0)
    setFrameCount(1)
    setLoading(true)
    setError('')
    setWindowCenter(undefined)
    setWindowWidth(undefined)
    bytesRef.current = null
    setSliceIndex(index)
  }, [lastSlice, sliceIndex])

  const close = useCallback(() => setOpen(false), [])

  useEffect(() => {
    if (!open) return
    const id = stackId.current
    const handleKeyDown = (event: KeyboardEvent) => {
      if (!isTopModal(id)) return
      if (event.key === 'Escape') close()
      if (event.key === 'ArrowLeft') {
        if (frameNumber > 0) setFrameNumber((current) => current - 1)
        else goToSlice(sliceIndex - 1)
      }
      if (event.key === 'ArrowRight') {
        if (frameNumber < frameCount - 1) setFrameNumber((current) => current + 1)
        else goToSlice(sliceIndex + 1)
      }
    }
    const previousOverflow = document.body.style.overflow
    registerModal(id, close)
    document.body.style.overflow = 'hidden'
    window.addEventListener('keydown', handleKeyDown)
    return () => {
      document.body.style.overflow = previousOverflow
      window.removeEventListener('keydown', handleKeyDown)
      unregisterModal(id)
    }
  }, [close, frameCount, frameNumber, goToSlice, open, sliceIndex])

  useEffect(() => {
    if (!open) return
    let active = true
    bytesRef.current = null
    void (async () => {
      try {
        let materialized: StoredImage
        if (selected.dataUrl) materialized = selected
        else if (selected.assetId) materialized = await downloadCloudAsset(selected.assetId)
        else materialized = await materializeStoredImage(selected)
        if (!materialized.dataUrl) throw new Error('DICOM 内容不可用，请连接云端或重新导入原文件')
        const response = await fetch(materialized.dataUrl)
        if (!response.ok) throw new Error('无法读取 DICOM 图像')
        const bytes = await response.arrayBuffer()
        if (!active) return
        bytesRef.current = bytes
        setFrameNumber(0)
        setWindowCenter(undefined)
        setWindowWidth(undefined)
        const initial = renderDicomFrame(bytes, 0)
        setFrameCount(initial.frameCount)
        setWindowCenter(initial.windowCenter)
        setWindowWidth(initial.windowWidth)
      } catch (loadError) {
        if (active) setError(loadError instanceof Error ? loadError.message : 'DICOM 加载失败')
      } finally {
        if (active) setLoading(false)
      }
    })()
    return () => { active = false }
  }, [selected, open])

  useEffect(() => {
    const canvas = canvasRef.current
    const bytes = bytesRef.current
    if (!open || !canvas || !bytes || windowCenter === undefined || windowWidth === undefined) return
    try {
      const frame = renderDicomFrame(bytes, frameNumber, { center: windowCenter, width: windowWidth })
      const context = canvas.getContext('2d')
      if (!context) throw new Error('当前设备无法显示 DICOM 图像')
      canvas.width = frame.width
      canvas.height = frame.height
      context.putImageData(new ImageData(new Uint8ClampedArray(frame.pixels), frame.width, frame.height), 0, 0)
      setFrameCount(frame.frameCount)
    } catch (renderError) {
      setError(renderError instanceof Error ? renderError.message : 'DICOM 帧渲染失败')
    }
  }, [frameNumber, open, windowCenter, windowWidth])

  return <>
    <button
      type="button"
      className="dicom-preview-trigger"
      onClick={() => { setSliceIndex(0); setFrameNumber(0); setLoading(true); setError(''); setWindowCenter(undefined); setWindowWidth(undefined); setOpen(true) }}
      aria-label={`查看 DICOM 影像：${image.name}`}
      title={`查看 DICOM 影像：${image.name}`}
    >
      <span className="dicom-thumbnail" aria-hidden="true">DICOM</span>
      <span><strong>{image.name}</strong><small>{images.length > 1 ? `${images.length} 张 DICOM 切片 · 点击查看` : image.assetId ? 'DICOM 医学影像 · 点击查看' : '本地 DICOM 医学影像 · 点击查看'}</small></span>
    </button>
    {open && createPortal(<div className="pdf-preview-backdrop" role="dialog" aria-modal="true" aria-label="DICOM 影像阅片" onMouseDown={(event) => { if (event.target === event.currentTarget) close() }}>
      <div className="dicom-viewer">
        <div className="pdf-preview-toolbar">
          <strong title={selected.name}>{selected.name}</strong>
          <div>
            <button type="button" className="icon-button" disabled={loading || windowWidth === undefined} onClick={() => setWindowWidth((value) => Math.max(1, (value ?? 1) * 0.8))} aria-label="减小窗宽" title="减小窗宽"><Minus /></button>
            <button type="button" className="icon-button" disabled={loading || windowWidth === undefined} onClick={() => setWindowWidth((value) => (value ?? 1) * 1.25)} aria-label="增大窗宽" title="增大窗宽"><Plus /></button>
            <button type="button" className="icon-button" onClick={close} aria-label="关闭 DICOM 阅片" title="关闭"><X /></button>
          </div>
        </div>
        <div className="dicom-preview-stage">
          {loading && <span className="pdf-preview-status"><span className="spinner" />正在读取影像…</span>}
          {error && <span className="pdf-preview-status error" role="alert">{error}</span>}
          <canvas ref={canvasRef} hidden={loading || Boolean(error)} aria-label={`${selected.name} 第 ${frameNumber + 1} 帧`} />
        </div>
        <div className="pdf-preview-pagination">
          <button type="button" className="icon-button" disabled={sliceIndex === 0 && frameNumber === 0} onClick={() => { if (frameNumber > 0) setFrameNumber(frameNumber - 1); else goToSlice(sliceIndex - 1) }} aria-label="上一张影像" title="上一张影像"><ChevronLeft /></button>
          <span>切片 {sliceIndex + 1} / {images.length}{frameCount > 1 && ` · 帧 ${frameNumber + 1} / ${frameCount}`}</span>
          <button type="button" className="icon-button" disabled={sliceIndex === lastSlice && frameNumber >= frameCount - 1} onClick={() => { if (frameNumber < frameCount - 1) setFrameNumber(frameNumber + 1); else goToSlice(sliceIndex + 1) }} aria-label="下一张影像" title="下一张影像"><ChevronRight /></button>
          {images.length > 1 && <label className="dicom-jump">跳转切片 <input type="number" min={1} max={images.length} value={sliceIndex + 1} onChange={(event) => {
            const value = Number(event.target.value)
            if (Number.isInteger(value) && value >= 1 && value <= images.length) goToSlice(value - 1)
          }} /></label>}
        </div>
      </div>
    </div>, document.body)}
  </>
}
