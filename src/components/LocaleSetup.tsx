import { Activity, Check, Globe2, Languages } from 'lucide-react'
import { useEffect, useState } from 'react'
import { APP_LANGUAGES, APP_REGIONS, localeText, regionLabel } from '../services/localization'
import type { AppRegion, LocalePreferences } from '../types'
import { ChoicePicker } from './ChoicePicker'

interface LocaleFieldsProps {
  value: LocalePreferences
  onChange: (value: LocalePreferences) => void
}

export function LocaleFields({ value, onChange }: LocaleFieldsProps) {
  const text = localeText[value.language]
  return <div className="locale-fields">
    <fieldset>
      <legend><Languages aria-hidden="true" />{text.language}</legend>
      <div className="locale-choice-grid language-grid">
        {APP_LANGUAGES.map((language) => <button
          key={language.value}
          type="button"
          className={value.language === language.value ? 'selected' : ''}
          aria-pressed={value.language === language.value}
          onClick={() => onChange({ ...value, language: language.value })}
        ><span>{language.nativeLabel}</span>{value.language === language.value && <Check aria-hidden="true" />}</button>)}
      </div>
    </fieldset>
    <div className="locale-region-field">
      <ChoicePicker
        label={text.region}
        icon={<Globe2 aria-hidden="true" />}
        options={APP_REGIONS.map((region) => ({ value: region.value, label: region.labels[value.language] }))}
        value={value.region}
        onChange={(nextRegion) => onChange({ ...value, region: nextRegion as AppRegion })}
        orderByRecent={false}
      />
    </div>
  </div>
}

export function LocaleSetup({ initialValue, onComplete }: { initialValue: LocalePreferences; onComplete: (value: LocalePreferences) => Promise<void> }) {
  const [value, setValue] = useState(initialValue)
  const [saving, setSaving] = useState(false)
  const text = localeText[value.language]

  useEffect(() => {
    document.documentElement.lang = value.language
  }, [value.language])

  return <main className="locale-setup-screen">
    <section className="locale-setup-card" aria-labelledby="locale-setup-title">
      <div className="locale-setup-brand"><span><Activity aria-hidden="true" /></span><strong>CareJournal</strong></div>
      <header><h1 id="locale-setup-title">{text.welcome}</h1><p>{text.intro}</p></header>
      <LocaleFields value={value} onChange={setValue} />
      <button className="button primary locale-continue" disabled={saving} onClick={async () => {
        setSaving(true)
        try { await onComplete({ ...value, setupCompleted: true }) } finally { setSaving(false) }
      }}>{saving ? '…' : text.continue}</button>
      <small>{regionLabel(value.region, value.language)} · {APP_LANGUAGES.find((item) => item.value === value.language)?.nativeLabel}</small>
    </section>
  </main>
}
