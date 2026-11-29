import { AlertTriangle, CheckCircle2, Cloud, CloudOff, RefreshCw, ShieldCheck } from 'lucide-react'
import { useEffect, useState } from 'react'
import { Capacitor } from '@capacitor/core'
import { SettingsCollapsibleCard } from './SettingsCollapsibleCard'
import { useApp } from '../store/AppContext'
import { synchronizeCloud, testCloudConnection } from '../services/cloudSync'
import { getSecureCloudCredentials, removeSecureCloudCredentials, setSecureCloudCredentials } from '../services/secureCloudCredentials'
import { isHarmonyPlatform } from '../platform/harmonyBridge'

interface SavedCloudCredentials {
  endpoint: string
  username: string
  password: string
}

export function CloudSyncPanel({ onEnabledChange }: { onEnabledChange: (enabled: boolean) => void }) {
  const { preferences, savePreferences, mergeLanSnapshot } = useApp()
  const [endpoint, setEndpoint] = useState('')
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [loading, setLoading] = useState(Capacitor.getPlatform() === 'android' || isHarmonyPlatform())
  const [busy, setBusy] = useState(false)
  const [status, setStatus] = useState<{ success: boolean; message: string } | null>(null)
  const [expanded, setExpanded] = useState(false)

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
    setBusy(true)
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
      setBusy(false)
    }
  }

  async function sync() {
    setBusy(true)
    setStatus(null)
    try {
      const result = await synchronizeCloud((snapshot) => mergeLanSnapshot(snapshot, { fromCloud: true }))
      setStatus({
        success: true,
        message: `同步完成：上传 ${result.sent} 项、收到 ${result.received} 项变更`,
      })
    } catch (error) {
      setStatus({ success: false, message: error instanceof Error ? error.message : '云同步失败，请重试' })
    } finally {
      setBusy(false)
    }
  }

  async function disconnect() {
    setBusy(true)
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
      setBusy(false)
    }
  }

  const supported = Capacitor.getPlatform() === 'android' || isHarmonyPlatform()

  return <SettingsCollapsibleCard
    className="cloud-sync-card"
    icon={<Cloud />}
    title="个人云同步"
    summary={preferences.cloudSyncEnabled ? '已连接个人服务器' : '数据留在本机 · 可选启用'}
    expanded={expanded}
    onToggle={() => setExpanded((value) => !value)}
  >
    {!supported ? <p className="muted-text">个人云同步目前支持 Android 与鸿蒙；原有局域网同步可继续使用。</p> : <>
      <div className="callout">
        <ShieldCheck aria-hidden="true" />
        <span><strong>连接你自己部署的服务器</strong><small>记录索引存于 Table，记录正文和影像存于私有 Blob。密码使用设备安全密钥加密；上传和下载由你主动控制。局域网同步仍可单独使用。</small></span>
      </div>
      <div className="settings-form-grid">
        <label>服务器 HTTPS 地址<input type="url" autoCapitalize="none" autoCorrect="off" placeholder="https://your-server.example.com" value={endpoint} onChange={(event) => setEndpoint(event.target.value)} disabled={busy || loading} /></label>
        <label>用户名<input autoCapitalize="none" autoCorrect="off" autoComplete="username" value={username} onChange={(event) => setUsername(event.target.value)} disabled={busy || loading} /></label>
        <label>密码<input type="password" autoComplete="current-password" value={password} onChange={(event) => setPassword(event.target.value)} disabled={busy || loading} /></label>
      </div>
      {status && <p className={`connection-status ${status.success ? 'success' : 'failed'}`} role={status.success ? 'status' : 'alert'}>
        {status.success ? <CheckCircle2 aria-hidden="true" /> : <AlertTriangle aria-hidden="true" />}{status.message}
      </p>}
      <div className="form-actions cloud-sync-actions">
        <button type="button" className="button secondary" onClick={() => void save()} disabled={busy || loading || !endpoint.trim() || !username.trim() || !password}>
          <ShieldCheck aria-hidden="true" />{busy ? '正在连接…' : '验证并保存'}
        </button>
        <button type="button" className="button primary" onClick={() => void sync()} disabled={busy || loading || !preferences.cloudSyncEnabled}>
          {busy ? <RefreshCw className="spin" aria-hidden="true" /> : <Cloud aria-hidden="true" />}立即云同步
        </button>
        <button type="button" className="button secondary" onClick={() => void disconnect()} disabled={busy || loading || !preferences.cloudSyncEnabled}>
          <CloudOff aria-hidden="true" />断开服务器
        </button>
      </div>
    </>}
  </SettingsCollapsibleCard>
}
