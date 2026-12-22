import { AlertTriangle, CheckCircle2, Cloud, CloudOff, RefreshCw, ShieldCheck } from 'lucide-react'
import { useEffect, useState } from 'react'
import { Capacitor } from '@capacitor/core'
import { SettingsCollapsibleCard } from './SettingsCollapsibleCard'
import { useApp } from '../store/AppContext'
import { synchronizeCloud, testCloudConnection, type CloudSyncProgress } from '../services/cloudSync'
import { getSecureCloudCredentials, removeSecureCloudCredentials, setSecureCloudCredentials } from '../services/secureCloudCredentials'
import { isHarmonyPlatform } from '../platform/harmonyBridge'
import { canResumeBrowserCloud, getBrowserCloudProfile, getBrowserCloudToken, lockBrowserCloud, unlockBrowserCloud } from '../services/browserCloudProfile'
import { clearRememberedBrowserLogin } from '../services/rememberedBrowserLogin'

interface SavedCloudCredentials {
  endpoint: string
  username: string
  password: string
}

export function CloudSyncPanel({ onEnabledChange }: { onEnabledChange: (enabled: boolean) => void }) {
  const { preferences, savePreferences, mergeLanSnapshot } = useApp()
  const browserProfile = getBrowserCloudProfile()
  const [endpoint, setEndpoint] = useState('')
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [remember, setRemember] = useState(false)
  const [loading, setLoading] = useState(Capacitor.getPlatform() === 'android' || isHarmonyPlatform())
  const [action, setAction] = useState<'save' | 'sync' | 'disconnect' | null>(null)
  const busy = action !== null
  const [progress, setProgress] = useState<CloudSyncProgress | null>(null)
  const [status, setStatus] = useState<{ success: boolean; message: string } | null>(null)
  const [expanded, setExpanded] = useState(Boolean(browserProfile))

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

  async function save() {
    setAction('save')
    setStatus(null)
    try {
      const credentials = { endpoint, username: username.trim(), password }
      await testCloudConnection(credentials)
      await setSecureCloudCredentials(JSON.stringify(credentials))
      await savePreferences({ ...preferences, cloudSyncEnabled: true })
      onEnabledChange(true)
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
      const result = await synchronizeCloud((snapshot) => mergeLanSnapshot(snapshot, { fromCloud: true }), setProgress)
      setStatus({
        success: result.dicom.failed === 0,
        message: `记录同步完成：上传 ${result.sent} 项、收到 ${result.received} 项变更`
          + (result.dicom.ready ? `；DICOM 离线可用 ${result.dicom.ready} 张` : '')
          + (result.dicom.failed ? `；${result.dicom.failed} 张 DICOM 未缓存，可检查网络和存储空间后重试` : ''),
      })
    } catch (error) {
      setStatus({ success: false, message: error instanceof Error ? error.message : '云同步失败，请重试' })
    } finally {
      setProgress(null)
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
      await removeSecureCloudCredentials()
      await savePreferences({ ...preferences, cloudSyncEnabled: false })
      onEnabledChange(false)
      setPassword('')
      setStatus({ success: true, message: '已断开服务器；本机记录和局域网同步不受影响' })
    } catch (error) {
      setStatus({ success: false, message: error instanceof Error ? error.message : '断开云同步失败' })
    } finally {
      setAction(null)
    }
  }

  const supported = Capacitor.getPlatform() === 'android' || isHarmonyPlatform()
  const browserNeedsPassword = Boolean(browserProfile && !getBrowserCloudToken() && !canResumeBrowserCloud())

  return <SettingsCollapsibleCard
    className="cloud-sync-card"
    icon={<Cloud />}
    title="个人云同步"
    summary={!expanded && progress ? progress.message : browserProfile ? browserProfile.username : preferences.cloudSyncEnabled ? '已连接个人服务器' : '数据留在本机 · 可选启用'}
    expanded={expanded}
    onToggle={() => setExpanded((value) => !value)}
  >
    {browserProfile ? <>
      <div className="callout browser-profile-callout">
        <Cloud aria-hidden="true" />
        <div className="browser-profile-meta">
          <strong>{browserProfile.username}</strong>
          <small className="browser-server-address">{browserProfile.endpoint}</small>
          <small>数据缓存在当前浏览器，点击下方按钮与服务器双向同步。</small>
        </div>
      </div>
      {browserNeedsPassword && <div className="settings-form-grid">
        <label>服务器密码<input type="password" autoComplete="current-password" value={password} onChange={(event) => setPassword(event.target.value)} disabled={busy} /></label>
        <label className="browser-remember-login"><input type="checkbox" checked={remember} onChange={(event) => setRemember(event.target.checked)} disabled={busy} />在此浏览器记住登录</label>
      </div>}
    </> : !supported ? <p className="muted-text">云同步支持 Android、鸿蒙与网页版，当前平台可使用局域网同步。</p> : <>
      <div className="callout">
        <ShieldCheck aria-hidden="true" />
        <span><strong>自建个人服务器</strong><small>密码经设备密钥加密保存，数据上传与下载均由你主动触发。</small></span>
      </div>
      <div className="settings-form-grid">
        <label>服务器 HTTPS 地址<input type="url" autoCapitalize="none" autoCorrect="off" placeholder="https://your-server.example.com" value={endpoint} onChange={(event) => setEndpoint(event.target.value)} disabled={busy || loading} /></label>
        <label>用户名<input autoCapitalize="none" autoCorrect="off" autoComplete="username" value={username} onChange={(event) => setUsername(event.target.value)} disabled={busy || loading} /></label>
        <label>密码<input type="password" autoComplete="current-password" value={password} onChange={(event) => setPassword(event.target.value)} disabled={busy || loading} /></label>
      </div>
    </>}
    {(supported || browserProfile) && <>
      {status && <p className={`connection-status ${status.success ? 'success' : 'failed'}`} role={status.success ? 'status' : 'alert'}>
        {status.success ? <CheckCircle2 aria-hidden="true" /> : <AlertTriangle aria-hidden="true" />}{status.message}
      </p>}
      {progress && <div className="cloud-sync-progress">
        <div role="status" aria-atomic="true">
          <strong>{progress.message}</strong>
          {progress.detail && <small>{progress.detail}</small>}
        </div>
        {progress.count && <progress aria-label={progress.message} value={progress.count.done} max={progress.count.total} />}
      </div>}
      <div className="form-actions cloud-sync-actions">
        {!browserProfile && <button type="button" className="button secondary" onClick={() => void save()} disabled={busy || loading || !endpoint.trim() || !username.trim() || !password}>
          <ShieldCheck aria-hidden="true" />{action === 'save' ? '正在连接…' : '验证并保存'}
        </button>}
        <button type="button" className="button primary" onClick={() => void (browserProfile ? syncBrowser() : sync())} disabled={busy || loading || (browserProfile ? browserNeedsPassword && !password : !preferences.cloudSyncEnabled)}>
          {action === 'sync' ? <RefreshCw className="spin" aria-hidden="true" /> : <Cloud aria-hidden="true" />}
          {action === 'sync' ? '正在同步…' : action === 'save' && browserProfile ? '正在登录…' : browserNeedsPassword ? '登录并同步' : '立即云同步'}
        </button>
        {browserProfile ? <button type="button" className="button secondary" onClick={() => void closeBrowserWorkspace()} disabled={busy}><CloudOff aria-hidden="true" />退出或切换档案</button> : <button type="button" className="button secondary" onClick={() => void disconnect()} disabled={busy || loading || !preferences.cloudSyncEnabled}>
          <CloudOff aria-hidden="true" />断开服务器
        </button>}
      </div>
    </>}
  </SettingsCollapsibleCard>
}
