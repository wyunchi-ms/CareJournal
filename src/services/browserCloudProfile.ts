import { normalizedEndpoint } from './cloudEndpoint'
import { clearRememberedBrowserLogin, readRememberedBrowserPassword, saveRememberedBrowserLogin } from './rememberedBrowserLogin'

export interface BrowserCloudProfile {
  endpoint: string
  username: string
}

const profileStorageKey = 'carejournal-browser-profiles-v1'
let active: { profile: BrowserCloudProfile; databaseName: string; remembered: boolean } | undefined
let token: { value: string; expiresAt: number } | undefined
let renewing: Promise<string | undefined> | undefined

export function normalizeBrowserProfile(profile: BrowserCloudProfile): BrowserCloudProfile {
  const endpoint = normalizedEndpoint(profile.endpoint)
  const username = profile.username.trim()
  if (!username) throw new Error('请输入用户名')
  return { endpoint, username }
}

export function browserProfiles(): BrowserCloudProfile[] {
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(profileStorageKey) ?? '[]')
    if (!Array.isArray(stored)) return []
    return stored.flatMap((item) => {
      try { return [normalizeBrowserProfile(item)] } catch { return [] }
    })
  } catch {
    return []
  }
}

export function rememberBrowserProfile(profile: BrowserCloudProfile) {
  const { endpoint, username } = normalizeBrowserProfile(profile)
  const otherProfiles = browserProfiles().filter((item) => item.endpoint !== endpoint || item.username !== username)
  localStorage.setItem(profileStorageKey, JSON.stringify([{ endpoint, username }, ...otherProfiles]))
}

export function forgetBrowserProfile(profile: BrowserCloudProfile) {
  const { endpoint, username } = normalizeBrowserProfile(profile)
  localStorage.setItem(profileStorageKey, JSON.stringify(browserProfiles().filter((item) =>
    item.endpoint !== endpoint || item.username !== username)))
}

export async function browserDatabaseName(profile: BrowserCloudProfile) {
  const { endpoint, username } = normalizeBrowserProfile(profile)
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify([endpoint, username])))
  return `carejournal-web-v1-${Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('')}`
}

export function getBrowserCloudProfile() {
  return active?.profile
}

export function getBrowserDatabaseName() {
  return active?.databaseName
}

export function getBrowserCloudToken() {
  if (token && token.expiresAt <= Date.now()) token = undefined
  return token?.value
}

export function lockBrowserCloud() {
  token = undefined
}

export function canResumeBrowserCloud() {
  return Boolean(active?.remembered)
}

class BrowserLoginRejected extends Error {}

export async function resumeBrowserCloud() {
  const currentToken = getBrowserCloudToken()
  if (currentToken) return currentToken
  const workspace = active
  if (!workspace?.remembered) return undefined
  renewing ??= (async () => {
    const password = await readRememberedBrowserPassword(workspace.profile).catch(() => undefined)
    if (!password) {
      workspace.remembered = false
      return undefined
    }
    try {
      token = await verifyBrowserCloud(workspace.profile, password)
      return token.value
    } catch (error) {
      if (error instanceof BrowserLoginRejected) {
        workspace.remembered = false
        await clearRememberedBrowserLogin()
      }
      throw error
    }
  })().finally(() => { renewing = undefined })
  return renewing
}

export async function verifyBrowserCloud(profile: BrowserCloudProfile, password: string) {
  const { endpoint, username } = normalizeBrowserProfile(profile)
  let response: Response
  try {
    response = await fetch(`${endpoint}/api/v1/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username, password }),
      credentials: 'omit',
      redirect: 'error',
      cache: 'no-store',
      signal: AbortSignal.timeout(20_000),
    })
  } catch {
    throw new Error('无法连接服务器，请检查网络、HTTPS 地址和服务器的跨域（CORS）设置')
  }
  if (response.status === 401) throw new BrowserLoginRejected('用户名或密码不正确，请重新登录')
  if (!response.ok) throw new Error(`服务器登录失败（HTTP ${response.status}）`)
  const payload = await response.json().catch(() => null) as { token?: unknown; expiresIn?: unknown } | null
  if (typeof payload?.token !== 'string' || !payload.token.trim()) {
    throw new Error('此服务器没有返回有效的 CareJournal 登录凭据')
  }
  const duration = typeof payload.expiresIn === 'number' && Number.isFinite(payload.expiresIn) && payload.expiresIn > 0
    ? Math.min(payload.expiresIn, 30 * 24 * 3600) : 3600
  return { value: payload.token, expiresAt: Date.now() + duration * 1000 }
}

export async function openBrowserProfile(profile: BrowserCloudProfile, session?: Awaited<ReturnType<typeof verifyBrowserCloud>>, remembered = false) {
  if (active) throw new Error('请先关闭当前档案再切换')
  const normalized = normalizeBrowserProfile(profile)
  active = { profile: Object.freeze(normalized), databaseName: await browserDatabaseName(normalized), remembered }
  token = session
}

export async function unlockBrowserCloud(password: string, remember = false) {
  if (!active) throw new Error('请先选择云档案')
  token = await verifyBrowserCloud(active.profile, password)
  if (remember) await saveRememberedBrowserLogin(active.profile, password)
  active.remembered = remember
}
