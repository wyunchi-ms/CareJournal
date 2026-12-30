import { normalizedEndpoint } from './cloudEndpoint'
import { clearRememberedBrowserLogin, readRememberedBrowserPassword, saveRememberedBrowserLogin } from './rememberedBrowserLogin'

export interface BrowserCloudProfile {
  endpoint: string
  username: string
}

export interface BrowserShareMeta {
  shareId: string
  expiresAt: string
  label: string
}

export interface BrowserShareRedeemResult {
  token: string
  expiresAt: number
  shareId: string
  shareExpiresAt: string
  label: string
  username: string
}

export interface ParsedShareLink {
  shareCode: string
  endpoint: string
  targetRoute?: string
}

interface StoredShareSession {
  endpoint: string
  shareCode: string
  shareId: string
  expiresAt: string
  label: string
}

interface ActiveShareState extends BrowserShareMeta {
  shareCode: string
  invalidatedReason?: string
}

const profileStorageKey = 'carejournal-browser-profiles-v1'
const shareSessionStorageKey = 'carejournal-browser-share-session-v1'
let active: {
  profile: BrowserCloudProfile
  databaseName: string
  remembered: boolean
  share?: ActiveShareState
} | undefined
let token: { value: string; expiresAt: number } | undefined
let renewing: Promise<string | undefined> | undefined
const shareInvalidationListeners = new Set<(reason: string) => void>()

export class BrowserShareAccessError extends Error {
  readonly status?: number

  constructor(message: string, status?: number) {
    super(message)
    this.name = 'BrowserShareAccessError'
    this.status = status
  }
}

function notifyShareInvalidated(reason: string) {
  if (active?.share) active.share.invalidatedReason = reason
  token = undefined
  clearActiveShareSession()
  for (const listener of shareInvalidationListeners) {
    try { listener(reason) } catch { /* ignore listener errors */ }
  }
}

export function subscribeBrowserShareInvalidation(listener: (reason: string) => void) {
  shareInvalidationListeners.add(listener)
  return () => { shareInvalidationListeners.delete(listener) }
}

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

export async function browserShareDatabaseName(endpoint: string, shareId: string) {
  const normalized = normalizedEndpoint(endpoint)
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(['share', normalized, shareId])))
  return `carejournal-share-v1-${Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('')}`
}

export function getBrowserCloudProfile() {
  return active?.profile
}

export function getBrowserShareMeta(): BrowserShareMeta | undefined {
  if (!active?.share) return undefined
  return {
    shareId: active.share.shareId,
    expiresAt: active.share.expiresAt,
    label: active.share.label,
  }
}

export function getBrowserShareInvalidatedReason(): string | undefined {
  return active?.share?.invalidatedReason
}

export function isBrowserShareMode() {
  return Boolean(active?.share)
}

export function isBrowserShareExpired() {
  if (!active?.share) return false
  if (active.share.invalidatedReason) return true
  const expiresAt = Date.parse(active.share.expiresAt)
  return !Number.isFinite(expiresAt) || expiresAt <= Date.now()
}

export function getBrowserDatabaseName() {
  return active?.databaseName
}

export function getBrowserCloudToken() {
  if (active?.share && isBrowserShareExpired()) {
    token = undefined
    return undefined
  }
  if (token && token.expiresAt <= Date.now()) token = undefined
  return token?.value
}

export function lockBrowserCloud() {
  token = undefined
}

export function canResumeBrowserCloud() {
  if (active?.share) return !isBrowserShareExpired()
  return Boolean(active?.remembered)
}

