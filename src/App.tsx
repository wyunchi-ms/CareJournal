import { Activity, AlertTriangle, CalendarDays, ChartNoAxesCombined, ClipboardList, Cloud, FileText, ListTree, Receipt, Settings, Share2 } from 'lucide-react'
import { App as CapacitorApp } from '@capacitor/app'
import { Capacitor, registerPlugin, type PluginListenerHandle } from '@capacitor/core'
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { NavLink, Navigate, Route, Routes, useLocation, useNavigate, useNavigationType } from 'react-router-dom'
import { closeTopModal } from './components/modalStack'
import { useApp } from './store/AppContext'
import { CalendarPage } from './pages/CalendarPage'
import { ChemotherapyTemplatesPage } from './pages/ChemotherapyTemplatesPage'
import { ChartsPage } from './pages/ChartsPage'
import { ImportPage } from './pages/ImportPage'
import { RecordsPage } from './pages/RecordsPage'
import { ReimbursementPage } from './pages/ReimbursementPage'
import { SettingsPage } from './pages/SettingsPage'
import { TreatmentTimelinePage } from './pages/TreatmentTimelinePage'
import { PrivacyPage } from './pages/PrivacyPage'
import { addHarmonyEventListener, getHarmonyBridge, isHarmonyPlatform } from './platform/harmonyBridge'
import { LocaleSetup } from './components/LocaleSetup'
import {
  exitBrowserShareMode,
  getBrowserCloudProfile,
  isBrowserShareExpired,
  subscribeBrowserShareInvalidation,
} from './services/browserCloudProfile'
import { installMobileKeyboardTracking } from './utils/mobileKeyboard'
import { APP_VERSION_LABEL, APP_VERSION_SHORT } from './version'

const navItems = [
  { path: '/chemotherapy-templates', label: '方案', icon: ClipboardList },
  { path: '/records', label: '检查', icon: FileText },
  { path: '/timeline', label: '时间线', icon: ListTree },
  { path: '/calendar', label: '病程', icon: CalendarDays },
  { path: '/charts', label: '图表', icon: ChartNoAxesCombined },
  { path: '/reimbursement', label: '报销', icon: Receipt },
  { path: '/settings', label: '设置', icon: Settings },
]

const NativeStartup = registerPlugin<{ ready: () => Promise<void> }>('Startup')

type PageTransitionDirection = 'forward' | 'backward'

function navIndex(pathname: string) {
  if (pathname === '/import') return navItems.findIndex((item) => item.path === '/records')
  if (pathname === '/privacy') return navItems.findIndex((item) => item.path === '/settings')
  return navItems.findIndex((item) => item.path === pathname)
}

