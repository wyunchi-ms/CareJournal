import type { StoredImage } from '../types'
import { createCloudAssetSession, prefetchCloudAssetUrls, readDicomBytes } from './cloudSync'

export { isDicomImage } from './dicomImage'

export function createDicomReader(images?: StoredImage[]) {
  const session = createCloudAssetSession()
  const candidateIds = images
    ? [...new Set(images.filter((image) => !image.dataUrl && image.assetId).map((image) => image.assetId!))]
    : []
  let prefetched: Promise<void> | undefined
  const ensurePrefetched = candidateIds.length > 1
    ? () => {
      prefetched ??= prefetchCloudAssetUrls(candidateIds, session).catch(() => undefined)
      return prefetched
    }
    : undefined
  return (image: StoredImage) => readDicomBytes(image, session, ensurePrefetched)
}
