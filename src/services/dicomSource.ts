import type { StoredImage } from '../types'
import { createCloudAssetSession, readDicomBytes } from './cloudSync'

export { isDicomImage } from './dicomImage'

export function createDicomReader() {
  const session = createCloudAssetSession()
  return (image: StoredImage) => readDicomBytes(image, session)
}
