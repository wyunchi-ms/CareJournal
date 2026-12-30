import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { HashRouter } from 'react-router-dom'
import { AppProvider } from './store/AppContext'
import App from './App'
import './styles.css'
import { LanSyncPanel } from './components/LanSyncPanel'
import { BrowserWorkspaceGate } from './components/BrowserWorkspaceGate'

const browserBuild = import.meta.env.VITE_CAREJOURNAL_BROWSER === '1'
const renderApp = (onStartupReady?: () => void) => <HashRouter>
  <AppProvider>
    <App lanSyncPanel={browserBuild ? undefined : <LanSyncPanel />} onStartupReady={onStartupReady} />
  </AppProvider>
</HashRouter>

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    {browserBuild ? <BrowserWorkspaceGate>{renderApp}</BrowserWorkspaceGate> : renderApp()}
  </StrictMode>,
)

if (browserBuild && 'serviceWorker' in navigator) {
  void navigator.serviceWorker
    .register('./sw.js', { updateViaCache: 'none' })
    .then((registration) => registration.update().catch(() => undefined))
    .catch(() => undefined)
}
