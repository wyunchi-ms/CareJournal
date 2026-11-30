import type { TableClient, TransactionAction } from '@azure/data-tables'

const checkpointKey = 'head'
const recordPrefix = 'record:'
const journalPrefix = 'change:'
const maxJournalWindow = 1000
const maxRecordChanges = 20
const maxQueryCandidates = 500
const idPattern = '[a-zA-Z0-9:_-]{1,220}'
const cursorPattern = new RegExp(`^record:[0-9]{8}:${idPattern}$`)

type Keys = { partitionKey: string; rowKey: string }
type Checkpoint = { seq: number }
type Lookup = { recordKey: string }
type RecordChange = { id: string; seq: number; deleted: boolean; blobName?: string }
type RecordSummary = {
  id: string
  sampleDate: string
  reportType: string
  normalizedReportType: string
  examTitle?: string
  bodyRegion?: string
  hospital: string
  department: string
  modality: string
  attachmentCount: number
  hasDicom: boolean
}
type RecordRow = RecordSummary & {
  typeKey: string
  originalTypeKey: string
  hospitalKey: string
  departmentKey: string
  indicatorNames: string
}

type Query = {
  from?: string
  to?: string
  type?: string
  hospital?: string
  department?: string
  modality?: string
  keyword?: string
  hasAttachment?: boolean
  hasDicom?: boolean
  cursor?: string
  limit: number
}

const quote = (value: string) => `'${value.replaceAll("'", "''")}'`
const changeKey = (seq: number) => `${journalPrefix}${String(seq).padStart(20, '0')}`
const reverseDate = (date: string) => String(99999999 - Number(date.replaceAll('-', ''))).padStart(8, '0')
const lookupKey = (id: string) => `lookup:${id}`
const normalized = (value: string) => value.normalize('NFKC').trim().toLowerCase()
const object = (value: unknown) => value && typeof value === 'object' ? value as Record<string, unknown> : {}
const text = (value: unknown, limit = 512) => typeof value === 'string' ? value.trim().slice(0, limit) : ''
const hasStatus = (error: unknown, code: number) =>
  Boolean(error && typeof error === 'object' && 'statusCode' in error && error.statusCode === code)

function isDate(value: string) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || value.startsWith('0000-')) return false
  const date = new Date(value)
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value
}

function modalityOf(value: string) {
  const name = normalized(value)
  if (/\bmr(?:i)?\b|磁共振|核磁/.test(name)) return 'MRI'
  if (/\bpet\b/.test(name)) return 'PET'
  if (/\bspect\b/.test(name)) return 'SPECT'
  if (/\bct\b|断层扫描/.test(name)) return 'CT'
  if (/\bus\b|超声|彩超|b超/.test(name)) return 'US'
  if (/\b(?:xr|x[- ]?ray|dx|cr|dr)\b|x[ -]?线|放射摄影/.test(name)) return 'XR'
  return ''
}

export function projectRecord(id: string, value: unknown): RecordRow {
  const record = object(value)
  const sampleDate = text(record.sampleDate, 32).match(/^\d{4}-\d{2}-\d{2}(?=$|T)/)?.[0] ?? ''
  const reportType = text(record.reportType)
  const normalizedReportType = text(record.normalizedReportType) || reportType
  const examTitle = text(record.examTitle)
  const bodyRegion = text(record.bodyRegion)
  const hospital = text(record.hospital)
  const department = text(record.department)
  const images = Array.isArray(record.images) ? record.images : []
  const indicators = Array.isArray(record.indicators) ? record.indicators : []
  const indicatorNames = [...new Set(indicators.flatMap((indicator) => {
    const item = object(indicator)
    return [text(item.rawName, 128), text(item.normalizedName, 128), text(item.normalizedCode, 128)].filter(Boolean)
  }))].join('\n').slice(0, 8192)
  return {
    id, sampleDate: isDate(sampleDate) ? sampleDate : '', reportType, normalizedReportType,
    ...(examTitle ? { examTitle } : {}),
    ...(bodyRegion ? { bodyRegion } : {}),
    hospital, department, modality: modalityOf(normalizedReportType) || modalityOf(reportType),
    attachmentCount: images.length,
    hasDicom: images.some((image) => {
      const { mimeType, name } = object(image)
      return normalized(text(mimeType)) === 'application/dicom' || /\.(?:dcm|dicom)$/i.test(text(name))
    }),
    typeKey: normalized(normalizedReportType),
    originalTypeKey: normalized(reportType),
    hospitalKey: normalized(hospital),
    departmentKey: normalized(department),
    indicatorNames,
  }
}

