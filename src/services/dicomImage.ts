import type { StoredImage } from '../types'

export function isDicomImage(image: StoredImage) {
  return image.mimeType === 'application/dicom' || /\.(?:dcm|dicom)$/i.test(image.name)
}