export function parseShareLinkFromLocation(loc: { hash: string; search: string; origin: string }): ParsedShareLink | undefined {
  let shareCode = ''
  let rawEndpoint = ''
  let targetRoute: string | undefined

  const rawHash = loc.hash.startsWith('#') ? loc.hash.slice(1) : loc.hash
  if (rawHash) {
    if (rawHash.startsWith('/')) {
      const qIndex = rawHash.indexOf('?')
      if (qIndex >= 0) {
        const routePart = rawHash.slice(0, qIndex)
        const hashParams = new URLSearchParams(rawHash.slice(qIndex + 1))
        shareCode = hashParams.get('share')?.trim() ?? ''
        rawEndpoint = (hashParams.get('endpoint') ?? hashParams.get('server'))?.trim() ?? ''
        if (routePart && routePart !== '/share') targetRoute = routePart
      }
    } else if (rawHash.includes('share=')) {
      const hashParams = new URLSearchParams(rawHash)
      shareCode = hashParams.get('share')?.trim() ?? ''
      rawEndpoint = (hashParams.get('endpoint') ?? hashParams.get('server'))?.trim() ?? ''
    }
  }

  if (!shareCode && loc.search) {
    const searchParams = new URLSearchParams(loc.search)
    shareCode = searchParams.get('share')?.trim() ?? ''
    rawEndpoint = rawEndpoint || ((searchParams.get('endpoint') ?? searchParams.get('server'))?.trim() ?? '')
  }

  if (!shareCode) return undefined
  const endpoint = normalizedEndpoint(rawEndpoint || loc.origin)
  return { shareCode, endpoint, ...(targetRoute ? { targetRoute } : {}) }
}

export function saveActiveShareSession(session: StoredShareSession) {
  try {
    sessionStorage.setItem(shareSessionStorageKey, JSON.stringify(session))
  } catch {
    // Ignore storage quota errors in restricted private browsing contexts.
  }
}

export function readActiveShareSession(): StoredShareSession | undefined {
  try {
    const raw = sessionStorage.getItem(shareSessionStorageKey)
    if (!raw) return undefined
    const parsed = JSON.parse(raw) as Partial<StoredShareSession>
    if (
      typeof parsed?.endpoint !== 'string'
      || typeof parsed?.shareCode !== 'string'
      || typeof parsed?.shareId !== 'string'
      || typeof parsed?.expiresAt !== 'string'
    ) {
      return undefined
    }
    const endpoint = normalizedEndpoint(parsed.endpoint)
    return {
      endpoint,
      shareCode: parsed.shareCode,
      shareId: parsed.shareId,
      expiresAt: parsed.expiresAt,
      label: typeof parsed.label === 'string' ? parsed.label : '',
    }
  } catch {
    return undefined
  }
}

export function clearActiveShareSession() {
  try {
    sessionStorage.removeItem(shareSessionStorageKey)
  } catch {
    // Ignore storage errors.
  }
}

class BrowserLoginRejected extends Error {}

export async function redeemBrowserShare(endpoint: string, shareCode: string): Promise<BrowserShareRedeemResult> {
  const normalized = normalizedEndpoint(endpoint)
  const code = shareCode.trim()
  if (!code) throw new BrowserShareAccessError('分享链接无效，请核对链接是否完整', 401)
  let response: Response
  try {
    response = await fetch(`${normalized}/api/v1/shares/redeem`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ shareCode: code }),
      credentials: 'omit',
      redirect: 'error',
      cache: 'no-store',
      signal: AbortSignal.timeout(20_000),
    })
  } catch {
    throw new BrowserShareAccessError('无法连接分享服务器，请检查网络后重试')
  }
  const payload = await response.json().catch(() => null) as {
    error?: unknown
    token?: unknown
    expiresIn?: unknown
    shareId?: unknown
    shareExpiresAt?: unknown
    label?: unknown
    username?: unknown
  } | null
  if (response.status === 401) {
    throw new BrowserShareAccessError(typeof payload?.error === 'string' ? payload.error : '分享链接无效，请核对链接是否完整', 401)
  }
  if (response.status === 410) {
    throw new BrowserShareAccessError(typeof payload?.error === 'string' ? payload.error : '此分享链接已过期或已被分享者撤销', 410)
  }
  if (response.status === 429) {
    throw new BrowserShareAccessError(typeof payload?.error === 'string' ? payload.error : '访问尝试过多，请稍后再试', 429)
  }
  if (!response.ok) {
    throw new BrowserShareAccessError(typeof payload?.error === 'string' ? payload.error : `无法打开分享链接（HTTP ${response.status}）`, response.status)
  }
  if (
    typeof payload?.token !== 'string'
    || !payload.token.trim()
    || typeof payload.shareId !== 'string'
    || !payload.shareId.trim()
    || typeof payload.shareExpiresAt !== 'string'
    || !Number.isFinite(Date.parse(payload.shareExpiresAt))
  ) {
    throw new BrowserShareAccessError('此服务器没有返回有效的 CareJournal 分享凭据')
  }
  const duration = typeof payload.expiresIn === 'number' && Number.isFinite(payload.expiresIn) && payload.expiresIn > 0
    ? Math.min(payload.expiresIn, 30 * 24 * 3600)
    : 3600
  const shareExpiryMs = Date.parse(payload.shareExpiresAt)
  return {
    token: payload.token,
    expiresAt: Math.min(Date.now() + duration * 1000, shareExpiryMs),
    shareId: payload.shareId,
    shareExpiresAt: payload.shareExpiresAt,
    label: typeof payload.label === 'string' ? payload.label : '',
    username: typeof payload.username === 'string' && payload.username.trim() ? payload.username.trim() : '只读分享',
  }
}

