import { addMonths, eachDayOfInterval, endOfMonth, endOfWeek, format, isSameDay, isSameMonth, parseISO, startOfMonth, startOfWeek, subMonths } from 'date-fns'
import { zhCN } from 'date-fns/locale'
import { CalendarDays, ChevronLeft, ChevronRight, Filter, Plus, Trash2 } from 'lucide-react'
import { Fragment, useMemo, useRef, useState, type MouseEvent, type TouchEvent } from 'react'
import { useLocation, useSearchParams } from 'react-router-dom'
import { ChoicePicker, type ChoiceOption } from '../components/ChoicePicker'
import { ConfirmSheet } from '../components/ConfirmSheet'
import { HistoryCombobox } from '../components/HistoryCombobox'
import { DetailEditButton, Modal } from '../components/Modal'
import { RecordDetailModal, buildMriExams } from '../components/RecordDetailModal'
import { SwipeableListItem } from '../components/SwipeableListItem'
import { formatBodyMeasurements, selectCalendarEventLabels } from '../services/calendarEvents'
import { buildTreatmentCourseEvents, getChemotherapyDayMedications, getChemotherapyTemplateDayPlans, summarizeChemotherapyMedications } from '../services/chemotherapy'
import { useApp } from '../store/AppContext'
import { CHEMOTHERAPY_DOSE_UNITS, EVENT_TYPES, MEDICATION_ADMINISTRATION_ROUTES, TREATMENT_PLAN_TYPES, newId, type BodyMeasurements, type ChemotherapyMedication, type EventType, type ExamRecord, type TreatmentEvent, type TreatmentPlanType } from '../types'

const todayString = () => format(new Date(), 'yyyy-MM-dd')
const calendarMonth = (value: string | null) => value && /^\d{4}-(0[1-9]|1[0-2])$/.test(value)
  ? startOfMonth(parseISO(`${value}-01`))
  : startOfMonth(new Date())
const calendarDate = (value: string | null) => value && /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/.test(value)
  ? value
  : todayString()

const eventTypeOptions: ChoiceOption[] = Object.entries(EVENT_TYPES).map(([value, type]) => ({ value, label: type.label, color: type.color }))
const treatmentPlanTypesByEvent: Partial<Record<EventType, TreatmentPlanType[]>> = {
  chemotherapy: ['chemotherapy'],
  radiotherapy: ['radiotherapy'],
  maintenance: ['maintenance'],
  targeted: ['targeted'],
  immunotherapy: ['immunotherapy'],
  medication: ['maintenance', 'supportive'],
}
type MonthTransition = 'next' | 'previous'

function optionalNumber(value: string, decimals?: number) {
  if (value.trim() === '') return undefined
  const number = Number(value)
  return decimals === undefined ? number : Number(number.toFixed(decimals))
}

export function EventDetails({ event }: { event: TreatmentEvent }) {
  const medication = event.medicationItems?.length ? summarizeChemotherapyMedications(event.medicationItems) : event
  const fields: [string, string | number | undefined][] = [
    ['事件类型', EVENT_TYPES[event.type].label],
    [event.type === 'bodyMeasurement' ? '记录日期' : '日期', event.startDate === event.endDate ? event.startDate : `${event.startDate} 至 ${event.endDate}`],
    ['医院', event.hospital],
    ['科室', event.department],
    ['医生', event.doctor],
    ['治疗方案', event.regimen],
    ['放疗部位', event.radiotherapySite],
    ['单次剂量', event.radiotherapyDoseGy && `${event.radiotherapyDoseGy} Gy`],
    ['本次用药', [medication.medications, medication.dosage].filter(Boolean).join('\n')],
    [event.type === 'radiotherapy' ? '疗程编号' : '周期编号', event.cycleNumber],
    ['Day 1', event.cycleDayOne],
    ['身体指标', event.type === 'bodyMeasurement' ? formatBodyMeasurements(event) : undefined],
    ['治疗反应', event.treatmentReaction],
    ['备注', event.notes],
    ['标签', event.tags.join('、')],
  ]

  return <div className="event-details">
    <dl>{fields.filter(([, value]) => value !== undefined && value !== '').map(([label, value]) => <Fragment key={label}>
      <dt>{label}</dt><dd>{value}</dd>
    </Fragment>)}</dl>
  </div>
}

