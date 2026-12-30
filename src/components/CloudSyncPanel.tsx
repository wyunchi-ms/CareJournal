import { AlertTriangle, CheckCircle2, Cloud, CloudOff, Download, RefreshCw, ShieldCheck } from 'lucide-react'
import { useEffect, useState } from 'react'
import { Capacitor } from '@capacitor/core'
import { CloudSyncProgressBar } from './CloudSyncProgressBar'
import { SettingsCollapsibleCard } from './SettingsCollapsibleCard'
import { useApp } from '../store/AppContext'
import {
  cacheAllReferencedDicom,
  checkCloudSyncStatus,
  clearCloudSessionCache,
  synchronizeCloud,
  testCloudConnection,
  type CloudSyncProgress,
  type CloudSyncStatus,
} from '../services/cloudSync'
import { getSecureCloudCredentials, removeSecureCloudCredentials, setSecureCloudCredentials } from '../services/secureCloudCredentials'
import { isHarmonyPlatform } from '../platform/harmonyBridge'
import { canResumeBrowserCloud, getBrowserCloudProfile, getBrowserCloudToken, lockBrowserCloud, unlockBrowserCloud } from '../services/browserCloudProfile'
import { clearRememberedBrowserLogin } from '../services/rememberedBrowserLogin'
import { lanSyncTransport } from '../services/lanSyncTransport'

interface SavedCloudCredentials {
  endpoint: string
  username: string
  password: string
}