export async function resumeBrowserCloud() {
  const currentToken = getBrowserCloudToken()
  if (currentToken) return currentToken
  const workspace = active
  if (!workspace) return undefined
  if (workspace.share) {
    const share = workspace.share
    if (isBrowserShareExpired()) {
      const reason = share.invalidatedReason || '此分享链接已过期，无法继续访问'
      notifyShareInvalidated(reason)
      throw new BrowserShareAccessError(reason, 410)
    }
    renewing ??= (async () => {
      try {
        const redeemed = await redeemBrowserShare(workspace.profile.endpoint, share.shareCode)
        share.expiresAt = redeemed.shareExpiresAt
        share.label = redeemed.label
        token = { value: redeemed.token, expiresAt: redeemed.expiresAt }
        saveActiveShareSession({
          endpoint: workspace.profile.endpoint,
          shareCode: share.shareCode,
          shareId: share.shareId,
          expiresAt: share.expiresAt,
          label: share.label,
        })
        return token.value
      } catch (error) {
        if (error instanceof BrowserShareAccessError && (error.status === 401 || error.status === 410)) {
          notifyShareInvalidated(error.message)
        }
        throw error
      }
    })().finally(() => { renewing = undefined })
    return renewing
  }
  if (!workspace.remembered) return undefined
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

export async function openBrowserShareProfile(endpoint: string, shareCode: string, redeemed: BrowserShareRedeemResult) {
  if (active) throw new Error('请先关闭当前档案再切换')
  const normalized = normalizedEndpoint(endpoint)
  const profile = Object.freeze({ endpoint: normalized, username: redeemed.username })
  const databaseName = await browserShareDatabaseName(normalized, redeemed.shareId)
  active = {
    profile,
    databaseName,
    remembered: false,
    share: {
      shareId: redeemed.shareId,
      expiresAt: redeemed.shareExpiresAt,
      label: redeemed.label,
      shareCode,
    },
  }
  token = { value: redeemed.token, expiresAt: redeemed.expiresAt }
  saveActiveShareSession({
    endpoint: normalized,
    shareCode,
    shareId: redeemed.shareId,
    expiresAt: redeemed.shareExpiresAt,
    label: redeemed.label,
  })
}

export async function exitBrowserShareMode() {
  const dbName = active?.share ? active.databaseName : undefined
  clearActiveShareSession()
  token = undefined
  if (dbName && typeof indexedDB !== 'undefined') {
    await new Promise<void>((resolve) => {
      try {
        const req = indexedDB.deleteDatabase(dbName)
        req.onsuccess = () => resolve()
        req.onerror = () => resolve()
        req.onblocked = () => resolve()
      } catch {
        resolve()
      }
    })
  }
  window.history.replaceState(null, '', window.location.pathname)
  window.location.reload()
}

export async function unlockBrowserCloud(password: string, remember = false) {
  if (!active) throw new Error('请先选择云档案')
  if (active.share) throw new Error('只读分享模式不支持账号密码登录')
  token = await verifyBrowserCloud(active.profile, password)
  if (remember) await saveRememberedBrowserLogin(active.profile, password)
  active.remembered = remember
}

export function resetBrowserCloudStateForTests() {
  active = undefined
  token = undefined
  renewing = undefined
  shareInvalidationListeners.clear()
  clearActiveShareSession()
}