export function EventForm({ initialDate, event, hospitalHistory, departmentHistory, onSaved, onDeleted }: { initialDate: string; event?: TreatmentEvent; hospitalHistory: string[]; departmentHistory: string[]; onSaved: () => void; onDeleted: () => void }) {
  const { chemotherapyTemplates: treatmentTemplates = [], saveEvent, saveEvents, deleteEvent } = useApp()
  const initialTemplates = treatmentTemplates.filter((template) => (template.templateType ?? 'chemotherapy') === (event?.type ?? 'chemotherapy'))
  const [creationMode, setCreationMode] = useState<'single' | 'template'>(() => !event && initialTemplates.length ? 'template' : 'single')
  const [selectedTemplateId, setSelectedTemplateId] = useState(initialTemplates[0]?.id ?? '')
  const [templateSchedule, setTemplateSchedule] = useState(() => ({
    firstDayOne: initialDate,
    firstCycleNumber: '1',
    cycleCount: '1',
  }))
  const [form, setForm] = useState(() => ({
    type: event?.type ?? 'chemotherapy' as EventType,
    title: event?.title ?? '',
    startDate: event?.startDate ?? initialDate,
    endDate: event?.endDate ?? initialDate,
    hospital: event?.hospital ?? '',
    department: event?.department ?? '',
    regimen: event?.regimen ?? '',
    radiotherapySite: event?.radiotherapySite ?? '',
    radiotherapyDoseGy: event?.radiotherapyDoseGy ?? '',
    cycleNumber: event?.cycleNumber?.toString() ?? '',
    cycleDayOne: event?.cycleDayOne ?? initialDate,
    heightCm: event?.bodyMeasurements?.heightCm?.toString() ?? '',
    weightKg: event?.bodyMeasurements?.weightKg?.toFixed(2) ?? '',
    temperatureC: event?.bodyMeasurements?.temperatureC?.toString() ?? '',
    systolicBp: event?.bodyMeasurements?.systolicBp?.toString() ?? '',
    diastolicBp: event?.bodyMeasurements?.diastolicBp?.toString() ?? '',
    heartRateBpm: event?.bodyMeasurements?.heartRateBpm?.toString() ?? '',
    oxygenSaturationPercent: event?.bodyMeasurements?.oxygenSaturationPercent?.toString() ?? '',
    treatmentReaction: event?.treatmentReaction ?? '',
    notes: event?.notes ?? '',
  }))
  const [medicationItems, setMedicationItems] = useState<ChemotherapyMedication[]>(() => event?.medicationItems?.length
    ? event.medicationItems.map((item) => ({ ...item }))
    : event?.medications || event?.dosage
      ? [{ id: newId(), name: event.medications ?? '', notes: event.dosage ?? '' }]
      : [{ id: newId(), name: '', dose: '', unit: '', administration: '', notes: '' }])
  const [error, setError] = useState('')
  const [deleteConfirming, setDeleteConfirming] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const [deleteError, setDeleteError] = useState('')
  const set = (key: keyof typeof form, value: string) => setForm((current) => ({ ...current, [key]: value }))
  const selectedTemplate = treatmentTemplates.find((template) => template.id === selectedTemplateId)
  const compatiblePlanTypes = treatmentPlanTypesByEvent[form.type] ?? []
  const compatibleTemplates = treatmentTemplates.filter((template) => compatiblePlanTypes.includes(template.templateType ?? 'chemotherapy'))
  const isTemplateCreation = !event && compatibleTemplates.length > 0 && creationMode === 'template'
  const regimenOptions = compatibleTemplates.map((template) => template.regimen?.trim() || template.name)
  const regimenDescriptions = Object.fromEntries(compatibleTemplates.map((template) => {
    const templateType = TREATMENT_PLAN_TYPES[template.templateType ?? 'chemotherapy']
    const value = template.regimen?.trim() || template.name
    const templateName = template.regimen?.trim() && template.regimen.trim() !== template.name ? `${template.name} · ` : ''
    return [value, `${templateName}${templateType.label} · ${template.cycleLengthDays} 天一周期`]
  }))
  const isTreatmentEvent = compatiblePlanTypes.length > 0
  const treatmentUsesMedication = compatiblePlanTypes.some((type) => TREATMENT_PLAN_TYPES[type].usesMedication)
  const isRadiotherapy = form.type === 'radiotherapy'
  const isBodyMeasurement = form.type === 'bodyMeasurement'
  const isTreatmentDiary = form.type === 'treatmentDiary'

  function selectTemplate(id: string) {
    setSelectedTemplateId(id)
  }

  function initializeFromTemplate(templateId: string) {
    const template = compatibleTemplates.find((item) => item.id === templateId)
    if (!template) return
    const firstDay = getChemotherapyTemplateDayPlans(template)[0]
    setSelectedTemplateId(template.id)
    setForm((current) => ({
      ...current,
      title: current.title || `${template.name}${firstDay ? ` D${firstDay.day}` : ''}`,
      regimen: template.regimen?.trim() || template.name,
      hospital: current.hospital || template.hospital || '',
      department: current.department || template.department || '',
      radiotherapySite: firstDay?.radiotherapySite ?? '',
      radiotherapyDoseGy: firstDay?.radiotherapyDoseGy ?? '',
      cycleNumber: current.cycleNumber || '1',
      cycleDayOne: current.cycleDayOne || current.startDate,
    }))
    const templateMedications = firstDay ? getChemotherapyDayMedications(firstDay) : []
    setMedicationItems(templateMedications.length
      ? templateMedications.map((item) => ({ ...item, id: newId() }))
      : [{ id: newId(), name: '', dose: '', unit: '', administration: '', notes: '' }])
  }

  function changeEventType(type: EventType) {
    const planTypes = treatmentPlanTypesByEvent[type] ?? []
    const firstTemplate = treatmentTemplates.find((template) => planTypes.includes(template.templateType ?? 'chemotherapy'))
    set('type', type)
    setSelectedTemplateId(firstTemplate?.id ?? '')
    setCreationMode(!event && firstTemplate ? 'template' : 'single')
  }

  function updateMedication(id: string, changes: Partial<ChemotherapyMedication>) {
    setMedicationItems((current) => current.map((item) => item.id === id ? { ...item, ...changes } : item))
  }

  async function submit(e: React.FormEvent) {
    e.preventDefault()
    if (isTemplateCreation) {
      if (!selectedTemplate) return setError('请选择治疗方案')
      const cycleCount = Number(templateSchedule.cycleCount)
      const firstCycleNumber = Number(templateSchedule.firstCycleNumber)
      if (!Number.isInteger(cycleCount) || cycleCount < 1) return setError('周期数必须是大于 0 的整数')
      if (!Number.isInteger(firstCycleNumber) || firstCycleNumber < 1) return setError('起始周期编号必须是大于 0 的整数')
      await saveEvents(buildTreatmentCourseEvents(selectedTemplate, {
        firstDayOne: templateSchedule.firstDayOne,
        cycleCount,
        firstCycleNumber,
      }))
      onSaved()
      return
    }
    const title = isBodyMeasurement ? form.title.trim() || '身体记录' : form.title.trim()
    if (!title) return setError(isTreatmentDiary ? '请输入治疗阶段或日记标题' : '请输入事件标题')
    const endDate = isBodyMeasurement ? form.startDate : form.endDate
    if (endDate < form.startDate) return setError('结束日期不能早于开始日期')
    const bodyMeasurements: BodyMeasurements | undefined = isBodyMeasurement ? {
      heightCm: optionalNumber(form.heightCm),
      weightKg: optionalNumber(form.weightKg, 2),
      temperatureC: optionalNumber(form.temperatureC),
      systolicBp: optionalNumber(form.systolicBp),
      diastolicBp: optionalNumber(form.diastolicBp),
      heartRateBpm: optionalNumber(form.heartRateBpm),
      oxygenSaturationPercent: optionalNumber(form.oxygenSaturationPercent),
    } : undefined
    if (isBodyMeasurement && !Object.values(bodyMeasurements ?? {}).some((value) => value !== undefined)) return setError('请至少填写一项身体指标')
    if (isBodyMeasurement && ((bodyMeasurements?.systolicBp === undefined) !== (bodyMeasurements?.diastolicBp === undefined))) return setError('请同时填写收缩压和舒张压')
    if (isTreatmentDiary && !form.treatmentReaction.trim()) return setError('请记录这一阶段的治疗反应')
    if (isRadiotherapy && !form.radiotherapySite.trim()) return setError('请填写本次放疗部位')
    if (isRadiotherapy && (!Number.isFinite(Number(form.radiotherapyDoseGy)) || Number(form.radiotherapyDoseGy) <= 0)) return setError('请填写有效的本次放疗剂量（Gy）')
    if (treatmentUsesMedication && !medicationItems.some((item) => item.name.trim())) return setError('请至少填写一种本次用药')
    const now = new Date().toISOString()
    const normalizedMedications = treatmentUsesMedication
      ? medicationItems.filter((item) => item.name.trim()).map((item) => ({
        ...item,
        name: item.name.trim(),
        dose: item.dose?.trim() || undefined,
        unit: item.unit?.trim() || undefined,
        administration: item.administration?.trim() || undefined,
        notes: item.notes?.trim() || undefined,
      }))
      : []
    const medicationSummary = summarizeChemotherapyMedications(normalizedMedications)
    const updatedEvent: TreatmentEvent = {
      id: event?.id ?? newId(),
      type: form.type,
      title,
      startDate: form.startDate,
      endDate,
      allDay: true,
      hospital: form.hospital.trim() || undefined,
      department: form.department.trim() || undefined,
      regimen: form.regimen.trim() || undefined,
      medications: treatmentUsesMedication ? medicationSummary.medications || undefined : undefined,
      dosage: treatmentUsesMedication ? medicationSummary.dosage || undefined : undefined,
      medicationItems: treatmentUsesMedication ? normalizedMedications : undefined,
      radiotherapySite: isRadiotherapy ? form.radiotherapySite.trim() || undefined : undefined,
      radiotherapyDoseGy: isRadiotherapy ? form.radiotherapyDoseGy.trim() || undefined : undefined,
      cycleNumber: isTreatmentEvent && form.cycleNumber ? Number(form.cycleNumber) : undefined,
      cycleDayOne: isTreatmentEvent ? form.cycleDayOne : undefined,
      chemotherapyTemplateId: isTreatmentEvent ? event?.chemotherapyTemplateId ?? selectedTemplate?.id : undefined,
      chemotherapyCourseId: isTreatmentEvent ? event?.chemotherapyCourseId : undefined,
      chemotherapyCycleId: isTreatmentEvent ? event?.chemotherapyCycleId : undefined,
      administrationDay: isTreatmentEvent ? event?.administrationDay : undefined,
      plannedStartDate: isTreatmentEvent ? event?.plannedStartDate : undefined,
      bodyMeasurements,
      treatmentReaction: isTreatmentDiary ? form.treatmentReaction.trim() : undefined,
      notes: form.notes.trim() || undefined,
      tags: event?.tags ?? [],
      linkedRecordIds: event?.linkedRecordIds ?? [],
      createdAt: event?.createdAt ?? now,
      updatedAt: now,
    }
    await saveEvent(updatedEvent)
    onSaved()
  }

  async function confirmDeleteEvent() {
    if (!event) return
    setDeleting(true)
    setDeleteError('')
    try {
      await deleteEvent(event.id)
      onDeleted()
    } catch (error) {
      setDeleteError(error instanceof Error ? error.message : '删除失败，请重试')
      setDeleting(false)
    }
  }

  return (
    <>
      <form className="form-grid event-form" onSubmit={submit}>
      <ChoicePicker label="事件类型" options={eventTypeOptions} value={form.type} onChange={(value) => changeEventType(value as EventType)} />
      {!event && isTreatmentEvent && compatibleTemplates.length > 0 && <div className="inline-choice-field">
        <span className="choice-picker-label">创建方式</span>
        <div className="segmented inline-segmented" role="radiogroup" aria-label="创建方式">
          <button type="button" role="radio" aria-checked={creationMode === 'template'} className={creationMode === 'template' ? 'active' : ''} onClick={() => setCreationMode('template')}>按方案创建</button>
          <button type="button" role="radio" aria-checked={creationMode === 'single'} className={creationMode === 'single' ? 'active' : ''} onClick={() => setCreationMode('single')}>单次记录</button>
        </div>
      </div>}
      {isTemplateCreation ? <>
        <ChoicePicker label="治疗方案" options={compatibleTemplates.map((template) => ({ value: template.id, label: template.name, description: `${TREATMENT_PLAN_TYPES[template.templateType ?? 'chemotherapy'].label} · ${template.cycleLengthDays} 天 · ${getChemotherapyTemplateDayPlans(template).map((plan) => `D${plan.day}`).join('、')}` }))} value={selectedTemplateId} onChange={(value) => selectTemplate(value as string)} />
        <label>首周期 Day 1<input type="date" value={templateSchedule.firstDayOne} onChange={(e) => setTemplateSchedule((current) => ({ ...current, firstDayOne: e.target.value }))} /></label>
        <label>起始周期编号<input type="number" min="1" value={templateSchedule.firstCycleNumber} onChange={(e) => setTemplateSchedule((current) => ({ ...current, firstCycleNumber: e.target.value }))} /></label>
        <label>创建周期数<input type="number" min="1" value={templateSchedule.cycleCount} onChange={(e) => setTemplateSchedule((current) => ({ ...current, cycleCount: e.target.value }))} /></label>
      </> : <>
        {!isBodyMeasurement && <label>{isTreatmentDiary ? '治疗阶段 / 标题' : '标题'}<input value={form.title} onChange={(e) => set('title', e.target.value)} placeholder={isTreatmentDiary ? '例如：化疗后第 1 周' : '例如：第 3 周期化疗'} /></label>}
        {isBodyMeasurement ? <label>记录日期<input type="date" value={form.startDate} onChange={(e) => set('startDate', e.target.value)} /></label>
          : <div className="event-date-range" role="group" aria-label="事件日期">
            <input type="date" aria-label="开始日期" value={form.startDate} onChange={(e) => set('startDate', e.target.value)} />
            <span aria-hidden="true">至</span>
            <input type="date" aria-label="结束日期" value={form.endDate} min={form.startDate} onChange={(e) => set('endDate', e.target.value)} />
          </div>}
        {!isBodyMeasurement && !isTreatmentDiary && <HistoryCombobox label="医院" value={form.hospital} onChange={(value) => set('hospital', value)} options={hospitalHistory} placeholder="输入或选择历史医院" />}
        {!isBodyMeasurement && !isTreatmentDiary && <HistoryCombobox label="科室" value={form.department} onChange={(value) => set('department', value)} options={departmentHistory} placeholder="输入或选择历史科室" />}
        {isTreatmentEvent && <>
          <HistoryCombobox
            label="治疗方案"
            historyKey="treatment-regimen"
            restrictToOptions
            value={form.regimen}
            onChange={(value) => {
              set('regimen', value)
              const template = compatibleTemplates.find((item) => (item.regimen?.trim() || item.name) === value)
              if (template) initializeFromTemplate(template.id)
            }}
            options={regimenOptions}
            placeholder={regimenOptions.length ? '输入或选择方案模板' : '输入方案名称'}
            suggestionsHeading="方案模板"
            suggestionsLabel="治疗方案模板"
            optionDescriptions={regimenDescriptions}
          />
        </>}
        {isRadiotherapy && <fieldset className="treatment-event-fields full-width">
          <legend>本次放疗</legend>
          <div className="radiotherapy-day-fields">
            <label>放疗部位<input value={form.radiotherapySite} onChange={(e) => set('radiotherapySite', e.target.value)} /></label>
            <label>单次剂量<span className="dose-with-fixed-unit"><input value={form.radiotherapyDoseGy} onChange={(e) => set('radiotherapyDoseGy', e.target.value)} inputMode="decimal" placeholder="如 2" /><span aria-hidden="true">Gy</span></span></label>
          </div>
        </fieldset>}
        {treatmentUsesMedication && <fieldset className="treatment-event-fields full-width">
          <legend>本次用药</legend>
          <div className="medication-table event-medication-table" role="table" aria-label="本次用药">
            <div className="medication-table-body" role="rowgroup">
              {medicationItems.map((item, index) => <div className="medication-row expanded" role="row" key={item.id}>
                <label role="cell"><span className="medication-field-label">药物名称</span><input aria-label={`第${index + 1}种药物名称`} value={item.name} onChange={(e) => updateMedication(item.id, { name: e.target.value })} /></label>
                <div className="medication-dose-field" role="cell">
                  <span className="medication-field-label">剂量</span>
                  <input aria-label={`第${index + 1}种药物剂量`} value={item.dose ?? ''} onChange={(e) => updateMedication(item.id, { dose: e.target.value })} inputMode="decimal" />
                  <div className="medication-unit-picker"><ChoicePicker compact label={`第${index + 1}种药物单位`} historyKey="medication-unit" value={item.unit ?? ''} onChange={(value) => updateMedication(item.id, { unit: String(value) })} options={CHEMOTHERAPY_DOSE_UNITS.map((unit) => ({ value: unit.value, label: unit.label }))} placeholder="选择单位" allLabel="清除单位" /></div>
                </div>
                <div className="medication-optional-field" role="cell"><span className="medication-field-label">给药途径</span><ChoicePicker compact label={`第${index + 1}种药物给药途径`} historyKey="medication-administration-route" value={item.administration ?? ''} onChange={(value) => updateMedication(item.id, { administration: String(value) })} options={MEDICATION_ADMINISTRATION_ROUTES.map((route) => ({ ...route }))} placeholder="选择途径" allLabel="清除途径" /></div>
                <label className="medication-optional-field" role="cell"><span className="medication-field-label">本次备注</span><input aria-label={`第${index + 1}种药物备注`} value={item.notes ?? ''} onChange={(e) => updateMedication(item.id, { notes: e.target.value })} /></label>
                <button type="button" className="icon-button danger medication-remove-button" aria-label={`删除第${index + 1}种药物`} onClick={() => setMedicationItems((current) => current.length > 1 ? current.filter((candidate) => candidate.id !== item.id) : [{ id: newId(), name: '', dose: '', unit: '', administration: '', notes: '' }])}><Trash2 /></button>
              </div>)}
            </div>
            <button type="button" className="button secondary medication-add-button" onClick={() => setMedicationItems((current) => [...current, { id: newId(), name: '', dose: '', unit: '', administration: '', notes: '' }])}><Plus />添加药物</button>
          </div>
        </fieldset>}
        {isTreatmentEvent && <>
          <label>{isRadiotherapy ? '疗程编号' : '周期编号'}<input type="number" min="1" value={form.cycleNumber} onChange={(e) => set('cycleNumber', e.target.value)} /></label>
          <label>{event?.chemotherapyCourseId ? '周期 Day 1（自动）' : 'Day 1'}<input type="date" value={form.cycleDayOne} readOnly={Boolean(event?.chemotherapyCourseId)} onChange={(e) => set('cycleDayOne', e.target.value)} /></label>
        </>}
        {isBodyMeasurement && <fieldset className="body-measurement-fields full-width">
          <legend>身体指标</legend>
          <div className="body-measurement-grid">
            <label>身高（cm）<input type="number" inputMode="decimal" min="30" max="250" step="0.1" value={form.heightCm} onChange={(e) => set('heightCm', e.target.value)} /></label>
            <label>体重（kg）<input type="number" inputMode="decimal" min="1" max="500" step="0.01" value={form.weightKg} onChange={(e) => set('weightKg', e.target.value)} /></label>
            <label>体温（℃）<input type="number" inputMode="decimal" min="30" max="45" step="0.1" value={form.temperatureC} onChange={(e) => set('temperatureC', e.target.value)} /></label>
            <label>心率（次/分）<input type="number" inputMode="numeric" min="20" max="250" step="1" value={form.heartRateBpm} onChange={(e) => set('heartRateBpm', e.target.value)} /></label>
            <label>收缩压（mmHg）<input type="number" inputMode="numeric" min="40" max="300" step="1" value={form.systolicBp} onChange={(e) => set('systolicBp', e.target.value)} /></label>
            <label>舒张压（mmHg）<input type="number" inputMode="numeric" min="20" max="200" step="1" value={form.diastolicBp} onChange={(e) => set('diastolicBp', e.target.value)} /></label>
            <label>血氧（%）<input type="number" inputMode="decimal" min="50" max="100" step="0.1" value={form.oxygenSaturationPercent} onChange={(e) => set('oxygenSaturationPercent', e.target.value)} /></label>
          </div>
        </fieldset>}
        {isTreatmentDiary && <label className="full-width">这一阶段的治疗反应<textarea rows={5} value={form.treatmentReaction} onChange={(e) => set('treatmentReaction', e.target.value)} placeholder="例如：前两天乏力、食欲下降，第 4 天开始缓解；夜间睡眠尚可。" /></label>}
        <label className="full-width">{isTreatmentDiary ? '补充备注（可选）' : '备注'}<textarea rows={3} value={form.notes} onChange={(e) => set('notes', e.target.value)} /></label>
      </>}
      {error && <p className="form-error full-width" role="alert">{error}</p>}
      <div className="form-actions full-width">
        {event && <button type="button" className="button danger ghost" onClick={() => { setDeleteError(''); setDeleteConfirming(true) }}><Trash2 />删除</button>}
        <span className="spacer" />
        <button className="button primary" type="submit">{isTemplateCreation ? '创建治疗事件' : '保存事件'}</button>
      </div>
      </form>
      {event && deleteConfirming && <ConfirmSheet
        title="删除病程事件"
        message={`确定删除“${event.title}”？`}
        description="删除后无法恢复。"
        busy={deleting}
        error={deleteError}
        onCancel={() => setDeleteConfirming(false)}
        onConfirm={() => void confirmDeleteEvent()}
      />}
    </>
  )
}

