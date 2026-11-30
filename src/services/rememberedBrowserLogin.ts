import Dexie, { type EntityTable } from 'dexie'
import type { BrowserCloudProfile } from './browserCloudProfile'

interface RememberedLogin {
  id: 'active'
  profile: BrowserCloudProfile
  key: CryptoKey
  iv: Uint8Array<ArrayBuffer>
  ciphertext: ArrayBuffer
}

const db = new Dexie('carejournal-browser-login-v1') as Dexie & { logins: EntityTable<RememberedLogin, 'id'> }
db.version(1).stores({ logins: 'id' })
const associatedData = (profile: BrowserCloudProfile) => new TextEncoder().encode(JSON.stringify([profile.endpoint, profile.username]))

export async function saveRememberedBrowserLogin(profile: BrowserCloudProfile, password: string) {
  const key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt'])
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const ciphertext = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: associatedData(profile) }, key, new TextEncoder().encode(password))
  await db.logins.put({ id: 'active', profile: { endpoint: profile.endpoint, username: profile.username }, key, iv, ciphertext })
}

export function readRememberedBrowserProfile() {
  return db.logins.get('active').then((login) => login?.profile)
}

export async function readRememberedBrowserPassword(profile: BrowserCloudProfile) {
  const login = await db.logins.get('active')
  if (!login || login.profile.endpoint !== profile.endpoint || login.profile.username !== profile.username) return undefined
  const bytes = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: login.iv, additionalData: associatedData(profile) }, login.key, login.ciphertext)
  return new TextDecoder().decode(bytes)
}

export function clearRememberedBrowserLogin() {
  return db.logins.delete('active')
}
