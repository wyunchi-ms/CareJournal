import { Archive, Check, CheckCircle2, ChevronRight, Download, Eye, EyeOff, Globe2, Info, KeyRound, LogOut, Moon, RefreshCw, ScanText, Share2, ShieldCheck, Sun, Upload } from 'lucide-react'
import { useRef, useState } from 'react'
import { ChoicePicker } from '../components/ChoicePicker'
import { CloudSharePanel } from '../components/CloudSharePanel'
import { CloudSyncPanel } from '../components/CloudSyncPanel'
import { ConfirmSheet } from '../components/ConfirmSheet'
import { LanSyncPanel } from '../components/LanSyncPanel'
import { SettingsCollapsibleCard } from '../components/SettingsCollapsibleCard'
import { BackupPasswordRequiredError, downloadBlob, exportAndroidBackupZip, exportBackup, importBackup } from '../services/backup'
import { exitBrowserShareMode, getBrowserCloudProfile } from '../services/browserCloudProfile'
import { createProviderSettings, getLlmProvider, LLM_PROVIDERS } from '../services/llmProviders'
import { testLlmConnection } from '../services/ocr'
import { useApp } from '../store/AppContext'
import type { BackupPayload, LlmProviderId, LlmProviderSettings } from '../types'
import { isTauriPlatform, tauriInvoke } from '../platform/tauriBridge'
import { Capacitor } from '@capacitor/core'
import { LocaleFields } from '../components/LocaleSetup'
import { localeText, regionLabel } from '../services/localization'
import { APP_VERSION_LABEL } from '../version'

