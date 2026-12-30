import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { Capacitor } from '@capacitor/core'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { SettingsPage } from '../pages/SettingsPage'
import { BackupPasswordRequiredError, exportAndroidBackupZip, exportBackup, importBackup, downloadBlob } from '../services/backup'
import * as cloudSync from '../services/cloudSync'
import { lanSyncTransport } from '../services/lanSyncTransport'
import * as cloudCredentials from '../services/secureCloudCredentials'

const { savePreferences, restoreBackup, cloudState } = vi.hoisted(() => ({
  savePreferences: vi.fn(async () => undefined),
  restoreBackup: vi.fn(async () => undefined),
  cloudState: {
    enabled: false,
    runtime: {
      syncing: false,
      progress: null as cloudSync.CloudSyncProgress | null,
      error: null as string | null,
      lastResult: null,
    },
  },
}))

vi.mock('../services/backup', () => {
  class BackupPasswordRequiredError extends Error {
    constructor() {
      super('Password required')
      this.name = 'BackupPasswordRequiredError'
    }
  }
  return {
    BackupPasswordRequiredError,
    exportBackup: vi.fn(async () => new Blob(['dummy'], { type: 'application/zip' })),
    exportAndroidBackupZip: vi.fn(async () => ({ cancelled: false, filename: 'android.zip' })),
    importBackup: vi.fn(),
    downloadBlob: vi.fn(async () => 'Documents/CareJournal/test.zip'),
  }
})

vi.mock('../store/AppContext', () => ({
  useApp: () => ({
    preferences: {
      locale: { region: 'CN', language: 'zh-CN', setupCompleted: true },
      darkMode: false,
      localPrivacyOcrEnabled: false,
      cloudSyncEnabled: cloudState.enabled,
      llm: {
        activeProvider: 'azure-openai',
        providers: {
          'azure-openai': {
            endpoint: '',
            apiKey: '',
            model: '',
            maxRetries: 3,
          },
        },
      },
      chartIndicatorOrder: [],
      chartPinnedIndicatorCodes: [],
    },
    events: [],
    chemotherapyTemplates: [],
    records: [],
    pins: [],
    reimbursementPlans: [],
    cloudSync: cloudState.runtime,
    savePreferences,
    restoreBackup,
  }),
}))