export function parseRecordQuery(value: unknown): Query | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return
  const body = object(value)
  const keys = ['from', 'to', 'type', 'hospital', 'department', 'modality', 'keyword', 'hasAttachment', 'hasDicom', 'cursor', 'limit']
  if (Object.keys(body).some((key) => !keys.includes(key))) return
  for (const key of ['from', 'to'] as const) {
    if (body[key] !== undefined && (typeof body[key] !== 'string' || !isDate(body[key]))) return
  }
  const { from, to, limit = 50, cursor, hasAttachment, hasDicom } = body
  if (typeof from === 'string' && typeof to === 'string' && from > to) return
  if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > 100) return
  if (cursor !== undefined && (typeof cursor !== 'string' || !cursorPattern.test(cursor))) return
  if (hasAttachment !== undefined && typeof hasAttachment !== 'boolean') return
  if (hasDicom !== undefined && typeof hasDicom !== 'boolean') return
  const query: Query = { from: from as string | undefined, to: to as string | undefined, cursor, hasAttachment, hasDicom, limit }
  for (const key of ['type', 'hospital', 'department', 'modality', 'keyword'] as const) {
    const raw = body[key]
    if (raw === undefined) continue
    if (typeof raw !== 'string' || raw.length > 200) return
    const input = normalized(raw)
    if (!input) continue
    if (key === 'modality') {
      const modality = modalityOf(input)
      if (!modality) return
      query.modality = modality
    } else {
      query[key] = input
    }
  }
  return query
}

export function recordFilter(partitionKey: string, query: Query) {
  const first = query.to ? `${recordPrefix}${reverseDate(query.to)}:` : recordPrefix
  const end = query.from ? `${recordPrefix}${reverseDate(query.from)};`
    : query.to ? `${recordPrefix}99999999:` : 'record;'
  const conditions = [
    `PartitionKey eq ${quote(partitionKey)}`,
    `RowKey ge ${quote(first)}`,
    `RowKey lt ${quote(end)}`,
  ]
  if (query.cursor) conditions.push(`RowKey gt ${quote(query.cursor)}`)
  if (query.type) conditions.push(`(typeKey eq ${quote(query.type)} or originalTypeKey eq ${quote(query.type)})`)
  if (query.hospital) conditions.push(`hospitalKey eq ${quote(query.hospital)}`)
  if (query.department) conditions.push(`departmentKey eq ${quote(query.department)}`)
  if (query.modality) conditions.push(`modality eq ${quote(query.modality)}`)
  if (query.hasAttachment !== undefined) conditions.push(`attachmentCount ${query.hasAttachment ? 'gt' : 'eq'} 0`)
  if (query.hasDicom !== undefined) conditions.push(`hasDicom eq ${query.hasDicom}`)
  return conditions.join(' and ')
}

export function matchesKeyword(row: RecordRow, keyword: string | undefined) {
  if (!keyword) return true
  const regionLabel = row.bodyRegion === 'head' ? '头颅' : row.bodyRegion === 'spine' ? '脊柱' : ''
  const fields = [row.reportType, row.normalizedReportType, row.examTitle, row.bodyRegion, regionLabel, row.hospital, row.department, row.modality, row.indicatorNames]
  const searchable = normalized(fields.join(' '))
  return keyword.split(/\s+/).every((term) => searchable.includes(term))
}

export class RecordIndex {
  private initialized?: Promise<void>

  constructor(
    private readonly journal: TableClient,
    private readonly index: TableClient,
    private readonly partitionKey: string,
    private readonly readPayload: (blobName: string) => Promise<unknown>,
  ) {}

