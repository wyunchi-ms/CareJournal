import { AlertTriangle, Ban, Check, CheckCircle2, Clock, Copy, Link2, RefreshCw, Share2, ShieldCheck } from 'lucide-react'
import { useCallback, useEffect, useState } from 'react'
import { SettingsCollapsibleCard } from './SettingsCollapsibleCard'
import {
  canResumeBrowserCloud,
  getBrowserCloudProfile,
  getBrowserCloudToken,
  isBrowserShareMode,
} from '../services/browserCloudProfile'
import {
  createCloudShareLink,
  listCloudShareLinks,
  revokeCloudShareLink,
  type CloudShareLink,
  type CreatedCloudShareLink,
} from '../services/cloudSync'

const PRESET_DAYS = [1, 3, 7, 14, 30] as const

function formatDateTime(iso: string) {
  const parsed = new Date(iso)
  if (Number.isNaN(parsed.getTime())) return iso
  const pad = (value: number) => value.toString().padStart(2, '0')
  return `${parsed.getFullYear()}-${pad(parsed.getMonth() + 1)}-${pad(parsed.getDate())} ${pad(parsed.getHours())}:${pad(parsed.getMinutes())}`
}

async function copyToClipboard(text: string) {
  if (navigator.clipboard?.writeText) {
    await navigator.clipboard.writeText(text)
    return
  }
  const textarea = document.createElement('textarea')
  textarea.value = text
  textarea.setAttribute('readonly', '')
  textarea.style.position = 'fixed'
  textarea.style.opacity = '0'
  document.body.appendChild(textarea)
  textarea.select()
  const ok = document.execCommand('copy')
  document.body.removeChild(textarea)
  if (!ok) throw new Error('无法自动复制，请手动长按或选中链接复制')
}

