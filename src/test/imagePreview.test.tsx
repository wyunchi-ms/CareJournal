import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ImagePreview } from '../components/ImagePreview'

const previewMock = vi.hoisted(() => ({ resolvePreviewSource: vi.fn() }))
vi.mock('../services/previewSource', () => previewMock)

afterEach(cleanup)

describe('image preview', () => {
  it('renders the full-screen layer outside transformed list containers', () => {
    const { container } = render(<div className="swipeable-list-surface"><ImagePreview src="data:image/jpeg;base64,preview" alt="检查单" /></div>)

    fireEvent.click(screen.getByRole('button', { name: '放大预览：检查单' }))
    const dialog = screen.getByRole('dialog', { name: '图片预览' })

    expect(dialog.parentElement).toBe(document.body)
    expect(container).not.toContainElement(dialog)
  })

  it('supports explicit zoom and reset controls', () => {
    render(<ImagePreview src="data:image/jpeg;base64,preview" alt="检查单" />)

    fireEvent.click(screen.getByRole('button', { name: '放大预览：检查单' }))
    const previewImage = screen.getAllByAltText('检查单')[1]
    expect(previewImage).toHaveStyle({ transform: 'translate3d(0px, 0px, 0) scale(1)' })

    fireEvent.click(screen.getByRole('button', { name: '放大图片' }))
    expect(previewImage).toHaveStyle({ transform: 'translate3d(0px, 0px, 0) scale(1.5)' })

    fireEvent.click(screen.getByRole('button', { name: '恢复原始缩放' }))
    expect(previewImage).toHaveStyle({ transform: 'translate3d(0px, 0px, 0) scale(1)' })
    expect(screen.getByText('双指缩放，放大后单指拖动；双击可快速切换')).toBeInTheDocument()
  })

  it('downloads a cloud image only when opened', async () => {
    previewMock.resolvePreviewSource.mockResolvedValueOnce('data:image/jpeg;base64,cloud')
    render(<ImagePreview
      src=""
      image={{ id: 'asset-1', assetId: `sha256:${'a'.repeat(64)}`, name: 'MRI.jpg', mimeType: 'image/jpeg', dataUrl: '', sha256: 'a'.repeat(64) }}
      alt="MRI"
    />)

    expect(previewMock.resolvePreviewSource).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: '放大预览：MRI' }))
    await waitFor(() => expect(screen.getByAltText('MRI')).toHaveAttribute('src', 'data:image/jpeg;base64,cloud'))
    expect(previewMock.resolvePreviewSource).toHaveBeenCalledOnce()
  })
})
