import { act, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DicomPreview } from '../components/DicomPreview'
import type { StoredImage } from '../types'

const { download } = vi.hoisted(() => ({
  download: vi.fn<(image: StoredImage) => Promise<Blob>>(async () => new Blob(['DICM'])),
}))

vi.mock('../services/cloudSync', () => ({
  DICOM_READ_CONCURRENCY: 4,
  createCloudAssetSession: () => undefined,
  prefetchCloudAssetUrls: async () => undefined,
  readDicomBytes: (image: StoredImage) => image.dataUrl ? new Blob(['DICM']) : download(image),
}))

const images: StoredImage[] = Array.from({ length: 400 }, (_, i) => ({
  id: `slice-${i}`,
  assetId: `sha256:${String(i).padStart(64, '0')}`,
  name: `slice-${i}.dcm`,
  mimeType: 'application/dicom',
  dataUrl: '',
  sha256: String(i).padStart(64, '0'),
}))

describe('OHIF exam viewer', () => {
  afterEach(() => download.mockClear())

  it('passes files only to the authenticated embedded OHIF frame', async () => {
    const local = { ...images[0], dataUrl: 'data:application/dicom;base64,RElDTQ==' }
    render(<DicomPreview images={[local, images[1]]} />)
    fireEvent.click(screen.getByRole('button', { name: '打开影像' }))
    const frame = screen.getByTitle('OHIF DICOM 阅片器') as HTMLIFrameElement
    const port = { onmessage: vi.fn(), postMessage: vi.fn(), close: vi.fn() }
    const ready = (origin: string) => window.dispatchEvent(Object.assign(new Event('message'), {
      origin,
      source: frame.contentWindow,
      data: { type: 'carejournal-ohif:ready' },
      ports: [port],
    }))
    ready('https://unrelated.invalid')
    expect(port.postMessage).not.toHaveBeenCalled()
    ready(window.location.origin)
    expect(port.postMessage).toHaveBeenLastCalledWith({ type: 'connect', total: 2, concurrency: 4 })

    await act(async () => { await port.onmessage({ data: { type: 'next' } }) })
    expect(port.postMessage).toHaveBeenLastCalledWith({ type: 'file', file: expect.objectContaining({ name: local.name, size: 4 }) })
    expect(download).not.toHaveBeenCalled()
    await act(async () => { await port.onmessage({ data: { type: 'next' } }) })
    expect(download).toHaveBeenCalledExactlyOnceWith(images[1])
    expect(port.postMessage).toHaveBeenLastCalledWith({ type: 'file', file: expect.objectContaining({ name: images[1].name, size: 4 }) })
    fireEvent.click(screen.getByRole('button', { name: '关闭 DICOM 阅片' }))
    expect(port.close).toHaveBeenCalledOnce()
  })

  it('delivers the first available image before slower reads, with bounded credits and nonfatal failures', async () => {
    let finish!: (value: Blob) => void
    download.mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
      .mockResolvedValueOnce(new Blob(['DICM']))
      .mockRejectedValueOnce(new Error('Unavailable'))
    render(<DicomPreview images={images.slice(0, 6)} />)
    fireEvent.click(screen.getByRole('button', { name: '打开影像' }))
    const frame = screen.getByTitle('OHIF DICOM 阅片器') as HTMLIFrameElement
    const port = { onmessage: vi.fn(), postMessage: vi.fn(), close: vi.fn() }
    await act(async () => {
      window.dispatchEvent(Object.assign(new Event('message'), {
        origin: window.location.origin, source: frame.contentWindow,
        data: { type: 'carejournal-ohif:ready' }, ports: [port],
      }))
      for (let i = 0; i < 5; i++) void port.onmessage({ data: { type: 'next' } })
    })
    expect(download).toHaveBeenCalledTimes(4)
    expect(port.postMessage.mock.calls[1][0]).toMatchObject({ type: 'file', file: { name: images[1].name } })
    expect(port.postMessage).toHaveBeenCalledWith({ type: 'skipped' })
    await act(async () => { await port.onmessage({ data: { type: 'parsed', ok: true } }) })
    expect(screen.getByRole('status')).toHaveTextContent('已加载 1 / 6加载中 2待加载 2失败 1')
    fireEvent.click(screen.getByRole('button', { name: '关闭 DICOM 阅片' }))
    port.postMessage.mockClear()
    await act(async () => finish(new Blob(['DICM'])))
    expect(port.postMessage).not.toHaveBeenCalled()
  })

  it('starts on the selected exam and loads other exams only after switching and connecting the new viewer', async () => {
    const catalog = [
      { id: 'a', date: '2026-03-01', title: '检查 A', bodyRegion: '头颅' },
      { id: 'b', date: '2026-02-01', title: '检查 B', bodyRegion: '脊柱' },
    ]
    render(<DicomPreview images={[images[1]]} archive={{ initialId: 'b', exams: [
      { ...catalog[0], images: [images[0]] },
      { ...catalog[1], images: [images[1]] },
    ] }} />)
    fireEvent.click(screen.getByRole('button', { name: '打开影像' }))
    expect(screen.getByRole('status')).toHaveTextContent('正在启动 OHIF')
    expect(screen.queryByRole('combobox')).not.toBeInTheDocument()
    const frame = screen.getByTitle('OHIF DICOM 阅片器') as HTMLIFrameElement
    expect(frame).toHaveAttribute('src', expect.stringContaining('/ohif/index.html?stream=3#/localbasic'))
    expect(screen.queryByRole('button', { name: '基础阅片' })).not.toBeInTheDocument()
    expect(download).not.toHaveBeenCalled()

    const connect = (child: HTMLIFrameElement) => {
      const port = { onmessage: vi.fn(), postMessage: vi.fn(), close: vi.fn() }
      window.dispatchEvent(Object.assign(new Event('message'), {
        origin: window.location.origin, source: child.contentWindow,
        data: { type: 'carejournal-ohif:ready' }, ports: [port],
      }))
      return port
    }
    const first = connect(frame)
    expect(first.postMessage).toHaveBeenLastCalledWith({ type: 'connect', catalog, examId: 'b', total: 1, concurrency: 4 })
    await act(async () => { await first.onmessage({ data: { type: 'next' } }) })
    expect(download.mock.calls).toEqual([[images[1]]])
    await act(async () => { await first.onmessage({ data: { type: 'opened' } }) })
    expect(screen.queryByRole('button', { name: '关闭 DICOM 阅片' })).not.toBeInTheDocument()
    await act(async () => { await first.onmessage({ data: { type: 'select-exam', id: 'unknown' } }) })
    expect(first.close).not.toHaveBeenCalled()
    await act(async () => { await first.onmessage({ data: { type: 'select-exam', id: 'a' } }) })
    expect(first.close).toHaveBeenCalledOnce()
    const second = connect(screen.getByTitle('OHIF DICOM 阅片器') as HTMLIFrameElement)
    expect(second.postMessage).toHaveBeenLastCalledWith({ type: 'connect', catalog, examId: 'a', total: 1, concurrency: 4 })
    await act(async () => { await second.onmessage({ data: { type: 'next' } }) })
    expect(download.mock.calls).toEqual([[images[1]], [images[0]]])
    await act(async () => { await second.onmessage({ data: { type: 'close' } }) })
    expect(screen.queryByRole('dialog', { name: 'OHIF 影像阅片' })).not.toBeInTheDocument()
    expect(second.close).toHaveBeenCalledOnce()
  })
})
