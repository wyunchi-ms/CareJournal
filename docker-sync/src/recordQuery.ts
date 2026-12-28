const recordPrefix = 'record:'
const idPattern = '[a-zA-Z0-9:_-]{1,220}'
const cursorPattern = new RegExp(`^record:[0-9]{8}:${idPattern}$`)

export type RecordSummary = {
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

export type RecordIndexRow = RecordSummary & {
  sortKey: string
  typeKey: string
  originalTypeKey: string
  hospitalKey: string
  departmentKey: string
  indicatorNames: string
}

export type RecordQuery = {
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

const normalized = (value: string) => value.normalize('NFKC').trim().toLowerCase()
const asObject = (value: unknown) => value && typeof value === 'object' ? value as Record<string, unknown> : {}
const text = (value: unknown, limit = 512) => typeof value === 'string' ? value.trim().slice(0, limit) : ''

export const reverseDate = (date: string) => String(99999999 - Number(date.replaceAll('-', ''))).padStart(8, '0')

function isDate(value: string) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || value.startsWith('0000-')) return false
  const date = new Date(value)
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value
}

export function modalityOf(value: string) {
  const name = normalized(value)
  if (/\bmr(?:i)?\b|磁共振|核磁/.test(name)) return 'MRI'
  if (/\bpet\b/.test(name)) return 'PET'
  if (/\bspect\b/.test(name)) return 'SPECT'
  if (/\bct\b|断层扫描/.test(name)) return 'CT'
  if (/\bus\b|超声|彩超|b超/.test(name)) return 'US'
  if (/\b(?:xr|x[- ]?ray|dx|cr|dr)\b|x[ -]?线|放射摄影/.test(name)) return 'XR'
  return ''
}

export function projectRecord(id: string, value: unknown): RecordIndexRow {
  const record = asObject(value)
  const rawDate = text(record.sampleDate, 32).match(/^\d{4}-\d{2}-\d{2}(?=$|T)/)?.[0] ?? ''
  const sampleDate = isDate(rawDate) ? rawDate : ''
  const reportType = text(record.reportType)
  const normalizedReportType = text(record.normalizedReportType) || reportType
  const examTitle = text(record.examTitle)
  const bodyRegion = text(record.bodyRegion)
  const hospital = text(record.hospital)
  const department = text(record.department)
  const images = Array.isArray(record.images) ? record.images : []
  const indicators = Array.isArray(record.indicators) ? record.indicators : []
  const indicatorNames = [...new Set(indicators.flatMap((indicator) => {
    const item = asObject(indicator)
    return [text(item.rawName, 128), text(item.normalizedName, 128), text(item.normalizedCode, 128)].filter(Boolean)
  }))].join('\n').slice(0, 8192)

  return {
    id,
    sortKey: `${recordPrefix}${sampleDate ? reverseDate(sampleDate) : '99999999'}:${id}`,
    sampleDate,
    reportType,
    normalizedReportType,
    ...(examTitle ? { examTitle } : {}),
    ...(bodyRegion ? { bodyRegion } : {}),
    hospital,
    department,
    modality: modalityOf(normalizedReportType) || modalityOf(reportType),
    attachmentCount: images.length,
    hasDicom: images.some((image) => {
      const { mimeType, name } = asObject(image)
      return normalized(text(mimeType)) === 'application/dicom' || /\.(?:dcm|dicom)$/i.test(text(name))
    }),
    typeKey: normalized(normalizedReportType),
    originalTypeKey: normalized(reportType),
    hospitalKey: normalized(hospital),
    departmentKey: normalized(department),
    indicatorNames,
  }
}

export function parseRecordQuery(value: unknown): RecordQuery | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return
  const body = asObject(value)
  const allowedKeys = ['from', 'to', 'type', 'hospital', 'department', 'modality', 'keyword', 'hasAttachment', 'hasDicom', 'cursor', 'limit']
  if (Object.keys(body).some((key) => !allowedKeys.includes(key))) return
  for (const key of ['from', 'to'] as const) {
    if (body[key] !== undefined && (typeof body[key] !== 'string' || !isDate(body[key]))) return
  }
  const { from, to, limit = 50, cursor, hasAttachment, hasDicom } = body
  if (typeof from === 'string' && typeof to === 'string' && from > to) return
  if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > 100) return
  if (cursor !== undefined && (typeof cursor !== 'string' || !cursorPattern.test(cursor))) return
  if (hasAttachment !== undefined && typeof hasAttachment !== 'boolean') return
  if (hasDicom !== undefined && typeof hasDicom !== 'boolean') return

  const query: RecordQuery = {
    from: from as string | undefined,
    to: to as string | undefined,
    cursor,
    hasAttachment,
    hasDicom,
    limit,
  }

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

export function matchesKeyword(row: RecordIndexRow, keyword: string | undefined) {
  if (!keyword) return true
  const regionLabel = row.bodyRegion === 'head' ? '头颅' : row.bodyRegion === 'spine' ? '脊柱' : ''
  const fields = [
    row.reportType,
    row.normalizedReportType,
    row.examTitle ?? '',
    row.bodyRegion ?? '',
    regionLabel,
    row.hospital,
    row.department,
    row.modality,
    row.indicatorNames,
  ]
  const searchable = normalized(fields.join(' '))
  return keyword.split(/\s+/).every((term) => searchable.includes(term))
}