describe('SettingsPage', () => {
  afterEach(async () => {
    await lanSyncTransport.stop()
    delete window.CareJournalHarmony
    cleanup()
    window.location.hash = ''
    vi.restoreAllMocks()
  })
  beforeEach(() => {
    cloudState.enabled = false
    cloudState.runtime = {
      syncing: false,
      progress: null,
      error: null,
      lastResult: null,
    }
    savePreferences.mockClear()
    vi.mocked(exportBackup).mockClear()
    vi.mocked(exportAndroidBackupZip).mockClear()
    vi.mocked(downloadBlob).mockClear()
    vi.mocked(importBackup).mockReset()
    window.location.hash = ''
  })

  it('displays cloud sync progress while running and replaces it with the result', async () => {
    cloudState.enabled = true
    vi.spyOn(Capacitor, 'getPlatform').mockReturnValue('android')
    vi.spyOn(cloudCredentials, 'getSecureCloudCredentials').mockResolvedValue(null)
    type SyncResult = Awaited<ReturnType<typeof cloudSync.synchronizeCloud>>
    let finish!: (value: SyncResult) => void
    const result = new Promise<SyncResult>((resolve) => { finish = resolve })
    vi.spyOn(cloudSync, 'synchronizeCloud').mockImplementation((_merge, report) => {
      report?.({ message: '正在上传附件', detail: '已上传 2 / 4 个分块', count: { done: 2, total: 4 } })
      return result
    })
    render(<SettingsPage />)
    expect(screen.queryByRole('button', { name: /个人云同步/ })).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /云同步/ }))
    const button = screen.getByRole('button', { name: '立即云同步' })
    await waitFor(() => expect(button).toBeEnabled())

    fireEvent.click(button)
    expect(screen.getByRole('button', { name: '正在同步…' })).toBeDisabled()
    expect(screen.getByRole('status')).toHaveTextContent('正在上传附件')
    expect(screen.getByRole('status')).not.toHaveTextContent('已上传 2 / 4 个分块')
    expect(screen.getByRole('status')).toHaveTextContent('2 / 4')
    expect(screen.getByRole('status')).toHaveTextContent('50%')
    expect(screen.getByRole('progressbar', { name: '正在上传附件' })).toHaveAttribute('value', '2')

    await act(async () => finish({ sent: 3, received: 5, cursor: 9, skippedAssets: 0, dicom: { ready: 12, failed: 1 } }))
    expect(screen.queryByRole('progressbar')).not.toBeInTheDocument()
    expect(screen.getByRole('alert')).toHaveTextContent('DICOM 离线可用 12 张；1 张 DICOM 未缓存')
  })

  it('always shows an indeterminate progress bar when a sync phase does not know its total yet', async () => {
    cloudState.enabled = true
    vi.spyOn(Capacitor, 'getPlatform').mockReturnValue('android')
    vi.spyOn(cloudCredentials, 'getSecureCloudCredentials').mockResolvedValue(null)
    type SyncResult = Awaited<ReturnType<typeof cloudSync.synchronizeCloud>>
    let finish!: (value: SyncResult) => void
    const result = new Promise<SyncResult>((resolve) => { finish = resolve })
    vi.spyOn(cloudSync, 'synchronizeCloud').mockImplementation((_merge, report) => {
      report?.({ message: '正在拉取云端记录与索引', detail: '已同步 300 条记录与附件索引（核磁原图点开再缓存）' })
      return result
    })
    render(<SettingsPage />)
    fireEvent.click(screen.getByRole('button', { name: /云同步/ }))
    const button = screen.getByRole('button', { name: '立即云同步' })
    await waitFor(() => expect(button).toBeEnabled())

    fireEvent.click(button)
    const bar = screen.getByRole('progressbar', { name: '正在拉取云端记录与索引' })
    expect(bar).toHaveClass('indeterminate')
    expect(bar).not.toHaveAttribute('value')

    await act(async () => finish({ sent: 0, received: 300, cursor: 300, skippedAssets: 0, dicom: { ready: 0, failed: 0 } }))
    expect(screen.queryByRole('progressbar')).not.toBeInTheDocument()
  })

  it('supports on-demand sync reporting and manual offline DICOM caching in settings', async () => {
    cloudState.enabled = true
    vi.spyOn(Capacitor, 'getPlatform').mockReturnValue('android')
    vi.spyOn(cloudCredentials, 'getSecureCloudCredentials').mockResolvedValue(null)
    vi.spyOn(cloudSync, 'synchronizeCloud').mockResolvedValue({
      sent: 2, received: 1, cursor: 10, skippedAssets: 2, dicom: { ready: 0, failed: 0 },
    })
    vi.spyOn(cloudSync, 'cacheAllReferencedDicom').mockResolvedValue({ ready: 5, failed: 0 })

    render(<SettingsPage />)
    fireEvent.click(screen.getByRole('button', { name: /云同步/ }))
    const syncButton = screen.getByRole('button', { name: '立即云同步' })
    await waitFor(() => expect(syncButton).toBeEnabled())

    fireEvent.click(syncButton)
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('秒传跳过 2 个已有附件'))
    expect(screen.getByRole('status')).toHaveTextContent('影像与报告按需从云端读取并自动缓存')

    fireEvent.click(screen.getByRole('button', { name: '离线缓存影像' }))
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('DICOM 离线可用 5 张'))
  })

  it('collapses the intelligent recognition card by default', () => {
    render(<SettingsPage />)

    const trigger = screen.getByRole('button', { name: /智能识别服务/ })
    expect(trigger).toHaveAttribute('aria-expanded', 'false')
    expect(screen.queryByRole('checkbox', { name: 'PaddleOCR 本地脱敏' })).not.toBeInTheDocument()

    fireEvent.click(trigger)
    expect(trigger).toHaveAttribute('aria-expanded', 'true')
    expect(screen.getByRole('checkbox', { name: 'PaddleOCR 本地脱敏' })).toBeInTheDocument()
  })

  it('collapses complex settings cards by default while keeping privacy and dark mode one tap away', async () => {
    render(<SettingsPage />)

    const cardNames = [/智能识别服务/, /局域网同步/, /备份与恢复/, /地区与语言/]
    cardNames.forEach((name) => expect(screen.getByRole('button', { name })).toHaveAttribute('aria-expanded', 'false'))
    expect(screen.getByRole('button', { name: /Azure OpenAI · 尚未配置/ })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /未开启 · 同一 Wi-Fi 双向同步/ })).toBeInTheDocument()
    expect(screen.getByRole('link', { name: /隐私与数据/ })).toHaveAttribute('href', '#/privacy')

    const darkToggle = screen.getByRole('checkbox', { name: '深色模式' })
    expect(darkToggle).not.toBeChecked()
    fireEvent.click(darkToggle)
    await waitFor(() => expect(savePreferences).toHaveBeenCalledWith(expect.objectContaining({ darkMode: true })))
  })

  it('updates the saved region and language independently', async () => {
    render(<SettingsPage />)

    fireEvent.click(screen.getByRole('button', { name: /地区与语言/ }))
    fireEvent.click(screen.getByRole('button', { name: 'English' }))
    fireEvent.change(screen.getByRole('combobox', { name: 'Region' }), { target: { value: 'US' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save region & language' }))

    await waitFor(() => expect(savePreferences).toHaveBeenCalledWith(expect.objectContaining({
      locale: { region: 'US', language: 'en', setupCompleted: true },
    })))
  })

  it('opens the intelligent recognition card when linked from the import guide', () => {
    window.location.hash = '#/settings#llm-settings'
    render(<SettingsPage />)

    expect(screen.getByRole('button', { name: /智能识别服务/ })).toHaveAttribute('aria-expanded', 'true')
  })

  it('saves the local PaddleOCR privacy option with the LLM settings', async () => {
    render(<SettingsPage />)

    fireEvent.click(screen.getByRole('button', { name: /智能识别服务/ }))
    fireEvent.click(screen.getByRole('checkbox', { name: 'PaddleOCR 本地脱敏' }))
    fireEvent.click(screen.getByRole('button', { name: '保存配置' }))

    await waitFor(() => expect(savePreferences).toHaveBeenCalledWith(expect.objectContaining({
      localPrivacyOcrEnabled: true,
    })))
  })

  it('uses a simple provider-to-single-model editor without Azure API Version', () => {
    render(<SettingsPage />)

    fireEvent.click(screen.getByRole('button', { name: /智能识别服务/ }))
    fireEvent.click(screen.getByRole('button', { name: /DeepSeek/ }))

    expect(screen.getByText('当前使用').parentElement).toHaveTextContent('DeepSeek')
    expect(screen.getByPlaceholderText('例如 deepseek-chat')).toBeInTheDocument()
    expect(screen.queryByText('API Version')).not.toBeInTheDocument()
  })

  it('offers additional domestic model providers', () => {
    render(<SettingsPage />)

    fireEvent.click(screen.getByRole('button', { name: /智能识别服务/ }))

    expect(screen.getByRole('button', { name: /硅基流动/ })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /阿里云百炼/ })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /火山方舟/ })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /腾讯混元/ })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /阶跃星辰/ })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /百川智能/ })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /讯飞星火/ })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /月之暗面 Kimi/ })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /MiniMax 稀宇科技/ })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /智谱 GLM/ })).toBeInTheDocument()
  })

  it('exposes the LAN sync entry without a pairing-code UI', () => {
    render(<SettingsPage />)

    fireEvent.click(screen.getByRole('button', { name: /局域网同步/ }))
    expect(screen.getByRole('button', { name: /开启局域网同步/ })).toBeInTheDocument()
    expect(screen.queryByLabelText(/配对码/)).not.toBeInTheDocument()
  })

  it('hides LAN sync when cloud sync is enabled', () => {
    cloudState.enabled = true
    vi.spyOn(Capacitor, 'getPlatform').mockReturnValue('android')
    vi.spyOn(cloudCredentials, 'getSecureCloudCredentials').mockResolvedValue(null)
    render(<SettingsPage />)

    expect(screen.getByRole('button', { name: /云同步/ })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /局域网同步/ })).not.toBeInTheDocument()
  })

  it('hides cloud sync while LAN sync is active and restores it after stopping LAN sync', async () => {
    window.CareJournalHarmony = {
      lanStart: vi.fn(async (alias: string, publicKey: string) => JSON.stringify({
        alias,
        fingerprint: 'fp-1',
        publicKey,
        port: 12345,
        transport: 'native',
      })),
      lanStop: vi.fn(async () => undefined),
      lanRefresh: vi.fn(async () => undefined),
      lanListPeers: vi.fn(async () => JSON.stringify({ peers: [] })),
      lanSetTransferActive: vi.fn(async () => undefined),
      cloudCredentialsGet: vi.fn(async () => ''),
    } as unknown as NonNullable<Window['CareJournalHarmony']>

    render(<SettingsPage />)
    expect(screen.getByRole('button', { name: /^云同步/ })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /局域网同步/ }))
    fireEvent.click(screen.getByRole('button', { name: '开启局域网同步' }))

    await waitFor(() => expect(screen.queryByRole('button', { name: /^云同步/ })).not.toBeInTheDocument())
    expect(screen.getByRole('button', { name: '关闭局域网同步' })).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: '关闭局域网同步' }))
    await waitFor(() => expect(screen.getByRole('button', { name: /^云同步/ })).toBeInTheDocument())
  })

  it('restores the unencrypted zip backup entry and allows export', async () => {
    render(<SettingsPage />)

    expect(screen.queryByRole('heading', { name: '本地数据与家属共享' })).not.toBeInTheDocument()

    const trigger = screen.getByRole('button', { name: /备份与恢复/ })
    fireEvent.click(trigger)

    const exportBtn = screen.getByRole('button', { name: '导出备份' })
    fireEvent.click(exportBtn)

    await waitFor(() => expect(exportBackup).toHaveBeenCalled())
    await waitFor(() => expect(downloadBlob).toHaveBeenCalled())
    expect(exportAndroidBackupZip).not.toHaveBeenCalled()
    expect(screen.getByText(/备份已保存至/)).toBeInTheDocument()
  })

  it('uses the Android streaming ZIP path without JSZip or blob download', async () => {
    vi.spyOn(Capacitor, 'getPlatform').mockReturnValue('android')
    render(<SettingsPage />)

    fireEvent.click(screen.getByRole('button', { name: /备份与恢复/ }))
    fireEvent.click(screen.getByRole('button', { name: '导出备份' }))

    await waitFor(() => expect(exportAndroidBackupZip).toHaveBeenCalled())
    expect(exportBackup).not.toHaveBeenCalled()
    expect(downloadBlob).not.toHaveBeenCalled()
    expect(screen.getByText(/备份已保存至：android.zip/)).toBeInTheDocument()
  })

  it('shows password prompt if importing an encrypted backup', async () => {
    vi.mocked(importBackup).mockRejectedValueOnce(new BackupPasswordRequiredError())
    render(<SettingsPage />)

    fireEvent.click(screen.getByRole('button', { name: /备份与恢复/ }))

    // Simulate file input change
    const fileInput = document.querySelector('input[type="file"]') as HTMLInputElement
    const file = new File(['dummy'], 'backup.json', { type: 'application/json' })
    Object.defineProperty(fileInput, 'files', { value: [file] })
    fireEvent.change(fileInput)

    await waitFor(() => expect(screen.getByText(/该旧版备份文件需要密码才能解密/)).toBeInTheDocument())

    const passwordInput = screen.getByPlaceholderText('请输入密码')
    fireEvent.change(passwordInput, { target: { value: 'mypassword' } })

    vi.mocked(importBackup).mockResolvedValueOnce({
      version: 2,
      exportedAt: '2023-01-01',
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      events: [{ id: '1' } as any],
      chemotherapyTemplates: [],
      records: [],
      pins: [],
      reimbursementPlans: [],
      assets: [],
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      preferences: {} as any
    })

    fireEvent.click(screen.getByRole('button', { name: '重试导入' }))

    await waitFor(() => expect(importBackup).toHaveBeenCalledWith(file, { password: 'mypassword' }))

    // Should show confirm sheet
    await waitFor(() => expect(screen.getByText('确认覆盖本地数据？')).toBeInTheDocument())
    expect(screen.getByText(/即将导入 1 个事件/)).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: '确认覆盖' }))
    await waitFor(() => expect(restoreBackup).toHaveBeenCalled())
    expect(screen.getByText('已成功恢复备份数据')).toBeInTheDocument()
  })

  it('blocks the interface with explicit feedback while parsing a backup', async () => {
    let finishParsing: ((payload: Awaited<ReturnType<typeof importBackup>>) => void) | undefined
    vi.mocked(importBackup).mockImplementationOnce(() => new Promise((resolve) => { finishParsing = resolve }))
    render(<SettingsPage />)

    fireEvent.click(screen.getByRole('button', { name: /备份与恢复/ }))
    const fileInput = document.querySelector('input[type="file"]') as HTMLInputElement
    const file = new File(['backup'], 'backup.zip', { type: 'application/zip' })
    Object.defineProperty(fileInput, 'files', { value: [file] })
    fireEvent.change(fileInput)

    const dialog = await screen.findByRole('dialog', { name: '正在解析备份' })
    expect(dialog).toHaveAttribute('aria-modal', 'true')
    expect(screen.getByText(/正在校验索引与素材/)).toBeInTheDocument()
    expect(document.querySelector('.settings-layout')).toHaveAttribute('aria-busy', 'true')

    finishParsing?.({
      version: 2,
      exportedAt: '2026-08-05T00:00:00.000Z',
      events: [],
      chemotherapyTemplates: [],
      records: [],
      pins: [],
      reimbursementPlans: [],
      assets: [],
      preferences: {
        darkMode: false,
        localPrivacyOcrEnabled: false,
        chartIndicatorOrder: [],
        chartPinnedIndicatorCodes: [],
      },
    })

    await waitFor(() => expect(screen.queryByRole('dialog', { name: '正在解析备份' })).not.toBeInTheDocument())
    expect(screen.getByText('确认覆盖本地数据？')).toBeInTheDocument()
    expect(document.querySelector('.settings-layout')).toHaveAttribute('aria-busy', 'false')
  })

  it('shows the time-limited share panel only when cloud sync is configured and lets the owner create and revoke links', async () => {
    // Cloud not configured -> panel hidden
    const { unmount } = render(<SettingsPage />)
    expect(screen.queryByRole('button', { name: /限时分享/ })).not.toBeInTheDocument()
    unmount()

    // Cloud configured -> panel visible
    cloudState.enabled = true
    const createdShare = {
      id: 'share1234567890ab',
      label: '给主治医生',
      days: 3,
      createdAt: '2026-08-01T00:00:00.000Z',
      expiresAt: '2026-08-04T00:00:00.000Z',
      shareCode: 'cjsh1.share1234567890ab.SecretPart',
      shareUrl: 'https://sync.example/api/v1/app/#share=cjsh1.share1234567890ab.SecretPart',
    }
    vi.spyOn(cloudSync, 'listCloudShareLinks')
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{
        id: createdShare.id,
        label: createdShare.label,
        createdAt: createdShare.createdAt,
        expiresAt: createdShare.expiresAt,
        status: 'active',
      }])
    const createSpy = vi.spyOn(cloudSync, 'createCloudShareLink').mockResolvedValue(createdShare)
    const revokeSpy = vi.spyOn(cloudSync, 'revokeCloudShareLink').mockResolvedValue(undefined)

    render(<SettingsPage />)
    const shareToggle = screen.getByRole('button', { name: /限时分享/ })
    fireEvent.click(shareToggle)

    await waitFor(() => expect(cloudSync.listCloudShareLinks).toHaveBeenCalledTimes(1))
    fireEvent.click(screen.getByRole('button', { name: '3 天' }))
    fireEvent.change(screen.getByPlaceholderText(/复诊给主治医生查看/), { target: { value: '给主治医生' } })
    fireEvent.click(screen.getByRole('button', { name: /生成 3 天分享链接/ }))

    await waitFor(() => expect(createSpy).toHaveBeenCalledWith({ days: 3, label: '给主治医生' }))
    expect(screen.getByDisplayValue('https://sync.example/api/v1/app/#share=cjsh1.share1234567890ab.SecretPart')).toBeInTheDocument()

    const revokeButton = await screen.findByRole('button', { name: /撤销/ })
    fireEvent.click(revokeButton)
    await waitFor(() => expect(revokeSpy).toHaveBeenCalledWith('share1234567890ab'))
    expect(screen.getByText('已撤销')).toBeInTheDocument()
  })

  it('does not render a local MRI 3D model import card in settings', () => {
    render(<SettingsPage />)
    expect(screen.queryByRole('button', { name: /核磁 3D 模型/ })).not.toBeInTheDocument()
  })

  it('hides backup and restore when cloud sync is configured and shows it when not configured', () => {
    const { unmount } = render(<SettingsPage />)
    expect(screen.getByRole('button', { name: /备份与恢复/ })).toBeInTheDocument()
    unmount()

    cloudState.enabled = true
    vi.spyOn(Capacitor, 'getPlatform').mockReturnValue('android')
    vi.spyOn(cloudCredentials, 'getSecureCloudCredentials').mockResolvedValue(null)
    render(<SettingsPage />)
    expect(screen.queryByRole('button', { name: /备份与恢复/ })).not.toBeInTheDocument()
  })

  it('shows card-background progress with processed and total counts on the collapsed cloud sync card while syncing', () => {
    cloudState.enabled = true
    cloudState.runtime = {
      syncing: true,
      progress: {
        message: '正在缓存 DICOM 原图',
        detail: '已处理 102 / 8100 张 · 离线可用 102 张',
        count: { done: 102, total: 8100 },
      },
      error: null,
      lastResult: null,
    }
    vi.spyOn(Capacitor, 'getPlatform').mockReturnValue('android')
    vi.spyOn(cloudCredentials, 'getSecureCloudCredentials').mockResolvedValue(null)

    render(<SettingsPage />)

    const toggle = screen.getByRole('button', { name: /云同步/ })
    expect(toggle).toHaveAttribute('aria-expanded', 'false')
    const progressBar = screen.getByRole('progressbar', { name: '正在缓存 DICOM 原图' })
    expect(progressBar).toHaveAttribute('aria-valuenow', '102')
    expect(progressBar).toHaveAttribute('aria-valuemax', '8100')
    expect(progressBar).toHaveStyle({ width: '1%' })
    expect(screen.getByRole('status')).toHaveTextContent('102 / 8100')
    expect(screen.getByRole('status')).toHaveTextContent('1%')
  })

  it('shows processed count and indeterminate background bar when total is not yet known', () => {
    cloudState.enabled = true
    cloudState.runtime = {
      syncing: true,
      progress: {
        message: '正在合并到本机',
        detail: '已下载 400 条记录与附件索引（本批 200 条）',
        processed: 400,
      },
      error: null,
      lastResult: null,
    }
    vi.spyOn(Capacitor, 'getPlatform').mockReturnValue('android')
    vi.spyOn(cloudCredentials, 'getSecureCloudCredentials').mockResolvedValue(null)

    render(<SettingsPage />)

    const progressBar = screen.getByRole('progressbar', { name: '正在合并到本机' })
    expect(progressBar).toHaveClass('indeterminate')
    expect(screen.getByRole('status')).toHaveTextContent('400')
  })
})