export function CalendarPage() {
  const { events, records = [], vocabulary, deleteEvent, readOnlyShare } = useApp()
  const location = useLocation()
  const [searchParams, setSearchParams] = useSearchParams()
  const [month, setMonth] = useState(() => calendarMonth(searchParams.get('month')))
  const [selectedDate, setSelectedDate] = useState(() => calendarDate(searchParams.get('date')))
  const [filters, setFilters] = useState<EventType[]>([])
  const [eventDialog, setEventDialog] = useState<{ mode: 'view' | 'edit'; id: string } | { mode: 'new' } | null>(() => {
    const id = searchParams.get('eventId')
    return id ? { mode: 'view', id } : null
  })
  const [recordDialog, setRecordDialog] = useState<{ record: ExamRecord; editing: boolean } | null>(null)
  const openedEvent = eventDialog && eventDialog.mode !== 'new' ? events.find((event) => event.id === eventDialog.id) : undefined
  const openedRecord = useMemo(() => {
    if (!recordDialog) return undefined
    const latest = records.find((record) => record.id === recordDialog.record.id)
    return latest && latest.updatedAt >= recordDialog.record.updatedAt ? latest : recordDialog.record
  }, [recordDialog, records])
  const mriExams = useMemo(() => buildMriExams(records), [records])
  const [agendaEditMode, setAgendaEditMode] = useState(false)
  const [selectedAgendaIds, setSelectedAgendaIds] = useState<string[]>([])
  const [deletingAgendaIds, setDeletingAgendaIds] = useState<string[]>([])
  const [agendaDeleteBusy, setAgendaDeleteBusy] = useState(false)
  const [agendaDeleteError, setAgendaDeleteError] = useState('')
  const [monthTransition, setMonthTransition] = useState<MonthTransition | null>(null)
  const swipeStart = useRef<{ x: number; y: number } | null>(null)
  const lastSwipeAt = useRef(0)
  const days = useMemo(() => eachDayOfInterval({ start: startOfWeek(startOfMonth(month), { weekStartsOn: 1 }), end: endOfWeek(endOfMonth(month), { weekStartsOn: 1 }) }), [month])
  const eventFilterOptions = useMemo<ChoiceOption[]>(() => {
    const counts = events.reduce<Record<string, number>>((result, event) => {
      result[event.type] = (result[event.type] ?? 0) + 1
      return result
    }, {})
    return eventTypeOptions.map((option) => ({ ...option, count: counts[option.value] ?? 0 }))
  }, [events])
  const visibleEvents = filters.length === 0 ? events : events.filter((event) => filters.includes(event.type))
  const eventsForDay = (day: Date) => visibleEvents.filter((event) => day >= parseISO(event.startDate) && day <= parseISO(event.endDate))
  const selectedEvents = eventsForDay(parseISO(selectedDate))
  const monthKey = format(month, 'yyyy-MM')
  const transitionClass = monthTransition ? ` calendar-slide-${monthTransition}` : ''

  function persistCalendarView(nextMonth: Date, nextSelectedDate: string) {
    const nextSearchParams = new URLSearchParams(searchParams)
    nextSearchParams.set('month', format(nextMonth, 'yyyy-MM'))
    nextSearchParams.set('date', nextSelectedDate)
    setSearchParams(nextSearchParams, { replace: true, state: location.state })
  }

  function changeMonth(direction: MonthTransition) {
    const nextMonth = direction === 'next' ? addMonths(month, 1) : subMonths(month, 1)
    setMonthTransition(direction)
    setMonth(nextMonth)
    persistCalendarView(nextMonth, selectedDate)
  }

  function goToToday() {
    const today = todayString()
    const currentMonth = startOfMonth(new Date())
    if (currentMonth.getTime() !== month.getTime()) {
      setMonthTransition(currentMonth > month ? 'next' : 'previous')
      setMonth(currentMonth)
    }
    setSelectedDate(today)
    persistCalendarView(currentMonth, today)
  }

  function selectDate(day: string) {
    setSelectedDate(day)
    persistCalendarView(month, day)
  }

  function handleCalendarTouchStart(event: TouchEvent<HTMLElement>) {
    if (event.touches.length !== 1) {
      swipeStart.current = null
      return
    }
    swipeStart.current = { x: event.touches[0].clientX, y: event.touches[0].clientY }
  }

  function handleCalendarTouchEnd(event: TouchEvent<HTMLElement>) {
    const start = swipeStart.current
    const touch = event.changedTouches[0]
    swipeStart.current = null
    if (!start || !touch) return

    const deltaX = touch.clientX - start.x
    const deltaY = touch.clientY - start.y
    if (Math.abs(deltaX) < 52 || Math.abs(deltaX) <= Math.abs(deltaY) * 1.25) return

    lastSwipeAt.current = Date.now()
    changeMonth(deltaX < 0 ? 'next' : 'previous')
  }

  function suppressClickAfterSwipe(event: MouseEvent<HTMLElement>) {
    if (Date.now() - lastSwipeAt.current > 450) return
    event.preventDefault()
    event.stopPropagation()
  }

  function openEvent(event: TreatmentEvent) {
    const linkedRecordId = event.type === 'examination' ? event.linkedRecordIds[0] : undefined
    const linkedRecord = linkedRecordId ? records.find((record) => record.id === linkedRecordId) : undefined
    if (linkedRecord) {
      setRecordDialog({ record: linkedRecord, editing: false })
      return
    }
    setEventDialog({ mode: 'view', id: event.id })
  }

  function closeEvent() {
    setEventDialog(null)
    if (!searchParams.has('eventId')) return
    const next = new URLSearchParams(searchParams)
    next.delete('eventId')
    setSearchParams(next, { replace: true, state: location.state })
  }

  function returnFromEventForm() {
    if (openedEvent) setEventDialog({ mode: 'view', id: openedEvent.id })
    else closeEvent()
  }

  function enterAgendaEditMode(id: string) {
    setAgendaEditMode(true)
    setSelectedAgendaIds((current) => current.includes(id) ? current : [...current, id])
  }

  async function confirmDeleteAgendaEvents() {
    setAgendaDeleteBusy(true)
    setAgendaDeleteError('')
    try {
      for (const id of deletingAgendaIds) await deleteEvent(id)
      setDeletingAgendaIds([])
      setSelectedAgendaIds([])
      setAgendaEditMode(false)
    } catch (error) {
      setAgendaDeleteError(error instanceof Error ? error.message : '删除病程事件失败，请重试')
    } finally {
      setAgendaDeleteBusy(false)
    }
  }

  return (
    <>
      <div className="calendar-layout">
        <section
          className="calendar-card card"
          aria-label="月历"
          onTouchStart={handleCalendarTouchStart}
          onTouchEnd={handleCalendarTouchEnd}
          onTouchCancel={() => { swipeStart.current = null }}
          onClickCapture={suppressClickAfterSwipe}
        >
          <div className="calendar-toolbar">
            <div className="month-switcher"><button className="icon-button" aria-label="上个月" title="上个月" onClick={() => changeMonth('previous')}><ChevronLeft /></button><strong key={monthKey} className={`calendar-month-label${transitionClass}`}>{format(month, 'yyyy年M月', { locale: zhCN })}</strong><button className="icon-button" aria-label="下个月" title="下个月" onClick={() => changeMonth('next')}><ChevronRight /></button></div>
            <div className="calendar-toolbar-actions">
              <button className="text-button calendar-today" onClick={goToToday}>今天</button>
              <ChoicePicker compact iconOnly multiple allLabel="全部事件" selectionNoun="类" label="事件筛选" icon={<Filter />} options={eventFilterOptions} value={filters} onChange={(value) => setFilters(value as EventType[])} />
              {!readOnlyShare && <button className="icon-button calendar-create-button" aria-label="新建事件" title="新建事件" onClick={() => setEventDialog({ mode: 'new' })}><Plus /></button>}
            </div>
          </div>
          <div className="weekday-row">{['一', '二', '三', '四', '五', '六', '日'].map((day) => <span key={day}>周{day}</span>)}</div>
          <div key={monthKey} className={`month-grid${transitionClass}`}>
            {days.map((day) => {
              const dayKey = format(day, 'yyyy-MM-dd')
              const dayEvents = eventsForDay(day)
              const labelEvents = selectCalendarEventLabels(dayEvents)
              return <button
                key={dayKey}
                className={`day-cell${!isSameMonth(day, month) ? ' muted' : ''}${isSameDay(day, new Date()) ? ' today' : ''}${dayKey === selectedDate ? ' selected' : ''}`}
                data-label-count={labelEvents.length}
                onClick={() => selectDate(dayKey)}
                aria-label={`${format(day, 'M月d日')}${dayEvents.length ? `，${dayEvents.length} 个事件` : '，无事件'}`}
              >
                <span className="day-number">{format(day, 'd')}</span>
                <span className="day-events" aria-hidden="true">{labelEvents.map((event) => <span key={event.id} className="event-chip" style={{ '--event-color': EVENT_TYPES[event.type].color } as React.CSSProperties}>{EVENT_TYPES[event.type].calendarLabel}</span>)}</span>
              </button>
            })}
          </div>
        </section>
        <section className="agenda card" aria-label="选中日期的事件">
          <h2 key={selectedDate} className="agenda-date-heading">{format(parseISO(selectedDate), 'M月d日 EEEE', { locale: zhCN })}</h2>
          {agendaEditMode && <div className="list-edit-toolbar agenda-edit-toolbar" aria-label="批量管理病程事件">
            <label className="selection-control"><input type="checkbox" checked={selectedEvents.length > 0 && selectedEvents.every((event) => selectedAgendaIds.includes(event.id))} onChange={(event) => setSelectedAgendaIds(event.target.checked ? selectedEvents.map((item) => item.id) : [])} /><span>全选</span></label>
            <span>已选 {selectedAgendaIds.length} 项</span>
            <button type="button" className="button danger ghost" disabled={!selectedAgendaIds.length} onClick={() => setDeletingAgendaIds(selectedAgendaIds)}><Trash2 />删除</button>
            <button type="button" className="text-button" onClick={() => { setAgendaEditMode(false); setSelectedAgendaIds([]) }}>完成</button>
          </div>}
          <div key={`agenda-${selectedDate}`} className="agenda-list">
            {selectedEvents.length === 0 && <div className="empty-inline">
              <CalendarDaysIcon />
              <span>这一天还没有记录</span>
              {!readOnlyShare && <button type="button" className="button secondary" onClick={() => setEventDialog({ mode: 'new' })}><Plus aria-hidden="true" />记录当日事件</button>}
            </div>}
            {selectedEvents.map((event) => <SwipeableListItem
              itemId={event.id}
              label={event.title}
              className="agenda-item-row"
              surfaceClassName={`agenda-item-surface${agendaEditMode ? ' editing' : ''}`}
              editMode={agendaEditMode}
              onLongPress={readOnlyShare ? undefined : () => enterAgendaEditMode(event.id)}
              actions={readOnlyShare ? [] : [{
                id: 'delete',
                label: '删除',
                accessibilityLabel: `删除病程事件：${event.title}`,
                icon: <Trash2 />,
                tone: 'danger',
                onSelect: () => setDeletingAgendaIds([event.id]),
              }]}
              key={event.id}
            >
              {agendaEditMode && <label className="agenda-item-select" aria-label={`选择 ${event.title}`}><input type="checkbox" checked={selectedAgendaIds.includes(event.id)} onChange={() => setSelectedAgendaIds((current) => current.includes(event.id) ? current.filter((id) => id !== event.id) : [...current, event.id])} /></label>}
              <button className="agenda-item" onClick={() => agendaEditMode ? setSelectedAgendaIds((current) => current.includes(event.id) ? current.filter((id) => id !== event.id) : [...current, event.id]) : openEvent(event)} style={{ '--event-color': EVENT_TYPES[event.type].color } as React.CSSProperties}><span className="agenda-marker" /><span className="agenda-item-copy"><strong>{event.title}</strong><small>{event.type === 'bodyMeasurement' ? formatBodyMeasurements(event) || EVENT_TYPES[event.type].label : `${EVENT_TYPES[event.type].label}${event.startDate !== event.endDate ? ` · ${event.startDate} 至 ${event.endDate}` : ''}`}</small></span></button>
            </SwipeableListItem>)}
          </div>
        </section>
      </div>
      {eventDialog?.mode === 'view' && openedEvent && <Modal key="event-view" title={openedEvent.title} onClose={closeEvent} wide hideClose headerAction={readOnlyShare ? undefined : <DetailEditButton onClick={() => setEventDialog({ mode: 'edit', id: openedEvent.id })} />}>
        <EventDetails event={openedEvent} />
      </Modal>}
      {(eventDialog?.mode === 'new' || (eventDialog?.mode === 'edit' && openedEvent)) && <Modal key="event-form" title={openedEvent ? '编辑病程事件' : '新建病程事件'} onClose={returnFromEventForm} wide>
        <EventForm initialDate={selectedDate} event={openedEvent} hospitalHistory={vocabulary.hospitals} departmentHistory={vocabulary.departments} onSaved={returnFromEventForm} onDeleted={closeEvent} />
      </Modal>}
      {recordDialog && openedRecord && <RecordDetailModal
        record={openedRecord}
        editing={recordDialog.editing}
        mriExams={mriExams}
        onClose={() => setRecordDialog(null)}
        onEdit={() => setRecordDialog((current) => current ? { ...current, editing: true } : null)}
        onCancelEdit={() => setRecordDialog((current) => current ? { ...current, editing: false } : null)}
        onSaved={(updated) => setRecordDialog({ record: updated, editing: false })}
        onRecognized={(updated) => setRecordDialog((current) => current ? { ...current, record: updated } : null)}
        onOpenRecord={(next) => setRecordDialog({ record: next, editing: false })}
      />}
      {deletingAgendaIds.length > 0 && <ConfirmSheet
        title={deletingAgendaIds.length > 1 ? '批量删除病程事件' : '删除病程事件'}
        message={`确定删除选中的 ${deletingAgendaIds.length} 个病程事件吗？`}
        description="删除后无法撤销；关联的检查记录本身不会被删除。"
        busy={agendaDeleteBusy}
        error={agendaDeleteError}
        onCancel={() => { setDeletingAgendaIds([]); setAgendaDeleteError('') }}
        onConfirm={() => void confirmDeleteAgendaEvents()}
      />}
    </>
  )
}

function CalendarDaysIcon() { return <span className="empty-icon" aria-hidden="true"><CalendarDays /></span> }
