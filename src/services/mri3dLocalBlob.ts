import { Capacitor } from '@capacitor/core'
import { Directory, Filesystem } from '@capacitor/filesystem'
import { repository } from '../db/repository'
import type { Mri3dModel } from '../types'
import { collectReferencedModelAssetIds } from './mri3dProtocol'

const NATIVE_DIR = 'mri-3d-assets'
const ASSET_ID_PATTERN = /^sha256:([a-f0-9]{64})$/

function sha256FromAssetId(assetId: string): string | null {
  const match = ASSET_ID_PATTERN.exec(assetId)
  return match ? match[1] : null
}

function nativePath(assetId: string): string {
  const hex = sha256FromAssetId(assetId)
  if (!hex) throw new Error('无效的 3D 模型资源标识')
  return `${NATIVE_DIR}/${hex}.bin`
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = ''
  const chunk = 0x8000
  for (let offset = 0; offset < bytes.length; offset += chunk) {
    binary += String.fromCharCode(...bytes.subarray(offset, Math.min(offset + chunk, bytes.length)))
  }
  return btoa(binary)
}

function base64ToBytes(value: string): Uint8Array {
  const binary = atob(value)
  const out = new Uint8Array(binary.length)
  for (let index = 0; index < binary.length; index += 1) {
    out[index] = binary.charCodeAt(index)
  }
  return out
}

export async function sha256BytesHex(bytes: Uint8Array): Promise<string> {
  const copy = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer
  const digest = await crypto.subtle.digest('SHA-256', copy)
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('')
}

export async function readLocalModelBlob(assetId: string): Promise<{ bytes: Uint8Array; mimeType?: string } | undefined> {
  if (!sha256FromAssetId(assetId)) return undefined
  if (Capacitor.isNativePlatform()) {
    try {
      const result = await Filesystem.readFile({
        path: nativePath(assetId),
        directory: Directory.Data,
      })
      if (typeof result.data === 'string') {
        return { bytes: base64ToBytes(result.data) }
      }
      if (result.data instanceof Blob) {
        return { bytes: new Uint8Array(await result.data.arrayBuffer()) }
      }
      return undefined
    } catch {
      return undefined
    }
  }
  const stored = await repository.getModelBlob(assetId)
  if (!stored) return undefined
  return { bytes: new Uint8Array(stored.bytes), mimeType: stored.mimeType }
}

export async function hasLocalModelBlob(assetId: string): Promise<boolean> {
  if (!sha256FromAssetId(assetId)) return false
  if (Capacitor.isNativePlatform()) {
    try {
      await Filesystem.stat({ path: nativePath(assetId), directory: Directory.Data })
      return true
    } catch {
      return false
    }
  }
  return Boolean(await repository.getModelBlob(assetId))
}

export async function writeLocalModelBlob(assetId: string, bytes: Uint8Array, mimeType: string): Promise<void> {
  if (!sha256FromAssetId(assetId)) throw new Error('无效的 3D 模型资源标识')
  if (Capacitor.isNativePlatform()) {
    await Filesystem.writeFile({
      path: nativePath(assetId),
      directory: Directory.Data,
      data: bytesToBase64(bytes),
      recursive: true,
    })
    return
  }
  const copy = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer
  await repository.putModelBlob(assetId, copy, mimeType || 'application/octet-stream')
}

export async function deleteLocalModelBlob(assetId: string): Promise<void> {
  if (!sha256FromAssetId(assetId)) return
  if (Capacitor.isNativePlatform()) {
    try {
      await Filesystem.deleteFile({ path: nativePath(assetId), directory: Directory.Data })
    } catch {
      // Ignore already-deleted files
    }
    return
  }
  await repository.deleteModelBlob(assetId)
}

export async function gcLocalModelBlobs(models: Mri3dModel[]): Promise<number> {
  const retained = collectReferencedModelAssetIds(models)
  if (Capacitor.isNativePlatform()) {
    try {
      const listing = await Filesystem.readdir({ path: NATIVE_DIR, directory: Directory.Data })
      let deleted = 0
      for (const entry of listing.files) {
        const match = /^([a-f0-9]{64})\.bin$/.exec(entry.name)
        if (!match) continue
        const assetId = `sha256:${match[1]}`
        if (!retained.has(assetId)) {
          await Filesystem.deleteFile({ path: `${NATIVE_DIR}/${entry.name}`, directory: Directory.Data }).catch(() => undefined)
          deleted += 1
        }
      }
      return deleted
    } catch {
      return 0
    }
  }
  return repository.pruneModelBlobs(retained)
}
