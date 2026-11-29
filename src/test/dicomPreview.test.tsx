import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DicomPreview } from '../components/DicomPreview'
import type { StoredImage } from '../types'

const { download, decode } = vi.hoisted(() => ({
  download: vi.fn(async (id: string) => ({
    dataUrl: `data:application/dicom;base64,${id}`,
  })),
  decode: vi.fn(() => ({
    pixels: new Uint8ClampedArray([0, 0, 0, 255]),
    width: 1, height: 1, frameCount: 1, windowCenter: 0, windowWidth: 1,
  })),
}))

vi.mock('../services/cloudSync', () => ({ downloadCloudAsset: download }))
vi.mock('../services/dicom', () => ({ renderDicomFrame: decode }))

const images: StoredImage[] = Array.from({ length: 400 }, (_, i) => ({
  id: `slice-${i}`,
  assetId: `sha256:${String(i).padStart(64, '0')}`,
  name: `slice-${i}.dcm`,
  mimeType: 'application/dicom',
  dataUrl: '',
  sha256: String(i).padStart(64, '0'),
}))

describe('DICOM slice navigation', () => {
  afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); download.mockClear(); decode.mockClear() })

  it('loads only the current file, navigates adjacent slices and jumps directly to a distant slice', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, arrayBuffer: async () => new ArrayBuffer(8) })))
    vi.stubGlobal('ImageData', class { constructor(pixels: Uint8ClampedArray, width: number, height: number) { void pixels; void width; void height } })
    const putImageData = vi.fn()
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
      putImageData,
    } as unknown as CanvasRenderingContext2D)
    render(<DicomPreview image={images[0]} images={images} />)
    expect(screen.getAllByRole('button', { name: /查看 DICOM 影像/ })).toHaveLength(1)
    fireEvent.click(screen.getByRole('button', { name: '查看 DICOM 影像：slice-0.dcm' }))
    await waitFor(() => expect(decode).toHaveBeenCalled())
    expect(download).toHaveBeenCalledTimes(1)
    fireEvent.click(screen.getByRole('button', { name: '下一张影像' }))
    await waitFor(() => expect(download).toHaveBeenCalledTimes(2))
    expect(download).toHaveBeenLastCalledWith(images[1].assetId)
    fireEvent.change(screen.getByRole('spinbutton', { name: '跳转切片' }), { target: { value: '400' } })
    await waitFor(() => expect(download).toHaveBeenCalledTimes(3))
    expect(download).toHaveBeenLastCalledWith(images[399].assetId)
    expect(screen.getByText('切片 400 / 400')).toBeInTheDocument()
    await waitFor(() => expect(putImageData.mock.calls.length).toBeGreaterThanOrEqual(2))
    fireEvent.change(screen.getByRole('spinbutton', { name: '跳转切片' }), { target: { value: '0400' } })
    expect(download).toHaveBeenCalledTimes(3)
    expect(screen.queryByText('正在读取影像…')).not.toBeInTheDocument()
    expect(screen.getByLabelText('slice-399.dcm 第 1 帧')).not.toHaveAttribute('hidden')
  })
})
