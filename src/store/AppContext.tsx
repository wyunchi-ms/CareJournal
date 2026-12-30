import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { normalizeEntityPayload, repository } from '../db/repository'
import { eventForRecord, mergeRecognizedRecord, recognizeReport, recognizeReportText, toDomainRecords } from '../services/ocr'
import { materializeStoredImage } from '../services/folderImport'
import { deduplicateStoredImages, sameStoredImage } from '../services/images'
import { addMissingVisualFingerprints, garbageCollectNativeImages, migrateLegacyNativeImages, persistRestoredRecords, persistRestoredReimbursementPlans, persistStoredImage } from '../services/imageStorage'
import { compactOcrJobMedia, compactRecordMedia, compactReimbursementMedia, reconcileMediaCatalog } from '../services/mediaAssets'
import { extractPdfText } from '../services/pdf'
import { extractPrivacySafeText } from '../services/localPrivacyOcr'
import { isLlmConfigured, mergePortableLlmSettings, normalizeAppPreferences } from '../services/llmProviders'
import { sortChartPins } from '../services/chartPins'
import { buildIndicatorOrganizationPlan, collectIndicatorGroups, indicatorInventorySignature, reviewIndicatorMerges, type IndicatorGroup, type IndicatorMerge, type IndicatorMergeReview, type IndicatorOrganizationSummary } from '../services/indicatorOrganization'
import { buildVocabulary } from '../services/vocabulary'
import { keepHospitalReimbursementMaterials } from '../services/reimbursement'
import { createLanSyncSnapshot, mergeLanSyncSnapshot, previewLanSyncSnapshot, type LanSyncKindFilter } from '../services/lanSync'
import {
  canResumeBrowserCloud,
  getBrowserCloudProfile,
  getBrowserCloudToken,
  getBrowserShareMeta,
  isBrowserShareMode,
  type BrowserShareMeta,
} from '../services/browserCloudProfile'
import { synchronizeCloud, type CloudSyncProgress } from '../services/cloudSync'
import { gcLocalModelBlobs } from '../services/mri3dLocalBlob'
import type { AppPreferences, BackupPayload, ChartPin, ChemotherapyTemplate, DynamicVocabulary, ExamRecord, LanSyncMergeSummary, LanSyncPreview, LanSyncSnapshot, MediaAsset, Mri3dModel, OcrQueueItem, ReimbursementPlan, StoredImage, TreatmentEvent } from '../types'
import { DEFAULT_PREFERENCES, newId } from '../types'

export type CloudSyncResult = Awaited<ReturnType<typeof synchronizeCloud>>

export interface CloudSyncRunOptions {
  silent?: boolean
  prefetchDicom?: boolean
}

export interface CloudSyncRuntimeState {
  syncing: boolean
  progress: CloudSyncProgress | null
  error: string | null
  lastResult: (CloudSyncResult & { completedAt: number; silent: boolean }) | null
}

interface OcrQueueStats {
  total: number
  queued: number
  processing: number
  completed: number
  failed: number
  progress: number
}

interface ImageDeduplicationResult {
  recordsScanned: number
  reimbursementPlansScanned: number
  recordsUpdated: number
  reimbursementPlansUpdated: number
  imagesRemoved: number
  attachmentsRemoved: number
  filesDeleted: number
}

interface AppState {
  ready: boolean
  startupMessage: string
  storageError: string | null
  storageLabel: string
  events: TreatmentEvent[]
  chemotherapyTemplates: ChemotherapyTemplate[]
  records: ExamRecord[]
  mriModels: Mri3dModel[]
  reimbursementPlans: ReimbursementPlan[]
  pins: ChartPin[]
  ocrJobs: OcrQueueItem[]
  ocrQueueStats: OcrQueueStats
  preferences: AppPreferences
  vocabulary: DynamicVocabulary
  saveEvent: (event: TreatmentEvent) => Promise<void>
  saveEvents: (events: TreatmentEvent[]) => Promise<void>
  deleteEvent: (id: string) => Promise<void>
  saveChemotherapyTemplate: (template: ChemotherapyTemplate) => Promise<void>
  reorderChemotherapyTemplates: (orderedIds: string[]) => Promise<void>
  deleteChemotherapyTemplate: (id: string) => Promise<void>
  saveRecord: (record: ExamRecord) => Promise<void>
  organizeIndicators: (merges: IndicatorMerge[], inventory: IndicatorGroup[]) => Promise<IndicatorOrganizationSummary>
  getIndicatorInventory: () => IndicatorGroup[]
  reviewIndicatorMerges: (merges: IndicatorMerge[], inventory: IndicatorGroup[]) => IndicatorMergeReview
  saveImportedRecords: (records: ExamRecord[], events: TreatmentEvent[]) => Promise<{ added: number; merged: number }>
  rerecognizeRecord: (id: string) => Promise<ExamRecord>
  deleteRecord: (id: string) => Promise<void>
  saveMriModel: (model: Mri3dModel) => Promise<void>
  deleteMriModel: (id: string) => Promise<void>
  unlinkMriModelFromRecord: (modelId: string, recordId: string) => Promise<void>
  saveReimbursementPlan: (plan: ReimbursementPlan) => Promise<void>
  deleteReimbursementPlan: (id: string) => Promise<void>
  savePin: (pin: ChartPin) => Promise<void>
  reorderPins: (orderedIds: string[]) => Promise<void>
  deletePin: (id: string) => Promise<void>
  savePreferences: (preferences: AppPreferences) => Promise<void>
  restoreBackup: (payload: BackupPayload) => Promise<void>
  deduplicateImagesGlobally: () => Promise<ImageDeduplicationResult>
  createLanSnapshot: (deviceName: string) => Promise<LanSyncSnapshot>
  mergeLanSnapshot: (snapshot: LanSyncSnapshot, options?: { include?: LanSyncKindFilter; fromCloud?: boolean }) => Promise<LanSyncMergeSummary>
  previewLanSnapshot: (snapshot: LanSyncSnapshot) => Promise<LanSyncPreview>
  storeLanAsset: (asset: MediaAsset) => Promise<void>
  finalizeLanAssets: () => Promise<void>
  enqueueOcrImage: (image: StoredImage) => Promise<boolean>
  retryOcrJob: (id: string) => Promise<void>
  retryAllFailedOcrJobs: () => Promise<void>
  removeOcrJob: (id: string) => Promise<void>
  clearCompletedOcrJobs: () => Promise<void>
  cloudSyncAvailable: boolean
  cloudSync: CloudSyncRuntimeState
  syncCloudNow: (options?: CloudSyncRunOptions) => Promise<CloudSyncResult | null>
  clearCloudSyncError: () => void
  readOnlyShare: BrowserShareMeta | null
}

const AppContext = createContext<AppState | null>(null)

const byDateDescending = <T extends { updatedAt?: string; createdAt?: string }>(items: T[]) =>
  [...items].sort((a, b) => (b.updatedAt ?? b.createdAt ?? '').localeCompare(a.updatedAt ?? a.createdAt ?? ''))

