import { AlertTriangle, Check, CheckCircle2, Copy, Link2, RefreshCw, Share2, Trash2 } from 'lucide-react'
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

function formatCompactTime(iso: string, includeYear = false) {
  const parsed = new Date(iso)
  if (Number.isNaN(parsed.getTime())) return iso
  const pad = (value: number) => value.toString().padStart(2, '0')
  const md = `${pad(parsed.getMonth() + 1)}-${pad(parsed.getDate())} ${pad(parsed.getHours())}:${pad(parsed.getMinutes())}`
  return includeYear ? `${parsed.getFullYear()}-${md}` : md
}

function formatTimeRange(startIso: string, endIso: string) {
  const start = new Date(startIso)
  const end = new Date(endIso)
  const showYear = !Number.isNaN(start.getTime()) && !Number.isNaN(end.getTime()) && start.getFullYear() !== end.getFullYear()
  return `${formatCompactTime(startIso, showYear)} ~ ${formatCompactTime(endIso, showYear)}`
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
  if (!ok) throw new Error('复制失败')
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
      setStatus({ success: true, message: `已生成 ${result.days} 天分享链接` })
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
      setStatus({ success: true, message: '已复制链接' })
    } catch (error) {
      setStatus({ success: false, message: error instanceof Error ? error.message : '复制失败' })
    }
  }

  async function handleNativeShare(item: CreatedCloudShareLink) {
    if (!canNativeShare) return
    try {
      await navigator.share({
        title: item.label ? `病程记分享 · ${item.label}` : '病程记分享',
        text: `有效期至 ${formatCompactTime(item.expiresAt, true)}`,
        url: item.shareUrl,
      })
    } catch (error) {
      if (error instanceof DOMException && error.name === 'AbortError') return
      setStatus({ success: false, message: error instanceof Error ? error.message : '分享失败' })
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
      setStatus({ success: true, message: '已撤销' })
    } catch (error) {
      setStatus({ success: false, message: error instanceof Error ? error.message : '撤销失败' })
    } finally {
      setRevokingId(null)
    }
  }

  return <SettingsCollapsibleCard
    className="cloud-share-card"
    icon={<Share2 />}
    title="限时分享"
    summary={activeCount > 0 ? `${activeCount} 个有效` : undefined}
    expanded={expanded}
    onToggle={() => setExpanded((value) => !value)}
  >
    {browserNeedsPassword ? (
      <p className="muted-text">请先在「云同步」中验证密码</p>
    ) : <>
      <div className="share-days-section">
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
              {preset}天
            </button>
          ))}
        </div>
        <div className="share-compact-row">
          <div className="share-days-input-wrap">
            <input
              type="number"
              aria-label="自定义天数"
              min={1}
              max={365}
              step={1}
              inputMode="numeric"
              placeholder="天数"
              value={daysInput}
              onChange={(event) => setDaysInput(event.target.value)}
              disabled={creating}
            />
            <span className="share-days-unit" aria-hidden="true">天</span>
          </div>
          <input
            type="text"
            className="share-label-input"
            aria-label="备注"
            maxLength={80}
            placeholder="备注（可选）"
            value={label}
            onChange={(event) => setLabel(event.target.value)}
            disabled={creating}
          />
          <button
            type="button"
            className="button primary share-create-btn"
            aria-label={`生成 ${validDays ? parsedDays : ''} 天分享链接`}
            title={`生成 ${validDays ? parsedDays : ''} 天分享链接`}
            onClick={() => void handleCreate()}
            disabled={creating || !validDays}
          >
            {creating ? <RefreshCw className="spin" aria-hidden="true" /> : <Link2 aria-hidden="true" />}
            <span>生成</span>
          </button>
        </div>
      </div>

      {status && (
        <p className={`connection-status ${status.success ? 'success' : 'failed'}`} role={status.success ? 'status' : 'alert'}>
          {status.success ? <CheckCircle2 aria-hidden="true" /> : <AlertTriangle aria-hidden="true" />}
          {status.message}
        </p>
      )}

      {created && (
        <div className="share-created-box" role="region" aria-label="已生成的分享链接">
          <div className="share-created-head">
            <strong>{created.label || `${created.days}天链接`}</strong>
            <small className="tabular-nums">至 {formatCompactTime(created.expiresAt)}</small>
          </div>
          <div className="share-created-url-row">
            <input
              type="text"
              readOnly
              className="share-url-input"
              aria-label="分享链接地址"
              value={created.shareUrl}
              onFocus={(event) => event.currentTarget.select()}
            />
            <button
              type="button"
              className="icon-button share-action-icon primary"
              aria-label={copied ? '已复制链接' : '复制链接'}
              title={copied ? '已复制' : '复制'}
              onClick={() => void handleCopy(created.shareUrl)}
            >
              {copied ? <Check aria-hidden="true" /> : <Copy aria-hidden="true" />}
            </button>
            {canNativeShare && (
              <button
                type="button"
                className="icon-button share-action-icon"
                aria-label="系统分享"
                title="分享"
                onClick={() => void handleNativeShare(created)}
              >
                <Share2 aria-hidden="true" />
              </button>
            )}
          </div>
        </div>
      )}

      <div className="share-list-section">
        <div className="share-list-header">
          <strong>分享记录</strong>
          <button
            type="button"
            className="icon-button share-action-icon"
            aria-label="刷新"
            title="刷新"
            onClick={() => void refreshShares(false)}
            disabled={loadingList}
          >
            <RefreshCw className={loadingList ? 'spin' : ''} aria-hidden="true" />
          </button>
        </div>
        {shares.length === 0 ? (
          <p className="muted-text">{loadingList ? '加载中…' : '暂无记录'}</p>
        ) : (
          <ul className="share-link-list">
            {shares.map((item) => (
              <li key={item.id} className={`share-link-item status-${item.status}`}>
                <div className="share-link-item-meta">
                  <div className="share-link-item-title">
                    <strong>{item.label || '分享链接'}</strong>
                    <span className={`share-status-badge status-${item.status}`}>
                      {item.status === 'active' ? '有效' : item.status === 'revoked' ? '已撤销' : '已过期'}
                    </span>
                  </div>
                  <small className="tabular-nums">{formatTimeRange(item.createdAt, item.expiresAt)}</small>
                </div>
                {item.status === 'active' && (
                  <button
                    type="button"
                    className="icon-button share-action-icon danger"
                    aria-label="撤销"
                    title="撤销"
                    onClick={() => void handleRevoke(item.id)}
                    disabled={revokingId === item.id}
                  >
                    {revokingId === item.id ? <RefreshCw className="spin" aria-hidden="true" /> : <Trash2 aria-hidden="true" />}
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