  async catchUp() {
    const { journal, index, partitionKey } = this
    this.initialized ??= index.createTable().then(() => undefined).catch((error: unknown) => {
      if (hasStatus(error, 409)) return
      this.initialized = undefined
      throw error
    })
    await this.initialized
    const [checkpoint, head] = await Promise.all([
      index.getEntity<Checkpoint>(partitionKey, checkpointKey).catch((error: unknown) => {
        if (!hasStatus(error, 404)) throw error
      }),
      journal.getEntity<{ value: number }>(partitionKey, checkpointKey).catch((error: unknown) => {
        if (!hasStatus(error, 404)) throw error
      }),
    ])
    const through = checkpoint?.seq ?? 0
    const target = head?.value ?? 0
    if (through >= target) return { indexedThrough: through, journalThrough: target, ready: true }

    const upper = Math.min(target, through + maxJournalWindow)
    const changes = journal.listEntities<RecordChange>({
      queryOptions: {
        filter: `PartitionKey eq ${quote(partitionKey)} and RowKey ge '${changeKey(through + 1)}' and RowKey le '${changeKey(upper)}' and kind eq 'record'`,
      },
    })
    const latest = new Map<string, RecordChange>()
    let count = 0
    let next = upper
    for await (const change of changes) {
      latest.set(change.id, change)
      if (++count === maxRecordChanges) {
        next = change.seq
        break
      }
    }
    const updates = await Promise.all([...latest.values()].map(async (change): Promise<TransactionAction[]> => {
      const key = lookupKey(change.id)
      if (!change.deleted && !change.blobName) throw new Error('Missing record index source')
      const [previous, payload] = await Promise.all([
        index.getEntity<Lookup>(partitionKey, key).catch((error: unknown) => {
          if (!hasStatus(error, 404)) throw error
        }),
        change.blobName && !change.deleted ? this.readPayload(change.blobName) : undefined,
      ])
      if (change.deleted) {
        return previous ? [['delete', { partitionKey, rowKey: previous.recordKey }], ['delete', { partitionKey, rowKey: key }]] : []
      }
      const row = projectRecord(change.id, payload)
      const rowKey = `${recordPrefix}${row.sampleDate ? reverseDate(row.sampleDate) : '99999999'}:${change.id}`
      const actions: TransactionAction[] = []
      if (previous && previous.recordKey !== rowKey) actions.push(['delete', { partitionKey, rowKey: previous.recordKey }])
      actions.push(
        ['upsert', { ...row, partitionKey, rowKey }, 'Replace'],
        ['upsert', { partitionKey, rowKey: key, recordKey: rowKey }, 'Replace'],
      )
      return actions
    }))
    const actions = updates.flat()
    const nextCheckpoint = { partitionKey, rowKey: checkpointKey, seq: next } satisfies Keys & Checkpoint
    // Put the compare-and-swap first so a competing backfill cannot replay stale rows.
    actions.unshift(checkpoint
      ? ['update', nextCheckpoint, 'Replace', { etag: checkpoint.etag }]
      : ['create', nextCheckpoint])
    try {
      await index.submitTransaction(actions)
    } catch (error) {
      if (!hasStatus(error, 409) && !hasStatus(error, 412)) throw error
      return { indexedThrough: through, journalThrough: target, ready: false }
    }
    return { indexedThrough: next, journalThrough: target, ready: next === target }
  }

  async query(query: Query) {
    const records: RecordSummary[] = []
    const rows = this.index.listEntities<RecordRow>({
      queryOptions: { filter: recordFilter(this.partitionKey, query) },
    })
    let cursor = ''
    let checked = 0
    for await (const row of rows) {
      if (!row.rowKey) continue
      if (records.length === query.limit || checked === maxQueryCandidates) return { records, nextCursor: cursor }
      cursor = row.rowKey
      checked += 1
      if (!matchesKeyword(row, query.keyword)) continue
      const {
        id, sampleDate, reportType, normalizedReportType, examTitle, bodyRegion, hospital, department, modality, attachmentCount, hasDicom,
      } = row
      records.push({ id, sampleDate, reportType, normalizedReportType, examTitle, bodyRegion, hospital, department, modality, attachmentCount, hasDicom })
    }
    return { records, nextCursor: null }
  }
}