const sortTreatmentTemplates = (items: ChemotherapyTemplate[]) =>
  [...items].sort((a, b) => {
    const aHasOrder = Number.isFinite(a.sortOrder)
    const bHasOrder = Number.isFinite(b.sortOrder)
    if (aHasOrder && bHasOrder) return (a.sortOrder as number) - (b.sortOrder as number)
    if (aHasOrder !== bHasOrder) return aHasOrder ? -1 : 1
    return (b.updatedAt ?? b.createdAt ?? '').localeCompare(a.updatedAt ?? a.createdAt ?? '')
  })

export function AppProvider({ children }: { children: ReactNode }) {
  const [ready, setReady] = useState(false)
  const [startupMessage, setStartupMessage] = useState('正在打开本地病程库…')
  const [storageError, setStorageError] = useState<string | null>(null)
  const [events, setEvents] = useState<TreatmentEvent[]>([])
  const [chemotherapyTemplates, setChemotherapyTemplates] = useState<ChemotherapyTemplate[]>([])
  const [records, setRecords] = useState<ExamRecord[]>([])
  const [mriModels, setMriModels] = useState<Mri3dModel[]>([])
  const [reimbursementPlans, setReimbursementPlans] = useState<ReimbursementPlan[]>([])
  const [pins, setPins] = useState<ChartPin[]>([])
  const [ocrJobs, setOcrJobs] = useState<OcrQueueItem[]>([])
  const [preferences, setPreferences] = useState<AppPreferences>(DEFAULT_PREFERENCES)
  const [cloudSync, setCloudSync] = useState<CloudSyncRuntimeState>({
    syncing: false,
    progress: null,
    error: null,
    lastResult: null,
  })
  const recordsRef = useRef<ExamRecord[]>([])
  const mriModelsRef = useRef<Mri3dModel[]>([])
  const reimbursementPlansRef = useRef<ReimbursementPlan[]>([])
  const pinsRef = useRef<ChartPin[]>([])
  const ocrJobsRef = useRef<OcrQueueItem[]>([])
  const mediaAssetsRef = useRef<MediaAsset[]>([])
  const processingOcrRef = useRef(false)
  const organizingIndicatorsRef = useRef(false)
  const cloudSyncTaskRef = useRef<Promise<CloudSyncResult | null> | null>(null)
  const autoSyncedKeyRef = useRef<string | null>(null)
  const deferredOfflineSyncRef = useRef(false)
  const vocabulary = useMemo(() => buildVocabulary([...events, ...records, ...chemotherapyTemplates]), [events, records, chemotherapyTemplates])

  useEffect(() => {
    let active = true
    void (async () => {
      setStartupMessage('正在优化本地图片存储…')
      const migration = await migrateLegacyNativeImages()
      if (migration.failedEntities > 0) {
        console.warn(`${migration.failedEntities} 条旧图片记录暂未完成原生文件迁移，将在下次启动重试`)
      }
      setStartupMessage('正在读取本地病程记录…')
      await repository.removePersistedCompletedOcrJobs()
      const [loadedEvents, loadedTemplates, loadedRecords, loadedPins, loadedPreferences, loadedOcrJobs, loadedReimbursementPlans, loadedAssets, loadedMriModels] = await Promise.all([
        repository.list<TreatmentEvent>('event'),
        repository.list<ChemotherapyTemplate>('chemotherapyTemplate'),
        repository.list<ExamRecord>('record'),
        repository.list<ChartPin>('pin'),
        repository.list<unknown>('preferences'),
        repository.list<OcrQueueItem>('ocrJob'),
        repository.list<ReimbursementPlan>('reimbursementPlan'),
        repository.list<MediaAsset>('asset'),
        repository.list<Mri3dModel>('mriModel'),
      ])
      if (!active) return
      setStorageError(null)
      setEvents(byDateDescending(loadedEvents))
      setChemotherapyTemplates(sortTreatmentTemplates(loadedTemplates))
      const sortedPins = sortChartPins(loadedPins)
      pinsRef.current = sortedPins
      setPins(sortedPins)
      const browserProfile = getBrowserCloudProfile()
      const shareModeOnLoad = isBrowserShareMode()
      const cloudEnabledOnLoad = !shareModeOnLoad && (Boolean(browserProfile) || (loadedPreferences[0]
        ? normalizeAppPreferences(loadedPreferences[0]).cloudSyncEnabled === true
        : false))
      if (loadedPreferences[0]) {
        const migratedPreferences = normalizeAppPreferences(loadedPreferences[0])
        const effectivePreferences = shareModeOnLoad
          ? { ...migratedPreferences, locale: { ...migratedPreferences.locale, setupCompleted: true }, cloudSyncEnabled: false }
          : migratedPreferences
        setPreferences(effectivePreferences)
        repository.setCloudSyncEnabled(cloudEnabledOnLoad)
        if (!shareModeOnLoad && JSON.stringify(migratedPreferences) !== JSON.stringify(loadedPreferences[0])) {
          await repository.put('preferences', 'main', migratedPreferences)
        }
      } else if (shareModeOnLoad) {
        setPreferences((current) => ({ ...current, locale: { ...current.locale, setupCompleted: true }, cloudSyncEnabled: false }))
        repository.setCloudSyncEnabled(false)
      } else if (browserProfile) {
        repository.setCloudSyncEnabled(true)
      }
      const resumedJobs = loadedOcrJobs.map((job) => job.status === 'processing' ? { ...job, status: 'queued' as const, phase: 'waiting' as const, progress: 0, error: undefined, updatedAt: new Date().toISOString() } : job).sort((a, b) => a.createdAt.localeCompare(b.createdAt))
      const hospitalReimbursementPlans = loadedReimbursementPlans.map(keepHospitalReimbursementMaterials)
      // Assets are content-immutable (the id encodes their sha256), so any
      // drift between updatedAt and createdAt can only have come from earlier
      // versions bumping updatedAt inside reconcile when derived metadata such
      // as visualFingerprint got filled in. Normalize the two on load — the
      // existing write-back logic below diffs against `loadedAssetsById` and
      // will persist the change automatically. Idempotent: assets whose
      // timestamps are already aligned pass through untouched.
      const normalizedAssets = loadedAssets.map((asset) => (
        asset.updatedAt === asset.createdAt ? asset : { ...asset, updatedAt: asset.createdAt }
      ))
      const initialCatalog = reconcileMediaCatalog(loadedRecords, resumedJobs, hospitalReimbursementPlans, normalizedAssets)
      setStartupMessage('正在识别并清理重复原始文件…')
      const fingerprinted = await addMissingVisualFingerprints(initialCatalog.records, initialCatalog.reimbursementPlans)
      const catalog = reconcileMediaCatalog(
        fingerprinted.records,
        initialCatalog.jobs,
        fingerprinted.reimbursementPlans,
        initialCatalog.assets,
        { pruneUnused: !cloudEnabledOnLoad },
      )
      const loadedRecordsById = new Map(loadedRecords.map((record) => [record.id, record]))
      const loadedJobsById = new Map(loadedOcrJobs.map((job) => [job.id, job]))
      const loadedReimbursementPlansById = new Map(loadedReimbursementPlans.map((plan) => [plan.id, plan]))
      const loadedAssetsById = new Map(loadedAssets.map((asset) => [asset.id, asset]))
      const finalAssetIds = new Set(catalog.assets.map((asset) => asset.id))
      await Promise.all(catalog.assets
        .filter((asset) => JSON.stringify(asset) !== JSON.stringify(loadedAssetsById.get(asset.id)))
        .map((asset) => repository.put('asset', asset.id, asset)))
      await Promise.all(loadedAssets
        .filter((asset) => !finalAssetIds.has(asset.id))
        .map((asset) => repository.remove('asset', asset.id)))
      await Promise.all(catalog.records
        .filter((record) => JSON.stringify(compactRecordMedia(record)) !== JSON.stringify(loadedRecordsById.get(record.id)))
        .map((record) => repository.put('record', record.id, compactRecordMedia(record))))
      await Promise.all(catalog.jobs
        .filter((job) => JSON.stringify(compactOcrJobMedia(job)) !== JSON.stringify(loadedJobsById.get(job.id)))
        .map((job) => repository.put('ocrJob', job.id, compactOcrJobMedia(job))))
      await Promise.all(catalog.reimbursementPlans
        .filter((plan) => JSON.stringify(compactReimbursementMedia(plan)) !== JSON.stringify(loadedReimbursementPlansById.get(plan.id)))
        .map((plan) => repository.put('reimbursementPlan', plan.id, compactReimbursementMedia(plan))))
      mediaAssetsRef.current = catalog.assets
      const sortedRecords = byDateDescending(catalog.records)
      recordsRef.current = sortedRecords
      setRecords(sortedRecords)
      const sortedMriModels = byDateDescending(loadedMriModels)
      mriModelsRef.current = sortedMriModels
      setMriModels(sortedMriModels)
      ocrJobsRef.current = catalog.jobs
      setOcrJobs(catalog.jobs)
      const sortedReimbursementPlans = byDateDescending(catalog.reimbursementPlans)
      reimbursementPlansRef.current = sortedReimbursementPlans
      setReimbursementPlans(sortedReimbursementPlans)
      await garbageCollectNativeImages(sortedRecords, catalog.jobs, sortedReimbursementPlans)
      setReady(true)
    })().catch((error) => {
      console.error(error)
      if (active) setStorageError(error instanceof Error ? error.message : '无法打开本地数据库')
    })
    return () => { active = false }
  }, [])

  useEffect(() => { recordsRef.current = records }, [records])
  useEffect(() => { mriModelsRef.current = mriModels }, [mriModels])
  useEffect(() => { reimbursementPlansRef.current = reimbursementPlans }, [reimbursementPlans])
  useEffect(() => { pinsRef.current = pins }, [pins])

  useEffect(() => {
    document.documentElement.dataset.theme = preferences.darkMode ? 'dark' : 'light'
  }, [preferences.darkMode])

  const storeCatalogAssets = useCallback(async (assets: MediaAsset[], changedAssets: MediaAsset[], removedAssetIds: string[] = []) => {
    await Promise.all(changedAssets.map((asset) => repository.put('asset', asset.id, asset)))
    await Promise.all(removedAssetIds.map((id) => repository.remove('asset', id)))
    mediaAssetsRef.current = assets
  }, [])

  const registerRecordMedia = useCallback(async (record: ExamRecord) => {
    const durableRecord = { ...record, images: await Promise.all(record.images.map(persistStoredImage)) }
    const fingerprinted = await addMissingVisualFingerprints([durableRecord], [])
    const catalog = reconcileMediaCatalog(fingerprinted.records, [], [], mediaAssetsRef.current)
    await storeCatalogAssets(catalog.assets, catalog.changedAssets)
    return catalog.records[0]
  }, [storeCatalogAssets])

  const registerOcrJobMedia = useCallback(async (job: OcrQueueItem) => {
    const durableJob = { ...job, image: await persistStoredImage(job.image) }
    const catalog = reconcileMediaCatalog([], [durableJob], [], mediaAssetsRef.current)
    await storeCatalogAssets(catalog.assets, catalog.changedAssets)
    return catalog.jobs[0]
  }, [storeCatalogAssets])

  const registerReimbursementMedia = useCallback(async (plan: ReimbursementPlan) => {
    const materials: ReimbursementPlan['materials'] = []
    for (const material of plan.materials) {
      const attachments: typeof material.attachments = []
      for (const attachment of material.attachments) attachments.push({ ...attachment, ...await persistStoredImage(attachment) })
      materials.push({ ...material, attachments })
    }
    const fingerprinted = await addMissingVisualFingerprints([], [{ ...plan, materials }])
    const catalog = reconcileMediaCatalog([], [], fingerprinted.reimbursementPlans, mediaAssetsRef.current)
    await storeCatalogAssets(catalog.assets, catalog.changedAssets)
    return catalog.reimbursementPlans[0]
  }, [storeCatalogAssets])

  const assertWritable = useCallback(() => {
    if (isBrowserShareMode()) throw new Error('只读分享模式无法修改数据')
  }, [])

  const saveEvent = useCallback(async (event: TreatmentEvent) => {
    assertWritable()
    await repository.put('event', event.id, event)
    setEvents((current) => byDateDescending([...current.filter((item) => item.id !== event.id), event]))
  }, [assertWritable])

  const saveEvents = useCallback(async (nextEvents: TreatmentEvent[]) => {
    assertWritable()
    for (const event of nextEvents) await repository.put('event', event.id, event)
    const updatedById = new Map(nextEvents.map((event) => [event.id, event]))
    setEvents((current) => byDateDescending([
      ...current.filter((event) => !updatedById.has(event.id)),
      ...nextEvents,
    ]))
  }, [assertWritable])

  const deleteEvent = useCallback(async (id: string) => {
    assertWritable()
    await repository.remove('event', id)
    setEvents((current) => current.filter((item) => item.id !== id))
  }, [assertWritable])

  const saveChemotherapyTemplate = useCallback(async (template: ChemotherapyTemplate) => {
    assertWritable()
    await repository.put('chemotherapyTemplate', template.id, template)
    setChemotherapyTemplates((current) => sortTreatmentTemplates([
      ...current.filter((item) => item.id !== template.id),
      template,
    ]))
  }, [assertWritable])

  const reorderChemotherapyTemplates = useCallback(async (orderedIds: string[]) => {
    assertWritable()
    const orderById = new Map(orderedIds.map((id, index) => [id, index]))
    const reordered = sortTreatmentTemplates(chemotherapyTemplates.map((template) => ({
      ...template,
      sortOrder: orderById.get(template.id) ?? template.sortOrder,
    })))
    await Promise.all(reordered.map((template) => repository.put('chemotherapyTemplate', template.id, template)))
    setChemotherapyTemplates(reordered)
  }, [assertWritable, chemotherapyTemplates])

  const deleteChemotherapyTemplate = useCallback(async (id: string) => {
    assertWritable()
    await repository.remove('chemotherapyTemplate', id)
    setChemotherapyTemplates((current) => current.filter((item) => item.id !== id))
  }, [assertWritable])

  const saveRecord = useCallback(async (record: ExamRecord) => {
    assertWritable()
    let deduplicatedRecord = await registerRecordMedia({ ...record, images: deduplicateStoredImages(record.images) })
    const linkedEvents = events.filter((event) => event.type === 'examination' && event.linkedRecordIds.includes(deduplicatedRecord.id))
    const hasSampleDate = /^\d{4}-\d{2}-\d{2}$/.test(deduplicatedRecord.sampleDate)
    // Retain nonempty links when the user has deliberately deleted the calendar event.
    const createdEvent = !linkedEvents.length && !deduplicatedRecord.linkedEventIds.length ? eventForRecord(deduplicatedRecord) : null
    if (hasSampleDate && (linkedEvents.length || createdEvent)) {
      deduplicatedRecord = {
        ...deduplicatedRecord,
        linkedEventIds: [...new Set([...deduplicatedRecord.linkedEventIds, ...linkedEvents.map((event) => event.id), ...(createdEvent ? [createdEvent.id] : [])])],
      }
    }
    if (!hasSampleDate && linkedEvents.length) {
      const linkedEventIds = new Set(linkedEvents.map((event) => event.id))
      deduplicatedRecord = {
        ...deduplicatedRecord,
        linkedEventIds: deduplicatedRecord.linkedEventIds.filter((id) => !linkedEventIds.has(id)),
      }
      await Promise.all(linkedEvents.map((event) => repository.remove('event', event.id)))
    }
    const updatedEvents = [...linkedEvents, ...(createdEvent ? [createdEvent] : [])].map((event): TreatmentEvent => ({
      ...event,
      title: deduplicatedRecord.normalizedReportType || deduplicatedRecord.reportType,
      startDate: deduplicatedRecord.sampleDate,
      endDate: deduplicatedRecord.sampleDate,
      hospital: deduplicatedRecord.hospital,
      department: deduplicatedRecord.department,
      notes: deduplicatedRecord.summary,
      updatedAt: deduplicatedRecord.updatedAt,
    })).filter(() => hasSampleDate)
    await repository.putMany([
      { kind: 'record', id: deduplicatedRecord.id, payload: compactRecordMedia(deduplicatedRecord) },
      ...updatedEvents.map((event) => ({ kind: 'event' as const, id: event.id, payload: event })),
    ])
    setRecords((current) => byDateDescending([...current.filter((item) => item.id !== deduplicatedRecord.id), deduplicatedRecord]))
    if (updatedEvents.length) {
      const updatedById = new Map(updatedEvents.map((event) => [event.id, event]))
      setEvents((current) => byDateDescending([...current.filter((event) => !updatedById.has(event.id)), ...updatedEvents]))
    } else if (!hasSampleDate && linkedEvents.length) {
      const removedIds = new Set(linkedEvents.map((event) => event.id))
      setEvents((current) => current.filter((event) => !removedIds.has(event.id)))
    }
  }, [assertWritable, events, registerRecordMedia])

  const saveImportedRecords = useCallback(async (incoming: ExamRecord[], createdEvents: TreatmentEvent[]) => {
    assertWritable()
    let added = 0
    let merged = 0
    const nextRecords = [...recordsRef.current]
    const acceptedEvents: TreatmentEvent[] = []
    for (const incomingRecord of incoming) {
      const record = await registerRecordMedia({ ...incomingRecord, images: deduplicateStoredImages(incomingRecord.images) })
      const duplicate = nextRecords.find((item) => item.fingerprint === record.fingerprint)
      if (duplicate) {
        const combined = await registerRecordMedia({ ...duplicate, images: deduplicateStoredImages([...duplicate.images, ...record.images]), updatedAt: new Date().toISOString(), ocrStatus: 'completed' as const })
        await repository.put('record', combined.id, compactRecordMedia(combined))
        nextRecords.splice(nextRecords.indexOf(duplicate), 1, combined)
        merged += 1
      } else {
        await repository.put('record', record.id, compactRecordMedia(record))
        nextRecords.push(record)
        const linked = createdEvents.find((event) => event.linkedRecordIds.includes(record.id))
        if (linked) {
          const completedRecord = { ...record, linkedEventIds: [linked.id] }
          await repository.put('record', record.id, compactRecordMedia(completedRecord))
          nextRecords.splice(nextRecords.indexOf(record), 1, completedRecord)
          await repository.put('event', linked.id, linked)
          acceptedEvents.push(linked)
        }
        added += 1
      }
    }
    const sortedRecords = byDateDescending(nextRecords)
    recordsRef.current = sortedRecords
    setRecords(sortedRecords)
    setEvents((current) => byDateDescending([...current, ...acceptedEvents]))
    return { added, merged }
  }, [assertWritable, registerRecordMedia])

  const rerecognizeRecord = useCallback(async (id: string) => {
    assertWritable()
    const storedRecord = recordsRef.current.find((record) => record.id === id)
    if (!storedRecord) throw new Error('找不到要重新识别的检查记录')
    const original = { ...storedRecord, images: deduplicateStoredImages(storedRecord.images) }
    if (original.images.length === 0) throw new Error('这份记录没有可用于重新识别的原始图片')

    const recognizedRecords: ExamRecord[] = []
    let maximumAttempts = 0
    for (const storedImage of original.images) {
      const image = await materializeStoredImage(storedImage)
      let attempts = 0
      const onAttempt = (attempt: number) => {
        attempts = attempt
        maximumAttempts = Math.max(maximumAttempts, attempt)
      }
      const result = preferences.localPrivacyOcrEnabled
        ? await recognizeReportText((await extractPrivacySafeText(image)).text, image.name, preferences.llm, onAttempt, vocabulary, preferences.locale)
        : image.mimeType === 'application/pdf'
          ? await recognizeReportText((await extractPdfText(image)).text, image.name, preferences.llm, onAttempt, vocabulary, preferences.locale)
          : await recognizeReport(image, preferences.llm, onAttempt, vocabulary, preferences.locale)
      const candidates = await toDomainRecords(result, [], attempts, vocabulary)
      const matching = candidates.find((candidate) =>
        candidate.normalizedReportType === original.normalizedReportType
        || candidate.reportType === original.reportType)
      if (matching) recognizedRecords.push(matching)
      else if (candidates[0]) recognizedRecords.push(candidates[0])
    }

    const updated = mergeRecognizedRecord(original, recognizedRecords, maximumAttempts)
    await saveRecord(updated)
    return updated
  }, [assertWritable, preferences.llm, preferences.localPrivacyOcrEnabled, preferences.locale, saveRecord, vocabulary])

  const saveMriModel = useCallback(async (model: Mri3dModel) => {
    assertWritable()
    const normalized: Mri3dModel = {
      ...model,
      linkedRecordIds: [...new Set(model.linkedRecordIds.filter(Boolean))],
      updatedAt: new Date().toISOString(),
    }
    await repository.put('mriModel', normalized.id, normalized)
    const nextModels = byDateDescending([
      ...mriModelsRef.current.filter((item) => item.id !== normalized.id),
      normalized,
    ])
    mriModelsRef.current = nextModels
    setMriModels(nextModels)
  }, [assertWritable])

  const deleteMriModel = useCallback(async (id: string) => {
    assertWritable()
    await repository.remove('mriModel', id)
    const nextModels = mriModelsRef.current.filter((item) => item.id !== id)
    mriModelsRef.current = nextModels
    setMriModels(nextModels)
    void gcLocalModelBlobs(nextModels).catch(console.warn)
  }, [assertWritable])

  const unlinkMriModelFromRecord = useCallback(async (modelId: string, recordId: string) => {
    assertWritable()
    const existing = mriModelsRef.current.find((item) => item.id === modelId)
    if (!existing) return
    const remainingIds = existing.linkedRecordIds.filter((id) => id !== recordId)
    if (remainingIds.length === existing.linkedRecordIds.length) return
    await saveMriModel({ ...existing, linkedRecordIds: remainingIds })
  }, [assertWritable, saveMriModel])

  const deleteRecord = useCallback(async (id: string) => {
    assertWritable()
    const record = records.find((item) => item.id === id)
    await repository.remove('record', id)
    for (const eventId of record?.linkedEventIds ?? []) {
      await repository.remove('event', eventId)
    }
    const nextRecords = records.filter((item) => item.id !== id)
    recordsRef.current = nextRecords
    setRecords(nextRecords)
    setEvents((current) => current.filter((item) => !record?.linkedEventIds.includes(item.id)))
    // Preserve shared 3D models for sibling records (e.g. head deleted while spine still references the model).
    const affectedModels = mriModelsRef.current.filter((model) => model.linkedRecordIds.includes(id))
    if (affectedModels.length > 0) {
      const updatedMap = new Map<string, Mri3dModel>()
      const now = new Date().toISOString()
      for (const model of affectedModels) {
        const updated: Mri3dModel = {
          ...model,
          linkedRecordIds: model.linkedRecordIds.filter((linkedId) => linkedId !== id),
          updatedAt: now,
        }
        await repository.put('mriModel', updated.id, updated)
        updatedMap.set(updated.id, updated)
      }
      const nextModels = byDateDescending(mriModelsRef.current.map((model) => updatedMap.get(model.id) ?? model))
      mriModelsRef.current = nextModels
      setMriModels(nextModels)
    }
    void garbageCollectNativeImages(nextRecords, ocrJobsRef.current, reimbursementPlansRef.current).catch(console.warn)
  }, [assertWritable, records])

  const saveReimbursementPlan = useCallback(async (plan: ReimbursementPlan) => {
    assertWritable()
    const hospitalPlan = await registerReimbursementMedia(keepHospitalReimbursementMaterials(plan))
    await repository.put('reimbursementPlan', hospitalPlan.id, compactReimbursementMedia(hospitalPlan))
    setReimbursementPlans((current) => byDateDescending([
      ...current.filter((item) => item.id !== hospitalPlan.id),
      hospitalPlan,
    ]))
  }, [assertWritable, registerReimbursementMedia])

  const deleteReimbursementPlan = useCallback(async (id: string) => {
    assertWritable()
    await repository.remove('reimbursementPlan', id)
    const nextPlans = reimbursementPlansRef.current.filter((item) => item.id !== id)
    reimbursementPlansRef.current = nextPlans
    setReimbursementPlans(nextPlans)
    void garbageCollectNativeImages(recordsRef.current, ocrJobsRef.current, nextPlans).catch(console.warn)
  }, [assertWritable])

  const savePin = useCallback(async (pin: ChartPin) => {
    assertWritable()
    const existing = pinsRef.current.find((item) => item.id === pin.id)
    const orderedPins = sortChartPins(pinsRef.current)
    const firstOrder = orderedPins.find((item) => Number.isFinite(item.sortOrder))?.sortOrder
    const normalizedPin = {
      ...pin,
      sortOrder: pin.sortOrder ?? existing?.sortOrder ?? (firstOrder === undefined ? -1 : firstOrder - 1),
    }
    await repository.put('pin', normalizedPin.id, normalizedPin)
    const nextPins = sortChartPins([...pinsRef.current.filter((item) => item.id !== normalizedPin.id), normalizedPin])
    pinsRef.current = nextPins
    setPins(nextPins)
  }, [assertWritable])

  const reorderPins = useCallback(async (orderedIds: string[]) => {
    assertWritable()
    const orderById = new Map(orderedIds.map((id, index) => [id, index]))
    const reordered = sortChartPins(pinsRef.current.map((pin) => ({
      ...pin,
      sortOrder: orderById.get(pin.id) ?? orderedIds.length + pinsRef.current.indexOf(pin),
    })))
    await Promise.all(reordered.map((pin) => repository.put('pin', pin.id, pin)))
    pinsRef.current = reordered
    setPins(reordered)
  }, [assertWritable])

  const deletePin = useCallback(async (id: string) => {
    assertWritable()
    await repository.remove('pin', id)
    const nextPins = pinsRef.current.filter((item) => item.id !== id)
    pinsRef.current = nextPins
    setPins(nextPins)
  }, [assertWritable])

  const savePreferences = useCallback(async (next: AppPreferences) => {
    const shareMode = isBrowserShareMode()
    const effective = shareMode ? { ...next, cloudSyncEnabled: false } : next
    await repository.put('preferences', 'main', effective)
    repository.setCloudSyncEnabled(!shareMode && effective.cloudSyncEnabled === true)
    setPreferences(effective)
  }, [])

  const getIndicatorInventory = useCallback(() => collectIndicatorGroups(recordsRef.current), [])

  const reviewMerges = useCallback((merges: IndicatorMerge[], inventory: IndicatorGroup[]) => {
    if (indicatorInventorySignature(collectIndicatorGroups(recordsRef.current)) !== indicatorInventorySignature(inventory)) {
      throw new Error('指标列表已发生变化，请重新分析后再整理')
    }
    return reviewIndicatorMerges(recordsRef.current, merges)
  }, [])

  const organizeIndicators = useCallback(async (merges: IndicatorMerge[], inventory: IndicatorGroup[]) => {
    assertWritable()
    if (organizingIndicatorsRef.current) throw new Error('指标整理正在保存，请稍候')
    if (processingOcrRef.current || ocrJobsRef.current.some((job) => job.status === 'queued' || job.status === 'processing')) {
      throw new Error('请等待识别队列完成后再整理指标')
    }
    if (indicatorInventorySignature(collectIndicatorGroups(recordsRef.current)) !== indicatorInventorySignature(inventory)) {
      throw new Error('指标列表已发生变化，请重新分析后再整理')
    }
    organizingIndicatorsRef.current = true
    try {
      const currentRecords = recordsRef.current
      const currentPins = pinsRef.current
      const review = reviewIndicatorMerges(currentRecords, merges)
      const plan = await buildIndicatorOrganizationPlan(currentRecords, currentPins, preferences, review.merges)
      if (currentRecords !== recordsRef.current || currentPins !== pinsRef.current) {
        throw new Error('报告或图表已发生变化，请重新分析后再整理')
      }
      const writes = [
        ...plan.changedRecords.map((record) => ({ kind: 'record' as const, id: record.id, payload: compactRecordMedia(record) })),
        ...plan.changedPins.map((pin) => ({ kind: 'pin' as const, id: pin.id, payload: pin })),
        ...(plan.preferencesChanged ? [{ kind: 'preferences' as const, id: 'main', payload: plan.preferences }] : []),
      ]
      if (writes.length) await repository.putMany(writes)
      recordsRef.current = plan.records
      pinsRef.current = plan.pins
      setRecords(plan.records)
      setPins(plan.pins)
      if (plan.preferencesChanged) setPreferences(plan.preferences)
      return { ...plan.summary, skippedGroups: review.skippedGroups, issues: review.issues }
    } finally {
      organizingIndicatorsRef.current = false
    }
  }, [assertWritable, preferences])

  const updateOcrJob = useCallback(async (id: string, changes: Partial<OcrQueueItem>) => {
    const current = ocrJobsRef.current.find((job) => job.id === id)
    if (!current) return
    const next = await registerOcrJobMedia({ ...current, ...changes, id: current.id, updatedAt: new Date().toISOString() })
    const nextJobs = ocrJobsRef.current.map((job) => job.id === id ? next : job)
    ocrJobsRef.current = nextJobs
    setOcrJobs(nextJobs)
    await repository.put('ocrJob', id, compactOcrJobMedia(next))
  }, [registerOcrJobMedia])

  const enqueueOcrImage = useCallback(async (image: StoredImage) => {
    assertWritable()
    const alreadyStored = recordsRef.current.some((record) => record.images.some((stored) => sameStoredImage(stored, image)))
    const alreadyQueued = ocrJobsRef.current.some((job) => job.status !== 'completed' && sameStoredImage(job.image, image))
    if (alreadyStored || alreadyQueued) return false
    const now = new Date().toISOString()
    const job = await registerOcrJobMedia({
      id: newId(),
      image,
      status: 'queued',
      phase: 'waiting',
      progress: 0,
      attempts: 0,
      resultRecordIds: [],
      createdAt: now,
      updatedAt: now,
    })
    const nextJobs = [...ocrJobsRef.current, job].sort((a, b) => a.createdAt.localeCompare(b.createdAt))
    ocrJobsRef.current = nextJobs
    setOcrJobs(nextJobs)
    await repository.put('ocrJob', job.id, compactOcrJobMedia(job))
    return true
  }, [assertWritable, registerOcrJobMedia])

  const retryOcrJob = useCallback(async (id: string) => {
    await updateOcrJob(id, { status: 'queued', phase: 'waiting', progress: 0, attempts: 0, error: undefined, resultRecordIds: [] })
  }, [updateOcrJob])

  const retryAllFailedOcrJobs = useCallback(async () => {
    const failedIds = ocrJobsRef.current.filter((job) => job.status === 'failed').map((job) => job.id)
    for (const id of failedIds) await updateOcrJob(id, { status: 'queued', phase: 'waiting', progress: 0, attempts: 0, error: undefined, resultRecordIds: [] })
  }, [updateOcrJob])

  const removeOcrJob = useCallback(async (id: string) => {
    const current = ocrJobsRef.current.find((job) => job.id === id)
    if (!current || current.status === 'processing') return
    await repository.remove('ocrJob', id)
    const nextJobs = ocrJobsRef.current.filter((job) => job.id !== id)
    ocrJobsRef.current = nextJobs
    setOcrJobs(nextJobs)
    void garbageCollectNativeImages(recordsRef.current, nextJobs, reimbursementPlansRef.current).catch(console.warn)
  }, [])

  const clearCompletedOcrJobs = useCallback(async () => {
    const completedIds = ocrJobsRef.current.filter((job) => job.status === 'completed').map((job) => job.id)
    await Promise.all(completedIds.map((id) => repository.remove('ocrJob', id)))
    const nextJobs = ocrJobsRef.current.filter((job) => job.status !== 'completed')
    ocrJobsRef.current = nextJobs
    setOcrJobs(nextJobs)
    void garbageCollectNativeImages(recordsRef.current, nextJobs, reimbursementPlansRef.current).catch(console.warn)
  }, [])

  const restoreBackup = useCallback(async (payload: BackupPayload) => {
    assertWritable()
    const legacyRecords = payload.records.map((record) => {
      const migrated = normalizeEntityPayload('record', record)
      return { ...migrated, images: deduplicateStoredImages(migrated.images) }
    })
    const legacyPlans = (payload.reimbursementPlans ?? []).map(keepHospitalReimbursementMaterials)
    const restoredRecords = payload.version === 1 ? await persistRestoredRecords(legacyRecords) : legacyRecords
    const restoredReimbursementPlans = payload.version === 1 ? await persistRestoredReimbursementPlans(legacyPlans) : legacyPlans
    const restoredAssets: MediaAsset[] = []
    for (const asset of payload.assets ?? []) {
      const persisted = await persistStoredImage(asset)
      restoredAssets.push({ ...asset, ...persisted, id: asset.id, createdAt: asset.createdAt, updatedAt: asset.updatedAt })
    }
    const hydratedCatalog = reconcileMediaCatalog(restoredRecords, [], restoredReimbursementPlans, restoredAssets)
    const fingerprinted = await addMissingVisualFingerprints(hydratedCatalog.records, hydratedCatalog.reimbursementPlans)
    const catalog = reconcileMediaCatalog(
      fingerprinted.records,
      [],
      fingerprinted.reimbursementPlans,
      hydratedCatalog.assets,
      { pruneUnused: true },
    )
    await repository.replaceKind('asset', catalog.assets.map((asset) => ({ id: asset.id, payload: asset })))
    await repository.replaceKind('event', payload.events.map((item) => ({ id: item.id, payload: item })))
    await repository.replaceKind('chemotherapyTemplate', (payload.chemotherapyTemplates ?? []).map((item) => ({ id: item.id, payload: item })))
    await repository.replaceKind('record', catalog.records.map((item) => ({ id: item.id, payload: compactRecordMedia(item) })))
    await repository.replaceKind('mriModel', (payload.mriModels ?? []).map((item) => ({ id: item.id, payload: item })))
    await repository.replaceKind('pin', payload.pins.map((item) => ({ id: item.id, payload: item })))
    await repository.replaceKind('reimbursementPlan', catalog.reimbursementPlans.map((item) => ({ id: item.id, payload: compactReimbursementMedia(item) })))
    await repository.replaceKind('ocrJob', [])
    const portableLlm = payload.preferences.llm ?? (payload.preferences.azure
      ? normalizeAppPreferences({ azure: payload.preferences.azure }).llm
      : preferences.llm)
    const nextPreferences = normalizeAppPreferences({
      ...payload.preferences,
      locale: payload.preferences.locale ?? preferences.locale,
      llm: mergePortableLlmSettings(portableLlm, preferences.llm),
      cloudSyncEnabled: preferences.cloudSyncEnabled === true,
    })
    await repository.put('preferences', 'main', nextPreferences)
    setEvents(byDateDescending(payload.events))
    setChemotherapyTemplates(sortTreatmentTemplates(payload.chemotherapyTemplates ?? []))
    mediaAssetsRef.current = catalog.assets
    const sortedRecords = byDateDescending(catalog.records)
    recordsRef.current = sortedRecords
    setRecords(sortedRecords)
    const sortedMriModels = byDateDescending(payload.mriModels ?? [])
    mriModelsRef.current = sortedMriModels
    setMriModels(sortedMriModels)
    const restoredPins = sortChartPins(payload.pins)
    pinsRef.current = restoredPins
    setPins(restoredPins)
    ocrJobsRef.current = []
    setOcrJobs([])
    const sortedReimbursementPlans = byDateDescending(catalog.reimbursementPlans)
    reimbursementPlansRef.current = sortedReimbursementPlans
    setReimbursementPlans(sortedReimbursementPlans)
    setPreferences(nextPreferences)
    void garbageCollectNativeImages(sortedRecords, [], sortedReimbursementPlans).catch(console.warn)
  }, [assertWritable, preferences.cloudSyncEnabled, preferences.llm, preferences.locale])

  const deduplicateImagesGlobally = useCallback(async (): Promise<ImageDeduplicationResult> => {
    assertWritable()
    const fingerprinted = await addMissingVisualFingerprints(recordsRef.current, reimbursementPlansRef.current)
    const catalog = reconcileMediaCatalog(
      fingerprinted.records,
      ocrJobsRef.current,
      fingerprinted.reimbursementPlans,
      mediaAssetsRef.current,
      { pruneUnused: true },
    )
    await storeCatalogAssets(catalog.assets, catalog.changedAssets, catalog.removedAssetIds)
    await Promise.all(catalog.changedRecords.map((record) => repository.put('record', record.id, compactRecordMedia(record))))
    await Promise.all(catalog.changedJobs.map((job) => repository.put('ocrJob', job.id, compactOcrJobMedia(job))))
    await Promise.all(catalog.changedReimbursementPlans.map((plan) => repository.put('reimbursementPlan', plan.id, compactReimbursementMedia(plan))))
    recordsRef.current = catalog.records
    setRecords(catalog.records)
    ocrJobsRef.current = catalog.jobs
    setOcrJobs(catalog.jobs)
    reimbursementPlansRef.current = catalog.reimbursementPlans
    setReimbursementPlans(catalog.reimbursementPlans)
    const filesDeleted = await garbageCollectNativeImages(catalog.records, catalog.jobs, catalog.reimbursementPlans)
    return {
      recordsScanned: catalog.records.length,
      reimbursementPlansScanned: catalog.reimbursementPlans.length,
      recordsUpdated: catalog.changedRecords.length,
      reimbursementPlansUpdated: catalog.changedReimbursementPlans.length,
      imagesRemoved: catalog.duplicateRecordImagesRemoved,
      attachmentsRemoved: catalog.duplicateReimbursementAttachmentsRemoved,
      filesDeleted,
    }
  }, [assertWritable, storeCatalogAssets])

  const mergeLanSnapshot = useCallback(async (snapshot: LanSyncSnapshot, options?: { include?: LanSyncKindFilter; fromCloud?: boolean }) => {
    if (!options?.fromCloud) assertWritable()
    const merged = await mergeLanSyncSnapshot(snapshot, options)
    setEvents(byDateDescending(merged.events))
    setChemotherapyTemplates(sortTreatmentTemplates(merged.chemotherapyTemplates))
    const nextRecords = byDateDescending(merged.records)
    recordsRef.current = nextRecords
    setRecords(nextRecords)
    const nextModels = byDateDescending(merged.mriModels)
    mriModelsRef.current = nextModels
    setMriModels(nextModels)
    const nextPins = sortChartPins(merged.pins)
    pinsRef.current = nextPins
    setPins(nextPins)
    const nextPlans = byDateDescending(merged.reimbursementPlans)
    reimbursementPlansRef.current = nextPlans
    setReimbursementPlans(nextPlans)
    mediaAssetsRef.current = merged.assets
    void garbageCollectNativeImages(nextRecords, ocrJobsRef.current, nextPlans).catch(console.warn)
    return merged.summary
  }, [assertWritable])

  const storeLanAsset = useCallback(async (asset: MediaAsset) => {
    const stored = await persistStoredImage(asset)
    const durable: MediaAsset = {
      ...asset,
      ...stored,
      id: asset.id,
      createdAt: asset.createdAt,
      updatedAt: asset.updatedAt,
    }
    // Chunk data has now been persisted, so drop the pendingSync flag that the
    // metadata-phase merge left on the row (if any). Without this, a full
    // sync could leave the marker in place forever and the next sync would
    // keep asking the peer for the same bytes.
    delete durable.pendingSync
    await repository.put('asset', durable.id, durable)
    const next = new Map(mediaAssetsRef.current.map((item) => [item.id, item]))
    next.set(durable.id, durable)
    mediaAssetsRef.current = [...next.values()]
  }, [])

  const finalizeLanAssets = useCallback(async () => {
    const catalog = reconcileMediaCatalog(
      recordsRef.current,
      ocrJobsRef.current,
      reimbursementPlansRef.current,
      mediaAssetsRef.current,
    )
    recordsRef.current = catalog.records
    setRecords(catalog.records)
    ocrJobsRef.current = []
    setOcrJobs([])
    reimbursementPlansRef.current = catalog.reimbursementPlans
    setReimbursementPlans(catalog.reimbursementPlans)
    await garbageCollectNativeImages(catalog.records, catalog.jobs, catalog.reimbursementPlans)
  }, [])

  const browserProfile = getBrowserCloudProfile()
  const readOnlyShare = getBrowserShareMeta() ?? null
  const cloudSyncAvailable = browserProfile
    ? Boolean(getBrowserCloudToken() || canResumeBrowserCloud())
    : preferences.cloudSyncEnabled === true

  const clearCloudSyncError = useCallback(() => {
    setCloudSync((current) => current.error ? { ...current, error: null } : current)
  }, [])

  const cloudSyncCallerExpectsErrorRef = useRef(false)
  const syncCloudNow = useCallback((options: CloudSyncRunOptions = {}): Promise<CloudSyncResult | null> => {
    const silent = options.silent === true
    if (!silent) cloudSyncCallerExpectsErrorRef.current = true
    if (cloudSyncTaskRef.current) return cloudSyncTaskRef.current
    if (silent && typeof navigator !== 'undefined' && navigator.onLine === false) {
      deferredOfflineSyncRef.current = true
      return Promise.resolve(null)
    }
    cloudSyncCallerExpectsErrorRef.current = !silent
    deferredOfflineSyncRef.current = false
    setCloudSync((current) => ({
      ...current,
      syncing: true,
      progress: { message: '正在连接个人服务器', detail: '正在检查最新记录与附件索引…' },
      error: silent ? current.error : null,
    }))
    const task = (async () => {
      try {
        const result = await synchronizeCloud(
          (snapshot) => mergeLanSnapshot(snapshot, { fromCloud: true }),
          (progress) => setCloudSync((current) => ({ ...current, syncing: true, progress })),
          { prefetchDicom: options.prefetchDicom === true },
        )
        setCloudSync({
          syncing: false,
          progress: null,
          error: null,
          lastResult: { ...result, completedAt: Date.now(), silent },
        })
        return result
      } catch (error) {
        const message = error instanceof Error ? error.message : '云同步失败，请重试'
        const shouldSurface = cloudSyncCallerExpectsErrorRef.current
        setCloudSync((current) => ({
          ...current,
          syncing: false,
          progress: null,
          error: shouldSurface ? message : current.error,
        }))
        if (shouldSurface) throw error
        return null
      } finally {
        cloudSyncTaskRef.current = null
        cloudSyncCallerExpectsErrorRef.current = false
      }
    })()
    cloudSyncTaskRef.current = task
    return task
  }, [mergeLanSnapshot])

  useEffect(() => {
    if (!ready || !cloudSyncAvailable) return
    const currentProfile = getBrowserCloudProfile()
    const shareMeta = getBrowserShareMeta()
    const key = shareMeta
      ? `share:${currentProfile?.endpoint ?? ''}:${shareMeta.shareId}`
      : currentProfile
        ? `browser:${currentProfile.endpoint}:${currentProfile.username}`
        : 'native'
    if (autoSyncedKeyRef.current === key) return
    autoSyncedKeyRef.current = key
    void syncCloudNow({ silent: true })
  }, [ready, cloudSyncAvailable, syncCloudNow])

  useEffect(() => {
    if (!ready || !cloudSyncAvailable || typeof window === 'undefined') return
    const handleOnline = () => {
      if (!deferredOfflineSyncRef.current) return
      void syncCloudNow({ silent: true })
    }
    window.addEventListener('online', handleOnline)
    return () => window.removeEventListener('online', handleOnline)
  }, [ready, cloudSyncAvailable, syncCloudNow])

  useEffect(() => {
    const configured = isLlmConfigured(preferences.llm)
    if (!ready || !configured || processingOcrRef.current) return
    const nextJob = ocrJobsRef.current.find((job) => job.status === 'queued')
    if (!nextJob) return

    processingOcrRef.current = true
    void (async () => {
      let attempts = 0
      try {
        await updateOcrJob(nextJob.id, {
          status: 'processing',
          phase: preferences.localPrivacyOcrEnabled ? 'redacting' : 'recognizing',
          progress: 5,
          error: undefined,
        })
        const readyImage = await materializeStoredImage(nextJob.image)
        const durableImage = await persistStoredImage(readyImage)
        await updateOcrJob(nextJob.id, { image: durableImage, progress: 10 })
        const isPdf = readyImage.mimeType === 'application/pdf'
        let extractedText = ''
        if (preferences.localPrivacyOcrEnabled) {
          await updateOcrJob(nextJob.id, { phase: 'redacting', progress: 12 })
          extractedText = (await extractPrivacySafeText(readyImage)).text
          await updateOcrJob(nextJob.id, { phase: 'recognizing', progress: 35 })
        } else if (isPdf) {
          await updateOcrJob(nextJob.id, { phase: 'extracting', progress: 16 })
          extractedText = (await extractPdfText(readyImage)).text
          await updateOcrJob(nextJob.id, { phase: 'recognizing', progress: 28 })
        }
        const onAttempt = (attempt: number) => {
          attempts = attempt
          void updateOcrJob(nextJob.id, { attempts: attempt, phase: 'recognizing', progress: Math.min(55, 18 + attempt * 10) })
        }
        const result = preferences.localPrivacyOcrEnabled || isPdf
          ? await recognizeReportText(extractedText, readyImage.name, preferences.llm, onAttempt, vocabulary, preferences.locale)
          : await recognizeReport(readyImage, preferences.llm, onAttempt, vocabulary, preferences.locale)
        await updateOcrJob(nextJob.id, { attempts, phase: 'saving', progress: 78 })
        const domainRecords = await toDomainRecords(result, [durableImage], attempts, vocabulary)
        const domainEvents = domainRecords.map(eventForRecord).filter((event): event is TreatmentEvent => event !== null)
        await saveImportedRecords(domainRecords, domainEvents)
        await updateOcrJob(nextJob.id, {
          status: 'completed',
          phase: 'done',
          progress: 100,
          attempts,
          error: undefined,
          resultRecordIds: domainRecords.map((record) => record.id),
        })
        // Keep the completed item in this session for progress feedback, but do
        // not persist another full copy of its image across future launches.
        await repository.remove('ocrJob', nextJob.id)
      } catch (error) {
        await updateOcrJob(nextJob.id, {
          status: 'failed',
          phase: 'error',
          progress: 100,
          attempts,
          error: error instanceof Error ? error.message : '识别失败，请重试',
        })
      } finally {
        processingOcrRef.current = false
        setOcrJobs([...ocrJobsRef.current])
      }
    })()
  }, [ready, ocrJobs, preferences.llm, preferences.localPrivacyOcrEnabled, preferences.locale, vocabulary, saveImportedRecords, updateOcrJob])

  const ocrQueueStats = useMemo<OcrQueueStats>(() => {
    const total = ocrJobs.length
    const queued = ocrJobs.filter((job) => job.status === 'queued').length
    const processing = ocrJobs.filter((job) => job.status === 'processing').length
    const completed = ocrJobs.filter((job) => job.status === 'completed').length
    const failed = ocrJobs.filter((job) => job.status === 'failed').length
    const progress = total ? Math.round(ocrJobs.reduce((sum, job) => sum + job.progress, 0) / total) : 0
    return { total, queued, processing, completed, failed, progress }
  }, [ocrJobs])

  const value = useMemo<AppState>(() => ({
    ready,
    startupMessage,
    storageError,
    storageLabel: repository.native ? 'SQLite（本机）' : 'IndexedDB（浏览器）',
    events,
    chemotherapyTemplates,
    records,
    mriModels,
    reimbursementPlans,
    pins,
    ocrJobs,
    ocrQueueStats,
    preferences,
    vocabulary,
    saveEvent,
    saveEvents,
    deleteEvent,
    saveChemotherapyTemplate,
    reorderChemotherapyTemplates,
    deleteChemotherapyTemplate,
    saveRecord,
    organizeIndicators,
    getIndicatorInventory,
    reviewIndicatorMerges: reviewMerges,
    saveImportedRecords,
    rerecognizeRecord,
    deleteRecord,
    saveMriModel,
    deleteMriModel,
    unlinkMriModelFromRecord,
    saveReimbursementPlan,
    deleteReimbursementPlan,
    savePin,
    reorderPins,
    deletePin,
    savePreferences,
    restoreBackup,
    deduplicateImagesGlobally,
    createLanSnapshot: createLanSyncSnapshot,
    mergeLanSnapshot, previewLanSnapshot: previewLanSyncSnapshot, storeLanAsset, finalizeLanAssets,
    enqueueOcrImage,
    retryOcrJob,
    retryAllFailedOcrJobs,
    removeOcrJob,
    clearCompletedOcrJobs,
    cloudSyncAvailable,
    cloudSync,
    syncCloudNow,
    clearCloudSyncError,
    readOnlyShare,
  }), [ready, startupMessage, storageError, events, chemotherapyTemplates, records, mriModels, reimbursementPlans, pins, ocrJobs, ocrQueueStats, preferences, vocabulary, saveEvent, saveEvents, deleteEvent, saveChemotherapyTemplate, reorderChemotherapyTemplates, deleteChemotherapyTemplate, saveRecord, organizeIndicators, getIndicatorInventory, reviewMerges, saveImportedRecords, rerecognizeRecord, deleteRecord, saveMriModel, deleteMriModel, unlinkMriModelFromRecord, saveReimbursementPlan, deleteReimbursementPlan, savePin, reorderPins, deletePin, savePreferences, restoreBackup, deduplicateImagesGlobally, mergeLanSnapshot, storeLanAsset, finalizeLanAssets, enqueueOcrImage, retryOcrJob, retryAllFailedOcrJobs, removeOcrJob, clearCompletedOcrJobs, cloudSyncAvailable, cloudSync, syncCloudNow, clearCloudSyncError, readOnlyShare])

  return <AppContext.Provider value={value}>{children}</AppContext.Provider>
}

// Context and hook intentionally share a module so consumers receive one singleton.
// eslint-disable-next-line react-refresh/only-export-components
export function useApp() {
  const value = useContext(AppContext)
  if (!value) throw new Error('useApp 必须在 AppProvider 中使用')
  return value
}

// Optional variant for standalone preview components (e.g. OHIF viewer in isolated tests).
// eslint-disable-next-line react-refresh/only-export-components
export function useOptionalApp() {
  return useContext(AppContext)
}