function formatShareExpiry(iso: string): string {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return iso
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

export function SettingsPage({ lanSyncManagedGlobally = false }: { lanSyncManagedGlobally?: boolean }) {
  const { preferences, savePreferences, events, chemotherapyTemplates, records, mriModels = [], pins, reimbursementPlans, restoreBackup, readOnlyShare, cloudSync, syncCloudNow } = useApp()
  const [form, setForm] = useState(preferences)
  const [exitingShare, setExitingShare] = useState(false)
  const browserProfile = getBrowserCloudProfile()
  const cloudConfigured = !readOnlyShare && (Boolean(browserProfile) || form.cloudSyncEnabled === true)
  const [llmExpanded, setLlmExpanded] = useState(() => window.location.hash.endsWith('#llm-settings'))
  const [localeExpanded, setLocaleExpanded] = useState(false)
  const [localeMessage, setLocaleMessage] = useState('')
  const [backupExpanded, setBackupExpanded] = useState(false)
  const [isExporting, setIsExporting] = useState(false)
  const [isImporting, setIsImporting] = useState(false)
  const [backupError, setBackupError] = useState('')
  const [backupSuccess, setBackupSuccess] = useState('')
  const [showPasswordPrompt, setShowPasswordPrompt] = useState(false)
  const [importPassword, setImportPassword] = useState('')
  const [pendingImportFile, setPendingImportFile] = useState<File | null>(null)
  const [confirmImportData, setConfirmImportData] = useState<BackupPayload | null>(null)
  const fileInputRef = useRef<HTMLInputElement>(null)
  const [showKey, setShowKey] = useState(false)
  const [connectionStatus, setConnectionStatus] = useState<'idle' | 'testing' | 'success' | 'failed'>('idle')
  const [connectionMessage, setConnectionMessage] = useState('')
  const isParsingBackup = isImporting && !confirmImportData
  const activeProvider = getLlmProvider(form.llm.activeProvider)
  const activeProviderSettings = createProviderSettings(activeProvider.id, form.llm.providers[activeProvider.id])
  const providerConfigured = Boolean(activeProviderSettings.endpoint.trim() && activeProviderSettings.apiKey.trim() && activeProviderSettings.model.trim())
  const updateProvider = (key: keyof LlmProviderSettings, value: string | number) => setForm((current) => ({
    ...current,
    llm: {
      ...current.llm,
      providers: {
        ...current.llm.providers,
        [current.llm.activeProvider]: {
          ...createProviderSettings(current.llm.activeProvider, current.llm.providers[current.llm.activeProvider]),
          [key]: value,
        },
      },
    },
  }))
  const selectProvider = (providerId: LlmProviderId) => {
    setConnectionStatus('idle')
    setConnectionMessage('')
    setShowKey(false)
    setForm((current) => ({
      ...current,
      llm: {
        activeProvider: providerId,
        providers: {
          ...current.llm.providers,
          [providerId]: createProviderSettings(providerId, current.llm.providers[providerId]),
        },
      },
    }))
  }

  async function save() { await savePreferences(form); setConnectionMessage('配置已保存在本设备'); setConnectionStatus('success') }
  async function test() { setConnectionStatus('testing'); setConnectionMessage('正在测试连接…'); try { await testLlmConnection(form.llm); setConnectionStatus('success'); setConnectionMessage(`${activeProvider.label} 连接成功`) } catch (error) { setConnectionStatus('failed'); setConnectionMessage(error instanceof Error ? error.message : '连接失败') } }

  const handleExport = async () => {
    setIsExporting(true)
    setBackupError('')
    setBackupSuccess('')
    try {
      const now = new Date()
      const pad = (n: number) => n.toString().padStart(2, '0')
      const filename = `carejournal-backup-${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}.zip`
      if (Capacitor.getPlatform() === 'android') {
        const result = await exportAndroidBackupZip(filename, events, chemotherapyTemplates, records, pins, reimbursementPlans, form, mriModels)
        if (result.cancelled) return
        setBackupSuccess(`备份已保存至：${result.filename ?? result.path ?? filename}`)
      } else {
        const blob = await exportBackup(events, chemotherapyTemplates, records, pins, reimbursementPlans, form, '', mriModels)
        const path = await downloadBlob(blob, filename)
        setBackupSuccess(`备份已保存至：${path}`)
      }
    } catch (error) {
      setBackupError(error instanceof Error ? error.message : '导出备份失败')
    } finally {
      setIsExporting(false)
    }
  }

  const performImport = async (file: File, password?: string) => {
    setIsImporting(true)
    setBackupError('')
    setBackupSuccess('')
    try {
      const payload = await importBackup(file, { password })
      setConfirmImportData(payload)
      setShowPasswordPrompt(false)
    } catch (error) {
      if (error instanceof BackupPasswordRequiredError) {
        setShowPasswordPrompt(true)
        setPendingImportFile(file)
        setBackupError('')
      } else {
        setBackupError(error instanceof Error ? error.message : '读取备份失败')
        setPendingImportFile(null)
      }
    } finally {
      setIsImporting(false)
      if (fileInputRef.current) {
        fileInputRef.current.value = ''
      }
    }
  }

  const handleFileSelected = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0]
    if (!file) return
    void performImport(file)
  }

  const handleImportClick = async () => {
    if (!isTauriPlatform()) {
      fileInputRef.current?.click()
      return
    }
    setBackupError('')
    try {
      const opened = await tauriInvoke<{ filename: string; mimeType: string; base64: string } | null>('desktop_open_file')
      if (!opened) return
      const bytes = Uint8Array.from(atob(opened.base64), (character) => character.charCodeAt(0))
      await performImport(new File([bytes], opened.filename, { type: opened.mimeType }))
    } catch (error) {
      setBackupError(error instanceof Error ? error.message : '打开备份失败')
    }
  }

  const handlePasswordSubmit = () => {
    if (pendingImportFile) {
      void performImport(pendingImportFile, importPassword)
    }
  }

  const handleConfirmImport = async () => {
    if (!confirmImportData) return
    setIsImporting(true)
    setBackupError('')
    try {
      await restoreBackup(confirmImportData)
      setBackupSuccess('已成功恢复备份数据')
      setConfirmImportData(null)
      setPendingImportFile(null)
      setImportPassword('')
    } catch (error) {
      setBackupError(error instanceof Error ? error.message : '恢复备份失败')
    } finally {
      setIsImporting(false)
    }
  }

  return <>
    <div className="settings-layout" aria-busy={isParsingBackup}>
      {readOnlyShare ? (
        <section className="card share-readonly-info-card">
          <div className="share-readonly-info-head">
            <span className="settings-icon" aria-hidden="true"><Share2 /></span>
            <div>
              <h2>只读分享访问</h2>
              <p>{readOnlyShare.label ? `${readOnlyShare.label} · ` : ''}通过限时分享链接访问，所有病程与检查数据仅限查看。</p>
            </div>
          </div>
          <dl className="share-readonly-meta">
            <div><dt>有效期至</dt><dd className="tabular-nums">{formatShareExpiry(readOnlyShare.expiresAt)}</dd></div>
            <div><dt>最新同步</dt><dd className="tabular-nums">{cloudSync.lastResult?.completedAt ? formatShareExpiry(new Date(cloudSync.lastResult.completedAt).toISOString()) : '尚未同步'}</dd></div>
          </dl>
          {cloudSync.error && <p className="connection-status failed" role="alert">{cloudSync.error}</p>}
          <div className="form-actions">
            <button type="button" className="button secondary" disabled={cloudSync.syncing} onClick={() => void syncCloudNow()}>
              <RefreshCw aria-hidden="true" /> {cloudSync.syncing ? '刷新中…' : '刷新最新数据'}
            </button>
            <button
              type="button"
              className="button secondary"
              disabled={exitingShare}
              onClick={() => {
                setExitingShare(true)
                void exitBrowserShareMode()
              }}
            >
              <LogOut aria-hidden="true" /> {exitingShare ? '正在清除缓存…' : '退出并清除临时缓存'}
            </button>
          </div>
        </section>
      ) : (
        <>
          <SettingsCollapsibleCard
            id="llm-settings"
            className="llm-settings-card"
            icon={<KeyRound />}
            title="智能识别服务"
            summary={`${activeProvider.label} · ${providerConfigured ? activeProviderSettings.model : '尚未配置'}`}
            expanded={llmExpanded}
            onToggle={() => setLlmExpanded((value) => !value)}
          >
            <div className="llm-provider-mobile">
              <ChoicePicker
                label="模型服务商"
                options={LLM_PROVIDERS.map((provider) => ({ value: provider.id, label: provider.label, description: provider.description }))}
                value={form.llm.activeProvider}
                onChange={(value) => selectProvider(value as LlmProviderId)}
                orderByRecent={false}
              />
            </div>
            <div className="llm-provider-workspace">
              <nav className="llm-provider-list" aria-label="模型服务商">
                <span>服务商</span>
                {LLM_PROVIDERS.map((provider) => {
                  const configured = form.llm.providers[provider.id]
                  const complete = Boolean(configured?.endpoint.trim() && configured.apiKey.trim() && configured.model.trim())
                  return <button key={provider.id} type="button" className={provider.id === form.llm.activeProvider ? 'active' : ''} aria-pressed={provider.id === form.llm.activeProvider} onClick={() => selectProvider(provider.id)}>
                    <span><strong>{provider.label}</strong><small>{provider.description}</small></span>
                    {complete && <Check aria-label="已配置" />}
                  </button>
                })}
              </nav>
              <div className="llm-provider-detail">
                <div className="llm-provider-detail-heading">
                  <div><span>当前使用</span><h3>{activeProvider.label}</h3><p>{activeProvider.description}</p></div>
                </div>
                <div className="llm-provider-form">
                  <label>API Key<span className="password-input"><input type={showKey ? 'text' : 'password'} value={activeProviderSettings.apiKey} onChange={(e) => updateProvider('apiKey', e.target.value)} autoComplete="off" /><button type="button" className="icon-button" onClick={() => setShowKey((value) => !value)} aria-label={showKey ? '隐藏密钥' : '显示密钥'} title={showKey ? '隐藏密钥' : '显示密钥'}>{showKey ? <EyeOff /> : <Eye />}</button></span></label>
                  <label>API 地址<input type="url" value={activeProviderSettings.endpoint} onChange={(e) => updateProvider('endpoint', e.target.value)} placeholder={activeProvider.endpointPlaceholder} /></label>
                  <label>模型<input value={activeProviderSettings.model} onChange={(e) => updateProvider('model', e.target.value)} placeholder={activeProvider.modelPlaceholder} />{activeProvider.id === 'azure-openai' && <small>填写 Azure 部署名称，地址以 /openai/v1 结尾。</small>}</label>
                </div>
                {connectionMessage && <p className={`connection-status ${connectionStatus}`} role="status">{connectionStatus === 'success' && <CheckCircle2 />}{connectionMessage}</p>}
                <div className="form-actions"><button className="button secondary" onClick={() => void test()} disabled={connectionStatus === 'testing'}>测试连接</button><button className="button primary" onClick={() => void save()}>保存配置</button></div>
              </div>
            </div>
            <label className="privacy-ocr-setting"><span className="settings-icon"><ScanText /></span><span><strong>PaddleOCR 本地脱敏</strong><small>{form.localPrivacyOcrEnabled
              ? '已开启：图片与 PDF 仅在本机提取并移除身份信息后发送，不上传原图。'
              : '未开启时图片识别会发送原图；开启后先在本机脱敏提取文字，亦支持非视觉模型。'}</small></span><input type="checkbox" aria-label="PaddleOCR 本地脱敏" checked={form.localPrivacyOcrEnabled} onChange={(e) => setForm((current) => ({ ...current, localPrivacyOcrEnabled: e.target.checked }))} /></label>
          </SettingsCollapsibleCard>
          <CloudSyncPanel onEnabledChange={(cloudSyncEnabled) => setForm((current) => ({ ...current, cloudSyncEnabled }))} />
          <CloudSharePanel cloudConfigured={cloudConfigured} />
          {!lanSyncManagedGlobally && <LanSyncPanel />}
          {!cloudConfigured && (
            <SettingsCollapsibleCard
              className="backup-entry-card"
              icon={<Archive />}
              title="备份与恢复"
              summary="导出或恢复 ZIP 完整备份"
              expanded={backupExpanded}
              onToggle={() => setBackupExpanded((value) => !value)}
            >
              <div className="form-actions backup-actions">
                <button className="button secondary" onClick={() => void handleExport()} disabled={isExporting || isImporting}>
                  <Download aria-hidden="true" /> {isExporting ? '正在导出…' : '导出备份'}
                </button>
                <button className="button secondary" onClick={() => void handleImportClick()} disabled={isExporting || isImporting}>
                  <Upload aria-hidden="true" /> {isImporting ? '正在读取…' : '导入备份'}
                </button>
                <input
                  type="file"
                  ref={fileInputRef}
                  style={{ display: 'none' }}
                  accept=".zip,application/zip,.json,application/json,application/x-carejournal+json"
                  onChange={handleFileSelected}
                />
              </div>
              {backupError && <p className="connection-status failed" role="alert">{backupError}</p>}
              {backupSuccess && <p className="connection-status success" role="status"><CheckCircle2 />{backupSuccess}</p>}

              {showPasswordPrompt && (
                <div className="password-prompt">
                  <p>该旧版备份文件需要密码才能解密：</p>
                  <label>
                    备份密码
                    <input
                      type="password"
                      value={importPassword}
                      onChange={(e) => setImportPassword(e.target.value)}
                      placeholder="请输入密码"
                    />
                  </label>
                  <div className="form-actions">
                    <button className="button secondary" onClick={() => { setShowPasswordPrompt(false); setPendingImportFile(null); setImportPassword(''); setBackupError('') }}>取消</button>
                    <button className="button primary" onClick={() => void handlePasswordSubmit()} disabled={!importPassword}>重试导入</button>
                  </div>
                </div>
              )}
            </SettingsCollapsibleCard>
          )}
        </>
      )}

      {confirmImportData && (
        <ConfirmSheet
          title="确认覆盖本地数据？"
          message="当前设备上的所有现有数据将被永久覆盖且无法恢复。"
          description={`即将导入 ${confirmImportData.events?.length ?? 0} 个事件、${confirmImportData.chemotherapyTemplates?.length ?? 0} 个方案、${confirmImportData.records?.length ?? 0} 份检查、${confirmImportData.reimbursementPlans?.length ?? 0} 个报销记录和 ${confirmImportData.assets?.length ?? 0} 个素材。`}
          confirmLabel="确认覆盖"
          busyLabel="恢复中…"
          busy={isImporting}
          error={backupError || undefined}
          onConfirm={() => void handleConfirmImport()}
          onCancel={() => { setConfirmImportData(null); setPendingImportFile(null) }}
        />
      )}
      <a className="card settings-direct-row privacy-entry-card" href="#/privacy">
        <span className="settings-icon" aria-hidden="true"><ShieldCheck /></span>
        <span className="settings-direct-copy"><strong>隐私与数据</strong><small>数据默认保存在本机 · 查看说明</small></span>
        <ChevronRight className="settings-direct-chevron" aria-hidden="true" />
      </a>
      <SettingsCollapsibleCard
        icon={<Globe2 />}
        title={localeText[form.locale.language].settingsTitle}
        summary={`${regionLabel(form.locale.region, form.locale.language)} · ${localeText[form.locale.language].settingsSummary}`}
        expanded={localeExpanded}
        onToggle={() => setLocaleExpanded((value) => !value)}
      >
        <LocaleFields value={form.locale} onChange={(locale) => { setForm((current) => ({ ...current, locale })); setLocaleMessage('') }} />
        {localeMessage && <p className="connection-status success" role="status"><CheckCircle2 />{localeMessage}</p>}
        <div className="form-actions"><button className="button primary" onClick={async () => {
          const next = { ...form, locale: { ...form.locale, setupCompleted: true } }
          setForm(next)
          await savePreferences(next)
          setLocaleMessage(localeText[next.locale.language].saved)
        }}>{localeText[form.locale.language].save}</button></div>
      </SettingsCollapsibleCard>
      <label className="card settings-direct-row settings-direct-toggle">
        <span className="settings-icon" aria-hidden="true">{form.darkMode ? <Moon /> : <Sun />}</span>
        <span className="settings-direct-copy"><strong>深色模式</strong><small>{form.darkMode ? '已开启' : '未开启'}</small></span>
        <input type="checkbox" className="switch-input" aria-label="深色模式" checked={form.darkMode} onChange={async (e) => { const next = { ...form, darkMode: e.target.checked }; setForm(next); await savePreferences(next) }} />
      </label>
      <div className="card settings-direct-row">
        <span className="settings-icon" aria-hidden="true"><Info /></span>
        <span className="settings-direct-copy"><strong>当前版本</strong><small className="tabular-nums">{APP_VERSION_LABEL}</small></span>
        {import.meta.env.VITE_CAREJOURNAL_BROWSER === '1' && (
          <button
            type="button"
            className="button secondary small"
            onClick={async () => {
              try {
                if ('caches' in window) {
                  const keys = await caches.keys()
                  await Promise.all(keys.filter((k) => k.startsWith('carejournal-shell:')).map((k) => caches.delete(k)))
                }
                if ('serviceWorker' in navigator) {
                  const regs = await navigator.serviceWorker.getRegistrations()
                  await Promise.all(regs.map((r) => r.update().catch(() => undefined)))
                }
              } finally {
                window.location.reload()
              }
            }}
          >
            <RefreshCw aria-hidden="true" /> 刷新版本
          </button>
        )}
      </div>
    </div>
    {isParsingBackup && (
      <div className="modal-backdrop backup-import-progress" role="presentation">
        <section className="modal-card backup-import-progress-card" role="dialog" aria-modal="true" aria-labelledby="backup-import-progress-title" aria-describedby="backup-import-progress-description">
          <div className="backup-import-progress-content" role="status" aria-live="assertive">
            <span className="spinner" aria-hidden="true" />
            <div>
              <h2 id="backup-import-progress-title">正在解析备份</h2>
              <p id="backup-import-progress-description">正在校验索引与素材，请勿关闭应用。</p>
            </div>
          </div>
        </section>
      </div>
    )}
  </>
}