function routePathname(route: string) {
  return route.split(/[?#]/, 1)[0]
}

function formatShareExpiry(iso: string): string {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return iso
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

function Navigation({ onNavigate }: { onNavigate: (path: string) => void }) {
  const { preferences, readOnlyShare } = useApp()
  const location = useLocation()
  const activeIndex = Math.max(0, navIndex(location.pathname))
  const browserProfile = getBrowserCloudProfile()

  return (
    <nav className="app-nav" aria-label={preferences.locale.language === 'en' ? 'Main navigation' : preferences.locale.language === 'zh-TW' ? '主導覽' : '主导航'}>
      <div className="brand" title={`病程记 ${APP_VERSION_LABEL}`}>
        <span className="brand-mark"><Activity aria-hidden="true" /></span>
        <span><strong>病程记</strong><small>CareJournal · {APP_VERSION_SHORT}</small></span>
      </div>
      <div className="nav-items">
        <span className={`nav-selection nav-selection-${activeIndex}`} aria-hidden="true" />
        {navItems.map(({ path, label, icon: Icon }, index) => {
          const name = preferences.locale.language === 'en'
            ? ({ '/chemotherapy-templates': 'Plans', '/records': 'Reports', '/calendar': 'Journal', '/timeline': 'Timeline', '/charts': 'Charts', '/reimbursement': 'Claims', '/settings': 'Settings' } as Record<string, string>)[path]
            : preferences.locale.language === 'zh-TW'
              ? ({ '方案': '方案', '检查': '檢查', '病程': '病程', '时间线': '時間線', '图表': '圖表', '报销': '報銷', '设置': '設定' } as Record<string, string>)[label]
              : label
          return <NavLink key={path} to={path} onClick={() => onNavigate(path)} className={`nav-item${index === activeIndex ? ' active' : ''}`} aria-label={name}>
            <Icon aria-hidden="true" />
            <span>{name}</span>
          </NavLink>
        })}
      </div>
      {browserProfile && <NavLink to="/settings" onClick={() => onNavigate('/settings')} className="nav-workspace-chip" title={readOnlyShare ? `只读分享 · 有效期至 ${formatShareExpiry(readOnlyShare.expiresAt)}` : `${browserProfile.username} · ${browserProfile.endpoint}`}>
        {readOnlyShare ? <Share2 aria-hidden="true" /> : <Cloud aria-hidden="true" />}
        <span><strong>{readOnlyShare ? (readOnlyShare.label || '只读分享') : browserProfile.username}</strong><small>{readOnlyShare ? '限时访问' : '云端档案'}</small></span>
      </NavLink>}
    </nav>
  )
}

function OcrBackgroundStatus() {
  const { ocrQueueStats } = useApp()
  const location = useLocation()
  const active = ocrQueueStats.queued + ocrQueueStats.processing
  if (location.pathname === '/import' || (active === 0 && ocrQueueStats.failed === 0)) return null
  return (
    <NavLink to="/import" className={`background-ocr-status${ocrQueueStats.failed > 0 && active === 0 ? ' failed' : ''}`}>
      {active > 0 ? <span className="spinner" /> : <AlertTriangle />}
      <span><strong>{active > 0 ? `正在识别 · 剩余 ${active} 份` : `${ocrQueueStats.failed} 份识别失败`}</strong><small>{active > 0 ? `${ocrQueueStats.progress}% · 查看队列` : '查看并重试'}</small></span>
      {active > 0 && <progress max="100" value={ocrQueueStats.progress} />}
    </NavLink>
  )
}

export default function App({ lanSyncPanel, onStartupReady }: { lanSyncPanel?: ReactNode; onStartupReady?: () => void }) {
  const { ready, storageError, preferences, savePreferences, readOnlyShare } = useApp()
  const location = useLocation()
  const navigate = useNavigate()
  const navigationType = useNavigationType()
  const [pageTransition, setPageTransition] = useState<{ target: string; direction: PageTransitionDirection } | null>(null)
  const [shareInvalidReason, setShareInvalidReason] = useState<string | null>(() => (
    readOnlyShare && isBrowserShareExpired() ? '该分享链接已超过有效期，无法继续访问。' : null
  ))
  const [clearingExpiredShare, setClearingExpiredShare] = useState(false)
  const currentRoute = `${location.pathname}${location.search}${location.hash}`
  const currentRouteRef = useRef(currentRoute)
  const routeTrailRef = useRef<string[]>([])
  const navigatingBackRef = useRef(false)

  useEffect(() => {
    if (!readOnlyShare) return
    const checkExpiry = () => {
      if (isBrowserShareExpired()) {
        setShareInvalidReason('该分享链接已超过有效期，无法继续访问。')
      }
    }
    checkExpiry()
    const timer = window.setInterval(checkExpiry, 15_000)
    const unsubscribe = subscribeBrowserShareInvalidation((reason) => {
      setShareInvalidReason(reason || '该分享链接已过期或已被撤销。')
    })
    return () => {
      window.clearInterval(timer)
      unsubscribe()
    }
  }, [readOnlyShare])

  useEffect(() => {
    if (!ready && !storageError) return
    onStartupReady?.()
    if (isHarmonyPlatform()) {
      void getHarmonyBridge().appReady()
      return
    }
    if (Capacitor.isNativePlatform()) {
      void NativeStartup.ready().catch((error) => console.warn('Unable to dismiss native startup screen', error))
    }
  }, [ready, storageError, onStartupReady])

  useEffect(() => {
    document.documentElement.lang = preferences.locale.language
  }, [preferences.locale.language])

  useEffect(() => installMobileKeyboardTracking(), [])

  useEffect(() => {
    if (getBrowserCloudProfile() || import.meta.env.VITE_CAREJOURNAL_BROWSER === '1') return
    const preventContextMenu = (event: MouseEvent) => {
      const target = event.target instanceof Element ? event.target : null
      if (target?.closest('input, textarea, [contenteditable]:not([contenteditable="false"])')) return
      event.preventDefault()
    }
    document.addEventListener('contextmenu', preventContextMenu)
    return () => document.removeEventListener('contextmenu', preventContextMenu)
  }, [])

  useEffect(() => {
    if (currentRouteRef.current === currentRoute) return
    if (navigatingBackRef.current) {
      navigatingBackRef.current = false
    } else if (navigationType === 'PUSH') {
      routeTrailRef.current.push(currentRouteRef.current)
    } else if (navigationType === 'POP') {
      const previousIndex = routeTrailRef.current.lastIndexOf(currentRoute)
      if (previousIndex >= 0) routeTrailRef.current.splice(previousIndex)
      else routeTrailRef.current.push(currentRouteRef.current)
    }
    currentRouteRef.current = currentRoute
  }, [currentRoute, navigationType])

  useEffect(() => {
    if (!Capacitor.isNativePlatform() && !isHarmonyPlatform()) return

    let disposed = false
    let listener: PluginListenerHandle | undefined
    const handleBack = () => {
      if (closeTopModal()) return

      const previousRoute = routeTrailRef.current.pop()
      if (previousRoute) {
        const currentIndex = navIndex(routePathname(currentRouteRef.current))
        const previousIndex = navIndex(routePathname(previousRoute))
        setPageTransition(currentIndex >= 0 && previousIndex >= 0 && currentIndex !== previousIndex
          ? { target: routePathname(previousRoute), direction: previousIndex > currentIndex ? 'forward' : 'backward' }
          : null)
        navigatingBackRef.current = true
        navigate(previousRoute, { replace: true })
        return
      }
      if (isHarmonyPlatform()) void getHarmonyBridge().exitApp()
      else void CapacitorApp.exitApp()
    }
    if (isHarmonyPlatform()) {
      return addHarmonyEventListener((detail) => {
        if (detail.type === 'backPress') handleBack()
      })
    }
    void CapacitorApp.addListener('backButton', handleBack).then((handle) => {
      if (disposed) void handle.remove()
      else listener = handle
    })

    return () => {
      disposed = true
      void listener?.remove()
    }
  }, [navigate])

  function preparePageTransition(target: string) {
    const currentIndex = navIndex(location.pathname)
    const targetIndex = navIndex(target)
    if (currentIndex < 0 || targetIndex < 0 || currentIndex === targetIndex) {
      setPageTransition(null)
      return
    }
    setPageTransition({ target, direction: targetIndex > currentIndex ? 'forward' : 'backward' })
  }

  if (storageError) return (
    <div className="loading-screen storage-error-screen" role="alert">
      <AlertTriangle />
      <div><strong>无法打开本地病程库</strong><p>为保护已有数据，应用没有加载空白数据库：{storageError}</p></div>
      <button className="button primary" onClick={() => window.location.reload()}>重新打开</button>
    </div>
  )
  if (shareInvalidReason) return (
    <div className="loading-screen storage-error-screen share-expired-screen" role="alert">
      <AlertTriangle />
      <div>
        <strong>分享访问已结束</strong>
        <p>{shareInvalidReason}</p>
      </div>
      <button
        type="button"
        className="button primary"
        disabled={clearingExpiredShare}
        onClick={() => {
          setClearingExpiredShare(true)
          void exitBrowserShareMode()
        }}
      >
        {clearingExpiredShare ? '正在清除临时缓存…' : '清除缓存并退出'}
      </button>
    </div>
  )
  if (!ready) return <div className="startup-wait-screen" role="status" aria-label="正在读取本地病程记录"><p>放化疗只是一时<br />愿康复如期而至</p></div>
  if (!preferences.locale.setupCompleted && !readOnlyShare) return <LocaleSetup initialValue={preferences.locale} onComplete={async (locale) => savePreferences({ ...preferences, locale })} />
  return (
    <div className={`app-shell${readOnlyShare ? ' share-readonly-mode' : ''}`}>
      <a className="skip-link" href="#main-content">{preferences.locale.language === 'en' ? 'Skip to main content' : preferences.locale.language === 'zh-TW' ? '跳到主要內容' : '跳到主要内容'}</a>
      <Navigation onNavigate={preparePageTransition} />
      <main id="main-content" className="app-main">
        <div
          key={location.key}
          className={`page-transition${pageTransition?.target === location.pathname ? ` page-transition-${pageTransition.direction}` : ''}`}
          onAnimationEnd={(event) => {
            if (event.target === event.currentTarget && pageTransition?.target === location.pathname) setPageTransition(null)
          }}
        >
          <Routes location={location}>
            <Route path="/calendar" element={<CalendarPage />} />
            <Route path="/timeline" element={<TreatmentTimelinePage />} />
            <Route path="/chemotherapy-templates" element={<ChemotherapyTemplatesPage />} />
            <Route path="/records" element={<RecordsPage />} />
            <Route path="/import" element={readOnlyShare ? <Navigate to="/records" replace /> : <ImportPage />} />
            <Route path="/reimbursement" element={<ReimbursementPage />} />
            <Route path="/charts" element={<ChartsPage />} />
            <Route path="/settings" element={<SettingsPage lanSyncManagedGlobally={Boolean(lanSyncPanel || getBrowserCloudProfile())} />} />
            <Route path="/privacy" element={<PrivacyPage />} />
            <Route path="*" element={<Navigate to="/calendar" replace />} />
          </Routes>
        </div>
        {lanSyncPanel && !readOnlyShare && <div className={`global-lan-panel${location.pathname === '/settings' && !preferences.cloudSyncEnabled ? '' : ' hidden'}`}>
          {lanSyncPanel}
        </div>}
      </main>
      {!readOnlyShare && <OcrBackgroundStatus />}
    </div>
  )
}
