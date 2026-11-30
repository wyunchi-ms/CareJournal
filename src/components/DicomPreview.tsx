import { useCallback, useState } from 'react'
import type { StoredImage } from '../types'
import { OhifViewer, type OhifExam } from './OhifViewer'

export function DicomPreview({ images, archive }: {
  images: StoredImage[]
  archive?: { initialId: string; exams: OhifExam[] }
}) {
  const [viewer, setViewer] = useState<{ images: StoredImage[]; archive: typeof archive }>()
  const close = useCallback(() => setViewer(undefined), [])

  return <>
    <button type="button" className="button primary" onClick={() => setViewer({ images, archive })}>打开影像</button>
    {viewer && <OhifViewer {...viewer} onClose={close} />}
  </>
}
