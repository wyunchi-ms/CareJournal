import { Capacitor, registerPlugin } from '@capacitor/core'
import { getHarmonyBridge, isHarmonyPlatform } from '../platform/harmonyBridge'

interface SecureCloudCredentialPlugin {
  get(): Promise<{ value: string | null }>
  set(options: { value: string }): Promise<void>
  remove(): Promise<void>
}

const SecureCloudCredentials = registerPlugin<SecureCloudCredentialPlugin>('SecureCloudCredentials')

function assertAndroid() {
  if (Capacitor.getPlatform() !== 'android') {
    throw new Error('云同步凭据目前仅支持 Android 安全存储')
  }
}

export async function getSecureCloudCredentials() {
  if (isHarmonyPlatform()) return (await getHarmonyBridge().cloudCredentialsGet()) || null
  assertAndroid()
  const { value } = await SecureCloudCredentials.get()
  return value
}

export async function setSecureCloudCredentials(value: string) {
  if (isHarmonyPlatform()) return getHarmonyBridge().cloudCredentialsSet(value)
  assertAndroid()
  await SecureCloudCredentials.set({ value })
}

export async function removeSecureCloudCredentials() {
  if (isHarmonyPlatform()) return getHarmonyBridge().cloudCredentialsRemove()
  assertAndroid()
  await SecureCloudCredentials.remove()
}
