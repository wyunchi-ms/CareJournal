import { Activity, AlertTriangle, Cloud, Database, LogIn, Share2 } from 'lucide-react'
import { useCallback, useEffect, useState, type FormEvent, type ReactNode } from 'react'
import {
  browserProfiles,
  clearActiveShareSession,
  normalizeBrowserProfile,
  openBrowserProfile,
  openBrowserShareProfile,
  parseShareLinkFromLocation,
  readActiveShareSession,
  redeemBrowserShare,
  rememberBrowserProfile,
  verifyBrowserCloud,
  type BrowserCloudProfile,
} from '../services/browserCloudProfile'
import { clearRememberedBrowserLogin, readRememberedBrowserProfile, saveRememberedBrowserLogin } from '../services/rememberedBrowserLogin'
import { APP_VERSION_LABEL } from '../version'
import { BrowserStartupSplash } from './BrowserStartupSplash'

export function BrowserWorkspaceGate({ children }: { children: (onStartupReady: () => void) => ReactNode }) {
  const [profiles] = useState(browserProfiles)
  const [endpoint, setEndpoint] = useState(() => profiles[0]?.endpoint ?? window.location.origin)
  const [username, setUsername] = useState(() => profiles[0]?.username ?? '')
  const [password, setPassword] = useState('')
  const [remember, setRemember] = useState(false)
  const [restoring, setRestoring] = useState(true)
  const [opened, setOpened] = useState(false)
  const [startupVisible, setStartupVisible] = useState(true)
  const [appReady, setAppReady] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [shareError, setShareError] = useState('')
  const markAppReady = useCallback(() => setAppReady(true), [])

  useEffect(() => {
    let active = true
    void (async () => {
      let fromUrl: ReturnType<typeof parseShareLinkFromLocation>
      try {
        fromUrl = parseShareLinkFromLocation(window.location)
      } catch (reason) {
        clearActiveShareSession()
        window.history.replaceState(null, '', window.location.pathname)
        if (active) {
          setShareError(reason instanceof Error ? reason.message : '分享链接中的服务器地址无效')
        }
        return
      }
      const fromSession = !fromUrl ? readActiveShareSession() : undefined
      const candidate = fromUrl ?? (fromSession ? { endpoint: fromSession.endpoint, shareCode: fromSession.shareCode } : undefined)

      if (candidate) {
        try {
          const redeemed = await redeemBrowserShare(candidate.endpoint, candidate.shareCode)
          if (!active) return
          await openBrowserShareProfile(candidate.endpoint, candidate.shareCode, redeemed)
          if (!active) return
          const targetRoute = fromUrl?.targetRoute && fromUrl.targetRoute !== '/' ? fromUrl.targetRoute : '/records'
          if (fromUrl || window.location.search.includes('share=') || window.location.hash.includes('share=')) {
            window.history.replaceState(null, '', `${window.location.pathname}#${targetRoute}`)
          } else if (!window.location.hash) {
            window.history.replaceState(null, '', '#/records')
          }
          setOpened(true)
          return
        } catch (reason) {
          clearActiveShareSession()
          if (fromUrl) {
            window.history.replaceState(null, '', window.location.pathname)
          }
          if (active) {
            setShareError(reason instanceof Error ? reason.message : '此分享链接已过期或无效')
          }
          return
        }
      }

      const profile = await readRememberedBrowserProfile().catch(() => undefined)
      if (!active || !profile) return
      await openBrowserProfile(profile, undefined, true)
      if (active) setOpened(true)
    })().catch(() => undefined).finally(() => {
      if (active) setRestoring(false)
    })
    return () => { active = false }
  }, [])

  async function connect(profile: BrowserCloudProfile, offline = false) {
    setBusy(true)
    setError('')
    try {
      const normalized = normalizeBrowserProfile(profile)
      const session = offline ? undefined : await verifyBrowserCloud(normalized, password)
      if (!offline) {
        if (remember) await saveRememberedBrowserLogin(normalized, password)
        else await clearRememberedBrowserLogin()
        rememberBrowserProfile(normalized)
      }
      await openBrowserProfile(normalized, session, !offline && remember)
      if (!window.location.hash && !offline) window.history.replaceState(null, '', '#/records')
      setPassword('')
      setOpened(true)
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : '无法打开档案')
    } finally {
      setBusy(false)
    }
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!busy) void connect({ endpoint, username })
  }

  return <>
    {startupVisible && <BrowserStartupSplash ready={!restoring && (!opened || appReady)} onFinish={() => setStartupVisible(false)} />}
    <div className="browser-workspace-content" inert={startupVisible}>{renderWorkspace()}</div>
  </>

  function renderWorkspace() {
    if (opened) return children(markAppReady)
    if (restoring) return null
    return shareError ? renderShareError() : renderLogin()
  }

  function renderShareError() {
    return <main className="browser-entry">
      <div className="browser-entry-intro">
        <div className="brand"><span className="brand-mark"><Activity aria-hidden="true" /></span><span><strong>病程记</strong><small>CareJournal · {APP_VERSION_LABEL}</small></span></div>
        <h1>分享链接无法访问</h1>
        <p>该链接已超过设定的访问期限，或已被分享者提前撤销。</p>
      </div>
      <section className="card browser-entry-card" aria-labelledby="share-error-title">
        <div className="section-heading"><h2 id="share-error-title"><Share2 aria-hidden="true" />只读分享校验未通过</h2></div>
        <p className="connection-status failed" role="alert"><AlertTriangle aria-hidden="true" />{shareError}</p>
        <p className="muted-text">如需继续查看，请联系分享者生成新的限时分享链接。</p>
        <div className="form-actions">
          <button type="button" className="button secondary" onClick={() => setShareError('')}>使用个人账号登录</button>
        </div>
      </section>
    </main>
  }

  function renderLogin() {
    return <main className="browser-entry">
      <div className="browser-entry-intro">
        <div className="brand"><span className="brand-mark"><Activity aria-hidden="true" /></span><span><strong>病程记</strong><small>CareJournal · {APP_VERSION_LABEL}</small></span></div>
        <h1>打开你的病程档案</h1>
        <p>连接个人服务器，在浏览器中查看和同步病程记录。</p>
        <p className="browser-entry-privacy"><Database aria-hidden="true" /><span>数据按账号隔离缓存，请勿在公用电脑记住登录。</span></p>
      </div>
      <section className="card browser-entry-card" aria-labelledby="browser-connect-title">
        <div className="section-heading"><h2 id="browser-connect-title"><Cloud aria-hidden="true" />连接个人服务器</h2></div>
        <form className="settings-form-grid browser-connect-form" onSubmit={submit}>
          <label>服务器地址<input type="url" required autoCapitalize="none" autoCorrect="off" value={endpoint} onChange={(event) => setEndpoint(event.target.value)} disabled={busy} /></label>
          <label>用户名<input required autoCapitalize="none" autoCorrect="off" autoComplete="username" value={username} onChange={(event) => setUsername(event.target.value)} disabled={busy} /></label>
          <label>密码<input type="password" required autoComplete="current-password" value={password} onChange={(event) => setPassword(event.target.value)} disabled={busy} /></label>
          <label className="browser-remember-login"><input type="checkbox" checked={remember} onChange={(event) => setRemember(event.target.checked)} disabled={busy} />在此浏览器记住登录</label>
          <button className="button primary browser-submit-button" disabled={busy} type="submit"><LogIn aria-hidden="true" />{busy ? '正在打开档案…' : '验证并打开'}</button>
        </form>
        {error && <p className="connection-status failed" role="alert">{error}</p>}
        {profiles.length > 0 && <section className="browser-cached-profiles" aria-labelledby="browser-local-title">
          <h3 id="browser-local-title">继续查看浏览器里的档案</h3>
          {profiles.map((profile) => <button key={JSON.stringify(profile)} className="button secondary browser-profile-button" type="button" disabled={busy} onClick={() => void connect(profile, true)}>
            <Database aria-hidden="true" /><span><strong>{profile.username}</strong><small>{profile.endpoint}</small></span><span>离线打开</span>
          </button>)}
        </section>}
      </section>
    </main>
  }
}