export function CloudSharePanel({ cloudConfigured }: { cloudConfigured: boolean }) {
  const browserProfile = getBrowserCloudProfile()
  const shareMode = isBrowserShareMode()
  const [expanded, setExpanded] = useState(false)
  const [daysInput, setDaysInput] = useState('7')
  const [label, setLabel] = useState('')
  const [creating, setCreating] = useState(false)
  const [loadingList, setLoadingList] = useState(false)
  const [revokingId, setRevokingId] = useState<string | null>(null)
  const [shares, setShares] = useState<CloudShareLink[]>([])
  const [created, setCreated] = useState<CreatedCloudShareLink | null>(null)
  const [copied, setCopied] = useState(false)
  const [status, setStatus] = useState<{ success: boolean; message: string } | null>(null)

  const browserNeedsPassword = Boolean(browserProfile && !getBrowserCloudToken() && !canResumeBrowserCloud())
  const canCallApi = cloudConfigured && !shareMode && !browserNeedsPassword

  const refreshShares = useCallback(async (silent = false) => {
    if (!canCallApi) return
    setLoadingList(true)
    try {
      const items = await listCloudShareLinks()
      setShares(items)
    } catch (error) {
      if (!silent) {
        setStatus({ success: false, message: error instanceof Error ? error.message : '读取分享列表失败' })
      }
    } finally {
      setLoadingList(false)
    }
  }, [canCallApi])

  useEffect(() => {
    if (!expanded || !canCallApi) return
    let cancelled = false
    void listCloudShareLinks()
      .then((items) => {
        if (!cancelled) setShares(items)
      })
      .catch(() => {
        // Silent initial load; manual refresh displays errors.
      })
    return () => { cancelled = true }
  }, [expanded, canCallApi])

  if (!cloudConfigured || shareMode) return null

  const parsedDays = Number(daysInput)
  const validDays = Number.isInteger(parsedDays) && parsedDays >= 1 && parsedDays <= 365
  const activeCount = shares.filter((item) => item.status === 'active').length
  const canNativeShare = typeof navigator !== 'undefined' && typeof navigator.share === 'function'

  async function handleCreate() {
    if (!validDays || creating) return
    setCreating(true)
    setStatus(null)
    setCopied(false)
    try {
      const result = await createCloudShareLink({ days: parsedDays, label })
      setCreated(result)
      setLabel('')
      setStatus({ success: true, message: `已生成 ${result.days} 天有效的只读分享链接` })
      await refreshShares(true)
    } catch (error) {
      setStatus({ success: false, message: error instanceof Error ? error.message : '生成分享链接失败' })
    } finally {
      setCreating(false)
    }
  }

  async function handleCopy(url: string) {
    try {
      await copyToClipboard(url)
      setCopied(true)
      setStatus({ success: true, message: '分享链接已复制到剪贴板' })
    } catch (error) {
      setStatus({ success: false, message: error instanceof Error ? error.message : '复制失败，请手动复制链接' })
    }
  }

  async function handleNativeShare(item: CreatedCloudShareLink) {
    if (!canNativeShare) return
    try {
      await navigator.share({
        title: item.label ? `病程记分享 · ${item.label}` : '病程记限时分享',
        text: `可通过此只读链接查看病程记录（有效期至 ${formatDateTime(item.expiresAt)}）：`,
        url: item.shareUrl,
      })
    } catch (error) {
      if (error instanceof DOMException && error.name === 'AbortError') return
      setStatus({ success: false, message: error instanceof Error ? error.message : '调用系统分享失败' })
    }
  }

  async function handleRevoke(id: string) {
    setRevokingId(id)
    setStatus(null)
    try {
      await revokeCloudShareLink(id)
      if (created?.id === id) setCreated(null)
      setShares((current) => current.map((item) => item.id === id
        ? { ...item, status: 'revoked', revokedAt: new Date().toISOString() }
        : item))
      setStatus({ success: true, message: '已撤销该分享链接，对应访客将无法继续访问' })
    } catch (error) {
      setStatus({ success: false, message: error instanceof Error ? error.message : '撤销分享链接失败' })
    } finally {
      setRevokingId(null)
    }
  }

  return <SettingsCollapsibleCard
    className="cloud-share-card"
    icon={<Share2 />}
    title="限时分享"
    summary={activeCount > 0 ? `当前有 ${activeCount} 个有效只读链接` : '生成指定天数的只读访问链接'}
    expanded={expanded}
    onToggle={() => setExpanded((value) => !value)}
  >
    <div className="callout">
      <ShieldCheck aria-hidden="true" />
      <span>
        <strong>只读限时访问</strong>
        <small>对方打开链接即可在有效期内查看已同步至云端的病程、检查报告与影像，无需账号密码且无法修改数据；可随时在此撤销。</small>
      </span>
    </div>

    {browserNeedsPassword ? (
      <p className="muted-text">请先在上方「云同步」卡片中登录验证密码，再生成或管理分享链接。</p>
    ) : <>
      <div className="share-days-section">
        <span className="share-field-label"><Clock aria-hidden="true" />访问有效期</span>
        <div className="share-day-presets" role="group" aria-label="快捷天数">
          {PRESET_DAYS.map((preset) => (
            <button
              key={preset}
              type="button"
              className={`share-day-chip${parsedDays === preset ? ' active' : ''}`}
              aria-pressed={parsedDays === preset}
              onClick={() => setDaysInput(String(preset))}
              disabled={creating}
            >
              {preset} 天
            </button>
          ))}
        </div>
        <div className="settings-form-grid share-form-grid">
          <label>
            自定义天数（1~365 天）
            <input
              type="number"
              min={1}
              max={365}
              step={1}
              inputMode="numeric"
              value={daysInput}
              onChange={(event) => setDaysInput(event.target.value)}
              disabled={creating}
            />
          </label>
          <label>
            备注（可选）
            <input
              type="text"
              maxLength={80}
              placeholder="例如：复诊给主治医生查看"
              value={label}
              onChange={(event) => setLabel(event.target.value)}
              disabled={creating}
            />
          </label>
        </div>
      </div>

      <div className="form-actions share-create-actions">
        <button
          type="button"
          className="button primary"
          onClick={() => void handleCreate()}
          disabled={creating || !validDays}
        >
          {creating ? <RefreshCw className="spin" aria-hidden="true" /> : <Link2 aria-hidden="true" />}
          {creating ? '正在生成…' : `生成 ${validDays ? parsedDays : ''} 天分享链接`}
        </button>
      </div>

      {status && (
        <p className={`connection-status ${status.success ? 'success' : 'failed'}`} role={status.success ? 'status' : 'alert'}>
          {status.success ? <CheckCircle2 aria-hidden="true" /> : <AlertTriangle aria-hidden="true" />}
          {status.message}
        </p>
      )}

      {created && (
        <div className="share-created-box" role="region" aria-label="已生成的分享链接">
          <div className="share-created-meta">
            <strong>{created.label || '已生成限时只读链接'}</strong>
            <small>有效期至 {formatDateTime(created.expiresAt)}（{created.days} 天 · 仅显示这一次完整链接，请及时复制）</small>
          </div>
          <input
            type="text"
            readOnly
            className="share-url-input"
            aria-label="分享链接地址"
            value={created.shareUrl}
            onFocus={(event) => event.currentTarget.select()}
          />
          <div className="share-created-actions">
            <button type="button" className="button primary small" onClick={() => void handleCopy(created.shareUrl)}>
              {copied ? <Check aria-hidden="true" /> : <Copy aria-hidden="true" />}
              {copied ? '已复制链接' : '复制链接'}
            </button>
            {canNativeShare && (
              <button type="button" className="button secondary small" onClick={() => void handleNativeShare(created)}>
                <Share2 aria-hidden="true" />系统分享
              </button>
            )}
          </div>
        </div>
      )}

      <div className="share-list-section">
        <div className="share-list-header">
          <strong>已创建的分享链接</strong>
          <button type="button" className="button secondary small" onClick={() => void refreshShares(false)} disabled={loadingList}>
            <RefreshCw className={loadingList ? 'spin' : ''} aria-hidden="true" />刷新
          </button>
        </div>
        {shares.length === 0 ? (
          <p className="muted-text">{loadingList ? '正在加载分享记录…' : '暂无分享记录'}</p>
        ) : (
          <ul className="share-link-list">
            {shares.map((item) => (
              <li key={item.id} className={`share-link-item status-${item.status}`}>
                <div className="share-link-item-meta">
                  <div className="share-link-item-title">
                    <strong>{item.label || '限时只读分享'}</strong>
                    <span className={`share-status-badge status-${item.status}`}>
                      {item.status === 'active' ? '有效中' : item.status === 'revoked' ? '已撤销' : '已过期'}
                    </span>
                  </div>
                  <small>创建于 {formatDateTime(item.createdAt)} · 截止 {formatDateTime(item.expiresAt)}</small>
                </div>
                {item.status === 'active' && (
                  <button
                    type="button"
                    className="button secondary small danger"
                    onClick={() => void handleRevoke(item.id)}
                    disabled={revokingId === item.id}
                  >
                    <Ban aria-hidden="true" />{revokingId === item.id ? '撤销中…' : '撤销'}
                  </button>
                )}
              </li>
            ))}
          </ul>
        )}
      </div>
    </>}
  </SettingsCollapsibleCard>
}