export function CloudSyncPanel({ onEnabledChange }: { onEnabledChange: (enabled: boolean) => void }) {
  const { preferences, savePreferences, mergeLanSnapshot, cloudSync, syncCloudNow } = useApp()
  const browserProfile = getBrowserCloudProfile()
  const [endpoint, setEndpoint] = useState('')
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [remember, setRemember] = useState(false)
  const [loading, setLoading] = useState(Capacitor.getPlatform() === 'android' || isHarmonyPlatform())
  const [action, setAction] = useState<'save' | 'sync' | 'cache' | 'disconnect' | null>(null)
  const externalSyncing = Boolean(cloudSync?.syncing && action !== 'sync')
  const busy = action !== null || externalSyncing
  const [localProgress, setLocalProgress] = useState<CloudSyncProgress | null>(null)
  const progress = localProgress ?? (cloudSync?.syncing ? cloudSync.progress : null)
  const [status, setStatus] = useState<{ success: boolean; message: string } | null>(null)
  const [remoteStatus, setRemoteStatus] = useState<CloudSyncStatus | null>(null)
  const [expanded, setExpanded] = useState(Boolean(browserProfile))
  const [lanSyncActive, setLanSyncActive] = useState(() => lanSyncTransport.isActive())

  useEffect(() => lanSyncTransport.onActiveChange(setLanSyncActive), [])

  useEffect(() => {
    if (Capacitor.getPlatform() !== 'android' && !isHarmonyPlatform()) return
    let active = true
    void getSecureCloudCredentials().then((raw) => {
      if (!active || !raw) return
      const saved = JSON.parse(raw) as SavedCloudCredentials
      setEndpoint(saved.endpoint)
      setUsername(saved.username)
      setPassword(saved.password)
    }).catch((error: unknown) => {
      if (active) setStatus({ success: false, message: error instanceof Error ? error.message : '无法读取安全存储' })
    }).finally(() => {
      if (active) setLoading(false)
    })
    return () => { active = false }
  }, [])

  const canProbeStatus = browserProfile
    ? Boolean(getBrowserCloudToken() || canResumeBrowserCloud())
    : preferences.cloudSyncEnabled && !loading

  useEffect(() => {
    if (!expanded || !canProbeStatus) return
    let active = true
    void checkCloudSyncStatus().then((result) => {
      if (active && result) setRemoteStatus(result)
    })
    return () => { active = false }
  }, [expanded, canProbeStatus, cloudSync?.lastResult?.completedAt])

  async function save() {
    setAction('save')
    setStatus(null)
    try {
      clearCloudSessionCache()
      const credentials = { endpoint, username: username.trim(), password }
      await testCloudConnection(credentials)
      await setSecureCloudCredentials(JSON.stringify(credentials))
      await lanSyncTransport.stop().catch(() => undefined)
      await savePreferences({ ...preferences, cloudSyncEnabled: true })
      onEnabledChange(true)
      setRemoteStatus(null)
      setStatus({ success: true, message: '服务器连接成功，配置已加密保存在本机' })
    } catch (error) {
      setStatus({ success: false, message: error instanceof Error ? error.message : '保存云同步配置失败' })
    } finally {
      setAction(null)
    }
  }

  async function sync() {
    setAction('sync')
    setStatus(null)
    try {
      const result = syncCloudNow
        ? await syncCloudNow({ silent: false })
        : await synchronizeCloud((snapshot) => mergeLanSnapshot(snapshot, { fromCloud: true }), setLocalProgress)
      if (!result) return
      setRemoteStatus({ localCursor: result.cursor, serverCursor: result.cursor, hasChanges: false, behindCount: 0 })
      const hasDicomReport = result.dicom.ready > 0 || result.dicom.failed > 0
      setStatus({
        success: result.dicom.failed === 0,
        message: `记录同步完成：上传 ${result.sent} 条、收到 ${result.received} 条变更`
          + (result.skippedAssets ? `（秒传跳过 ${result.skippedAssets} 个已有附件）` : '')
          + (result.dicom.ready ? `；DICOM 离线可用 ${result.dicom.ready} 张` : '')
          + (result.dicom.failed ? `；${result.dicom.failed} 张 DICOM 未缓存，可检查网络和存储空间后重试` : '')
          + (!hasDicomReport ? '；影像与报告按需从云端读取并自动缓存' : ''),
      })
    } catch (error) {
      setStatus({ success: false, message: error instanceof Error ? error.message : '云同步失败，请重试' })
    } finally {
      setLocalProgress(null)
      setAction(null)
    }
  }

  async function cacheDicomOffline() {
    setAction('cache')
    setStatus(null)
    try {
      const result = await cacheAllReferencedDicom(setLocalProgress)
      setStatus({
        success: result.failed === 0,
        message: result.ready === 0 && result.failed === 0
          ? '当前没有需要离线缓存的 DICOM 影像'
          : `DICOM 离线可用 ${result.ready} 张`
            + (result.failed ? `；${result.failed} 张未缓存，可检查网络和存储空间后重试` : ''),
      })
    } catch (error) {
      setStatus({ success: false, message: error instanceof Error ? error.message : '离线缓存影像失败，请重试' })
    } finally {
      setLocalProgress(null)
      setAction(null)
    }
  }

  async function syncBrowser() {
    if (!getBrowserCloudToken() && !canResumeBrowserCloud()) {
      setAction('save')
      setStatus(null)
      try {
        await unlockBrowserCloud(password, remember)
        setPassword('')
      } catch (error) {
        setStatus({ success: false, message: error instanceof Error ? error.message : '连接个人服务器失败' })
        setAction(null)
        return
      }
    }
    if (!preferences.cloudSyncEnabled) {
      try {
        await savePreferences({ ...preferences, cloudSyncEnabled: true })
        onEnabledChange(true)
      } catch (error) {
        setStatus({ success: false, message: error instanceof Error ? error.message : '无法保存浏览器同步设置' })
        setAction(null)
        return
      }
    }
    await sync()
  }

  async function closeBrowserWorkspace() {
    setAction('disconnect')
    try {
      clearCloudSessionCache()
      await clearRememberedBrowserLogin()
      lockBrowserCloud()
      window.history.replaceState(null, '', window.location.pathname)
      window.location.reload()
    } catch {
      setStatus({ success: false, message: '无法清除记住的登录，请重试或清除该网站的浏览器数据。' })
      setAction(null)
    }
  }

  async function disconnect() {
    setAction('disconnect')
    setStatus(null)
    try {
      clearCloudSessionCache()
      await removeSecureCloudCredentials()
      await savePreferences({ ...preferences, cloudSyncEnabled: false })
      onEnabledChange(false)
      setPassword('')
      setRemoteStatus(null)
      setStatus({ success: true, message: '已断开服务器；本机记录不受影响，现可改用局域网同步' })
    } catch (error) {
      setStatus({ success: false, message: error instanceof Error ? error.message : '断开云同步失败' })
    } finally {
      setAction(null)
    }
  }

  const supported = Capacitor.getPlatform() === 'android' || isHarmonyPlatform()
  const browserNeedsPassword = Boolean(browserProfile && !getBrowserCloudToken() && !canResumeBrowserCloud())
  const canSyncNow = browserProfile ? !browserNeedsPassword : preferences.cloudSyncEnabled
  const syncingNow = action === 'sync' || externalSyncing
  const fallbackProgress: CloudSyncProgress | null = action === 'cache'
    ? { message: '正在缓存离线影像', detail: '正在检查需要离线缓存的 DICOM 影像…' }
    : syncingNow
      ? { message: '正在同步云端记录', detail: '正在连接服务器并检查最新变更…' }
      : null
  const activeProgress = progress ?? fallbackProgress
  const collapsedCardProgress = activeProgress
    ? (() => {
      const hasCount = Boolean(activeProgress.count && activeProgress.count.total > 0)
      const done = hasCount ? Math.min(activeProgress.count!.total, Math.max(0, activeProgress.count!.done)) : undefined
      const total = hasCount ? activeProgress.count!.total : undefined
      const percent = hasCount ? Math.round((done! / total!) * 100) : null
      return {
        label: activeProgress.message,
        done,
        total,
        processed: !hasCount ? activeProgress.processed : undefined,
        percent,
      }
    })()
    : null

  if (lanSyncActive && !preferences.cloudSyncEnabled && !browserProfile) return null

  return <SettingsCollapsibleCard
    className="cloud-sync-card"
    icon={<Cloud />}
    title="云同步"
    summary={!expanded && activeProgress
      ? activeProgress.message
      : browserProfile
        ? browserProfile.username
        : preferences.cloudSyncEnabled
          ? (remoteStatus?.hasChanges ? `云端有 ${remoteStatus.behindCount} 条新变更` : '已连接云端服务器')
          : '数据留在本机 · 可选启用'}
    expanded={expanded}
    onToggle={() => setExpanded((value) => !value)}
    progress={collapsedCardProgress}
  >
    {browserProfile ? <>
      <div className="callout browser-profile-callout cloud-sync-summary-callout">
        <div className="cloud-sync-summary-top">
          <Cloud aria-hidden="true" />
          <div className="browser-profile-meta">
            <strong>{browserProfile.username}</strong>
            <small className="browser-server-address">{browserProfile.endpoint}</small>
            {!activeProgress && <small>{remoteStatus?.hasChanges ? `云端有 ${remoteStatus.behindCount} 条新变更待同步。` : '刷新页面或检查页下拉时会自动更新本地记录缓存；核磁等影像点开后再按需下载缓存。'}</small>}
          </div>
        </div>
        {activeProgress && <CloudSyncProgressBar progress={activeProgress} embedded />}
      </div>
      {browserNeedsPassword && <div className="settings-form-grid">
        <label>服务器密码<input type="password" autoComplete="current-password" value={password} onChange={(event) => setPassword(event.target.value)} disabled={busy} /></label>
        <label className="browser-remember-login"><input type="checkbox" checked={remember} onChange={(event) => setRemember(event.target.checked)} disabled={busy} />在此浏览器记住登录</label>
      </div>}
    </> : !supported ? <p className="muted-text">云同步支持 Android、鸿蒙与网页版，当前平台可使用局域网同步。</p> : <>
      <div className="callout cloud-sync-summary-callout">
        <div className="cloud-sync-summary-top">
          <ShieldCheck aria-hidden="true" />
          <span><strong>云端服务器</strong>{!activeProgress && <small>{remoteStatus?.hasChanges ? `云端有 ${remoteStatus.behindCount} 条新变更待同步；在检查页下拉或点击下方即可拉取。` : '启动应用或在检查页下拉时自动更新本地记录缓存；核磁等影像点开后再按需下载缓存。'}</small>}</span>
        </div>
        {activeProgress && <CloudSyncProgressBar progress={activeProgress} embedded />}
      </div>
      <div className="settings-form-grid">
        <label>服务器地址<input type="url" autoCapitalize="none" autoCorrect="off" placeholder="https://your-server.example.com" value={endpoint} onChange={(event) => setEndpoint(event.target.value)} disabled={busy || loading} /></label>
        <label>用户名<input autoCapitalize="none" autoCorrect="off" autoComplete="username" value={username} onChange={(event) => setUsername(event.target.value)} disabled={busy || loading} /></label>
        <label>密码<input type="password" autoComplete="current-password" value={password} onChange={(event) => setPassword(event.target.value)} disabled={busy || loading} /></label>
      </div>
    </>}
    {(supported || browserProfile) && <>
      {status && <p className={`connection-status ${status.success ? 'success' : 'failed'}`} role={status.success ? 'status' : 'alert'}>
        {status.success ? <CheckCircle2 aria-hidden="true" /> : <AlertTriangle aria-hidden="true" />}{status.message}
      </p>}
      <div className={`cloud-sync-actions${browserProfile ? ' browser-mode' : ''}`}>
        <button type="button" className={`button ${browserProfile || preferences.cloudSyncEnabled ? 'primary' : 'secondary'}`} onClick={() => void (browserProfile ? syncBrowser() : sync())} disabled={busy || loading || (browserProfile ? browserNeedsPassword && !password : !preferences.cloudSyncEnabled)}>
          {syncingNow ? <RefreshCw className="spin" aria-hidden="true" /> : <Cloud aria-hidden="true" />}
          {syncingNow ? '正在同步…' : action === 'save' && browserProfile ? '正在登录…' : browserNeedsPassword ? '登录并同步' : '立即云同步'}
        </button>
        <button type="button" className="button secondary" onClick={() => void cacheDicomOffline()} disabled={busy || loading || !canSyncNow}>
          {action === 'cache' ? <RefreshCw className="spin" aria-hidden="true" /> : <Download aria-hidden="true" />}
          {action === 'cache' ? '正在缓存…' : '离线缓存影像'}
        </button>
        {!browserProfile && <button type="button" className={`button ${preferences.cloudSyncEnabled ? 'secondary' : 'primary'}`} onClick={() => void save()} disabled={busy || loading || !endpoint.trim() || !username.trim() || !password}>
          <ShieldCheck aria-hidden="true" />{action === 'save' ? '正在连接…' : '验证并保存'}
        </button>}
        {browserProfile ? <button type="button" className="button secondary" onClick={() => void closeBrowserWorkspace()} disabled={busy}><CloudOff aria-hidden="true" />退出或切换档案</button> : <button type="button" className="button secondary danger" onClick={() => void disconnect()} disabled={busy || loading || !preferences.cloudSyncEnabled}>
          <CloudOff aria-hidden="true" />断开服务器
        </button>}
      </div>
    </>}
  </SettingsCollapsibleCard>
}
