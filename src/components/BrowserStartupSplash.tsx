import { useState } from 'react'
import appIcon from '../../src-tauri/icons/128x128.png'

export function BrowserStartupSplash({ ready, onFinish }: { ready: boolean; onFinish: () => void }) {
  const [introFinished, setIntroFinished] = useState(false)
  const exiting = ready && introFinished

  return <div
    className={`browser-startup-splash${exiting ? ' browser-startup-splash-exiting' : ''}`}
    role="status"
    aria-label="正在打开病程记"
    onAnimationEnd={(event) => {
      if (exiting && event.target === event.currentTarget) onFinish()
    }}
  >
    <div className="browser-startup-brand">
      <img src={appIcon} alt="" width={88} height={88} />
      <p onAnimationEnd={() => setIntroFinished(true)}>放化疗只是一时<br />愿康复如期而至</p>
    </div>
  </div>
}
