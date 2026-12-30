import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DicomPreview } from '../components/DicomPreview'
import { OhifViewer } from '../components/OhifViewer'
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
    expect(port.postMessage).toHaveBeenLastCalledWith({ type: 'connect', total: 2, concurrency: 4, mriModels: [] })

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

  it('starts on the selected exam and streams additional exams in-place for multi-date comparison', async () => {
    const catalog = [
      { id: 'a', date: '2026-03-01', title: '检查 A', bodyRegion: '头颅' },
      { id: 'b', date: '2026-02-01', title: '检查 B', bodyRegion: '脊柱' },
    ]
    render(<DicomPreview images={[images[1], images[2]]} archive={{ initialId: 'b', exams: [
      { ...catalog[0], images: [images[0]] },
      { ...catalog[1], images: [images[1], images[2]] },
    ] }} />)
    fireEvent.click(screen.getByRole('button', { name: '打开影像' }))
    expect(screen.getByRole('status')).toHaveTextContent('正在启动 OHIF')
    expect(screen.queryByRole('combobox')).not.toBeInTheDocument()
    const frame = screen.getByTitle('OHIF DICOM 阅片器') as HTMLIFrameElement
    expect(frame.getAttribute('src')).toMatch(/\/ohif\/index\.html\?stream=4&v=[^#]+#\/localbasic$/)
    expect(screen.queryByRole('button', { name: '基础阅片' })).not.toBeInTheDocument()
    expect(download).not.toHaveBeenCalled()

    const expectedCatalog = catalog.map((item) => ({ ...item, has3d: false }))
    const port = { onmessage: vi.fn(), postMessage: vi.fn(), close: vi.fn() }
    window.dispatchEvent(Object.assign(new Event('message'), {
      origin: window.location.origin, source: frame.contentWindow,
      data: { type: 'carejournal-ohif:ready' }, ports: [port],
    }))
    expect(port.postMessage).toHaveBeenLastCalledWith({
      type: 'connect',
      catalog: expectedCatalog,
      examId: 'b',
      total: 2,
      concurrency: 4,
      mriModels: [],
      mriModelsByExam: {},
    })
    await act(async () => { await port.onmessage({ data: { type: 'next' } }) })
    expect(download.mock.calls).toEqual([[images[1]]])
    expect(port.postMessage).toHaveBeenLastCalledWith({
      type: 'file',
      examId: 'b',
      file: expect.objectContaining({ name: images[1].name }),
    })
    await act(async () => { await port.onmessage({ data: { type: 'opened' } }) })
    expect(screen.queryByRole('button', { name: '关闭 DICOM 阅片' })).not.toBeInTheDocument()

    // Unknown or already-loaded exam ids are ignored without closing the OHIF session
    await act(async () => { await port.onmessage({ data: { type: 'load-exam', id: 'unknown' } }) })
    await act(async () => { await port.onmessage({ data: { type: 'load-exam', id: 'b' } }) })
    expect(port.close).not.toHaveBeenCalled()

    // Requesting another exam streams it into the SAME OHIF session with priority over remaining initial slices
    await act(async () => { await port.onmessage({ data: { type: 'load-exam', id: 'a' } }) })
    expect(port.close).not.toHaveBeenCalled()
    expect(port.postMessage).toHaveBeenLastCalledWith({ type: 'exam-stream', examId: 'a', total: 1 })
    await act(async () => { await port.onmessage({ data: { type: 'next' } }) })
    expect(download.mock.calls).toEqual([[images[1]], [images[0]]])
    expect(port.postMessage).toHaveBeenLastCalledWith({
      type: 'file',
      examId: 'a',
      file: expect.objectContaining({ name: images[0].name }),
    })
    // Next pull resumes remaining slice of initial exam 'b'
    await act(async () => { await port.onmessage({ data: { type: 'next' } }) })
    expect(download.mock.calls).toEqual([[images[1]], [images[0]], [images[2]]])
    expect(port.postMessage).toHaveBeenLastCalledWith({
      type: 'file',
      examId: 'b',
      file: expect.objectContaining({ name: images[2].name }),
    })

    await act(async () => { await port.onmessage({ data: { type: 'close' } }) })
    expect(screen.queryByRole('dialog', { name: 'OHIF 影像阅片' })).not.toBeInTheDocument()
    expect(port.close).toHaveBeenCalledOnce()
  })

  it('streams all files beyond read concurrency without deadlocking while OHIF waits for route', async () => {
    const fs = await import('node:fs')
    const path = await import('node:path')
    const vm = await import('node:vm')
    const bridgeCode = fs.readFileSync(path.resolve(process.cwd(), 'scripts/ohif/bridge.js'), 'utf8')

    const totalFiles = 14
    const images: StoredImage[] = Array.from({ length: totalFiles }, (_, i) => ({
      id: `dcm-${i}`,
      assetId: `sha256:${String(i).padStart(64, '0')}`,
      name: `slice-${i}.dcm`,
      mimeType: 'application/dicom',
      dataUrl: '',
      sha256: String(i).padStart(64, '0'),
    }))
    download.mockResolvedValue(new Blob(['DICM'], { type: 'application/dicom' }))

    render(<OhifViewer images={images} onClose={() => undefined} />)
    const frame = screen.getByTitle('OHIF DICOM 阅片器') as HTMLIFrameElement

    let postedPort: MessagePort | null = null
    const sandbox: Record<string, unknown> = {
      console,
      Math,
      Map,
      Set,
      Promise,
      Array,
      Number,
      String,
      Object,
      Date,
      URL,
      URLSearchParams,
      performance: { now: () => 0 },
      requestAnimationFrame: (fn: () => void) => fn(),
      setTimeout,
      clearTimeout,
      parent: {
        postMessage: (_msg: unknown, _origin: string, transfer?: MessagePort[]) => {
          postedPort = transfer?.[0] ?? null
        },
      },
      location: { href: 'http://localhost/ohif/', origin: 'http://localhost', search: '' },
      document: { addEventListener: () => undefined, querySelector: () => null, querySelectorAll: () => [] },
      matchMedia: () => ({ matches: false }),
      addEventListener: () => undefined,
      MessageChannel,
    }
    sandbox.window = sandbox
    sandbox.self = sandbox
    vm.runInNewContext(bridgeCode, sandbox)

    const bridge = sandbox.CareJournalOhif as {
      connect: (importFiles: (stream: AsyncIterable<{ file: File; examId?: string }>) => Promise<void>) => void
      parsed: (ok: boolean, examId?: string) => void
    }
    const parsedNames: string[] = []
    let importDone = false
    bridge.connect(async (stream) => {
      for await (const item of stream) {
        parsedNames.push(item.file.name)
        bridge.parsed(true, item.examId)
        // Simulate OHIF route initialization pause after the very first slice
        if (parsedNames.length === 1) {
          await new Promise((resolve) => setTimeout(resolve, 40))
        }
      }
      importDone = true
    })

    expect(postedPort).not.toBeNull()
    await act(async () => {
      window.dispatchEvent(new MessageEvent('message', {
        data: { type: 'carejournal-ohif:ready' },
        origin: window.location.origin,
        source: frame.contentWindow,
        ports: [postedPort!],
      }))
    })

    await waitFor(() => {
      expect(importDone).toBe(true)
      expect(parsedNames).toHaveLength(totalFiles)
    }, { timeout: 3000 })
    expect(download).toHaveBeenCalledTimes(totalFiles)
    expect(download.mock.calls[0][0].name).toBe('slice-0.dcm')
    expect(download.mock.calls[totalFiles - 1][0].name).toBe(`slice-${totalFiles - 1}.dcm`)
  })
})
