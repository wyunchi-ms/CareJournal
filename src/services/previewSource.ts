import type { StoredImage } from '../types'
import { downloadCloudAsset } from './cloudSync'
import { materializeStoredImage } from './folderImport'
import { storedImageSource } from './imageStorage'

export async function resolvePreviewSource(image: StoredImage) {
  const materialized = image.assetId
    ? await downloadCloudAsset(image.assetId)
    : await materializeStoredImage(image)
  const source = storedImageSource(materialized)
  if (!source) throw new Error('影像内容不可用，请连接云端或重新导入原文件')
  return source
}
