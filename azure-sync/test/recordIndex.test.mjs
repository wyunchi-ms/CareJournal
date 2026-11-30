import assert from 'node:assert/strict'
import { test } from 'node:test'
import { matchesKeyword, parseRecordQuery, projectRecord, recordFilter, RecordIndex } from '../dist/recordIndex.js'

test('combines inclusive calendar dates, escaped exact fields, and attachment filters', () => {
  const query = parseRecordQuery({
    from: '2024-02-29', to: '2024-03-01', type: 'ＭＲＩ', hospital: " St. Mary's ",
    department: 'Radiology', modality: 'MR', hasAttachment: true, hasDicom: false,
  })
  assert.equal(recordFilter('carejournal', query),
    "PartitionKey eq 'carejournal' and RowKey ge 'record:79759698:' and RowKey lt 'record:79759770;'"
    + " and (typeKey eq 'mri' or originalTypeKey eq 'mri') and hospitalKey eq 'st. mary''s'"
    + " and departmentKey eq 'radiology' and modality eq 'MRI' and attachmentCount gt 0 and hasDicom eq false")
  for (const invalid of [
    { from: '2025-02-29' }, { from: '2024-03-01', to: '2024-02-29' },
    { hasDicom: 'false' }, { cursor: 'lookup:abc' }, { limit: 101 }, { typo: true },
  ]) assert.equal(parseRecordQuery(invalid), undefined)
})

test('projects searchable metadata without copying report text, measurements, or original files', () => {
  const row = projectRecord('exam-1', {
    sampleDate: '2024-03-01T10:00:00Z', normalizedReportType: 'PET-CT', hospital: 'Clinical Center',
    indicators: [{ normalizedName: 'Hemoglobin', normalizedCode: 'HGB', rawValue: 'PRIVATE' }],
    images: [{ name: 'image.DCM', dataUrl: 'PRIVATE' }], summary: 'PRIVATE',
  })

  assert.equal(row.sampleDate, '2024-03-01')
  assert.equal(row.modality, 'PET')
  assert.equal(row.hasDicom, true)
  assert.equal(matchesKeyword(row, 'clinical hgb'), true)
  assert.equal(matchesKeyword(row, 'clinical unknown'), false)
  assert.doesNotMatch(JSON.stringify(row), /PRIVATE/)
})

test('matches curated MRI names and body regions without changing the report category', () => {
  const row = projectRecord('exam-mri', {
    reportType: 'MRI', normalizedReportType: '磁共振（MRI）', examTitle: ' Follow-up ', bodyRegion: 'spine',
  })
  assert.equal(row.examTitle, 'Follow-up')
  assert.equal(row.modality, 'MRI')
  assert.equal(matchesKeyword(row, 'follow-up 脊柱'), true)
})

function memoryTable() {
  const rows = new Map()
  let version = 0
  return {
    rows,
    async createTable() {},
    async getEntity(_partition, rowKey) {
      if (!rows.has(rowKey)) throw { statusCode: 404 }
      return rows.get(rowKey)
    },
    async *listEntities({ queryOptions: { filter } }) {
      const ranges = [...filter.matchAll(/RowKey (ge|gt|le|lt) '([^']+)'/g)]
      const match = (key, op, boundary) => (
        op === 'ge' ? key >= boundary : op === 'gt' ? key > boundary : op === 'le' ? key <= boundary : key < boundary
      )
      for (const key of [...rows.keys()].sort()) {
        const row = rows.get(key)
        if (ranges.every(([, op, boundary]) => match(key, op, boundary))
          && (!filter.includes("kind eq 'record'") || row.kind === 'record')) yield { rowKey: key, ...row }
      }
    },
    async submitTransaction(actions) {
      const [operation, marker, , options] = actions[0]
      const checkpoint = rows.get(marker.rowKey)
      if (operation === 'create' && checkpoint) throw { statusCode: 409 }
      if (operation === 'update' && checkpoint?.etag !== options.etag) throw { statusCode: 412 }
      for (const [action, row] of actions) {
        if (action === 'delete') rows.delete(row.rowKey)
        else rows.set(row.rowKey, { ...row, etag: String(++version) })
      }
    },
  }
}

test('backfills existing records, pages newest first, then handles moves and deletions', async () => {
  const journal = memoryTable()
  const index = memoryTable()
  const payloads = { old: { sampleDate: '2024-02-29' }, newer: { sampleDate: '2024-03-01' }, moved: { sampleDate: '2024-03-02' } }
  const read = []
  const append = (seq, change) => {
    journal.rows.set(`change:${String(seq).padStart(20, '0')}`, { seq, ...change })
    journal.rows.set('head', { value: seq })
  }
  append(1, { kind: 'record', id: 'one', blobName: 'old' })
  append(2, { kind: 'asset', id: 'asset', blobName: 'ignored' })
  append(3, { kind: 'record', id: 'two', blobName: 'newer' })
  const records = new RecordIndex(journal, index, 'carejournal', async (name) => {
    read.push(name)
    return payloads[name]
  })
  const results = await Promise.all([records.catchUp(), records.catchUp()])
  assert.equal(results.filter((item) => item.ready).length, 1)
  const first = await records.query(parseRecordQuery({ limit: 1 }))
  assert.deepEqual(first.records.map(({ id }) => id), ['two'])
  const second = await records.query(parseRecordQuery({ limit: 1, cursor: first.nextCursor }))
  assert.deepEqual(second.records.map(({ id }) => id), ['one'])
  assert.equal(second.nextCursor, null)
  append(4, { kind: 'record', id: 'one', blobName: 'moved' })
  append(5, { kind: 'record', id: 'two', deleted: true })
  assert.deepEqual(await records.catchUp(), { indexedThrough: 5, journalThrough: 5, ready: true })
  assert.deepEqual((await records.query(parseRecordQuery({}))).records.map(({ id, sampleDate }) => [id, sampleDate]), [['one', '2024-03-02']])
  assert.equal(read.includes('ignored'), false)
})

test('checkpoints empty asset-only windows and resumes indexing from the next sequence', async () => {
  const journal = memoryTable()
  const index = memoryTable()
  journal.rows.set('head', { value: 1001 })
  journal.rows.set('change:00000000000000001000', { seq: 1000, kind: 'asset' })
  journal.rows.set('change:00000000000000001001', { seq: 1001, kind: 'record', id: 'later', blobName: 'payload' })
  const records = new RecordIndex(journal, index, 'carejournal', async () => ({ sampleDate: '2026-03-01' }))
  assert.deepEqual(await records.catchUp(), { indexedThrough: 1000, journalThrough: 1001, ready: false })
  assert.deepEqual(await records.catchUp(), { indexedThrough: 1001, journalThrough: 1001, ready: true })
  assert.deepEqual((await records.query(parseRecordQuery({}))).records.map(({ id }) => id), ['later'])
})
