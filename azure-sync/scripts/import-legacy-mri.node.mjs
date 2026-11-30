import assert from 'node:assert/strict'
import { test } from 'node:test'
import { buildLegacyRecord, fillMissingLegacyLabels, legacyLabels, planLegacyManifest } from './import-legacy-mri.mjs'

function manifest(modality = 'MR') {
  const uid = '1.2.840.113619.2.1'
  return {
    blobs: {
      aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa: { container: 'images', name: 'study/a.dcm', size: 12 },
      bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb: { container: 'images', name: 'study/b', size: 14 },
    },
    manifest: {
      studies: [{
        StudyInstanceUID: uid,
        StudyDate: '20250809',
        Modalities: [modality],
        NumInstances: 2,
        PatientName: 'PRIVATE',
        StudyDescription: 'PRIVATE REPORT',
        series: [{
          Modality: modality,
          instances: [
            { url: '/images/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', metadata: { StudyInstanceUID: uid } },
            { url: '/images/bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', metadata: { StudyInstanceUID: uid } },
          ],
        }],
      }],
    },
  }
}

test('maps an MR manifest in instance order without copying patient or report fields', () => {
  const plan = planLegacyManifest(manifest())
  assert.equal(plan.references.length, 2)
  assert.deepEqual(plan.references.map(({ name }) => name), ['study/a.dcm', 'study/b'])
  const record = buildLegacyRecord(plan, ['a'.repeat(64), 'b'.repeat(64)])
  assert.equal(record.reportType, 'MRI')
  assert.equal(record.sampleDate, '2025-08-09')
  assert.equal(record.images[1].assetId, `sha256:${'b'.repeat(64)}`)
  assert.ok(!JSON.stringify(record).includes('PRIVATE'))
  assert.deepEqual(record, buildLegacyRecord(plan, ['a'.repeat(64), 'b'.repeat(64)]))
})

test('skips non-MR studies and rejects incomplete MR image associations', () => {
  assert.equal(planLegacyManifest(manifest('CT')), null)
  const incomplete = manifest()
  incomplete.manifest.studies[0].series[0].instances.pop()
  assert.throws(() => planLegacyManifest(incomplete), /Incomplete MR manifest/)
  const wrongStudy = manifest()
  wrongStudy.manifest.studies[0].series[0].instances[0].metadata.StudyInstanceUID = '1.2.3'
  assert.throws(() => planLegacyManifest(wrongStudy), /Unmatched MR instance/)
})

test('imports curated title and anatomy without treating the legacy location as anatomy or overwriting edits', () => {
  const plan = planLegacyManifest(manifest())
  plan.labels = legacyLabels({ title: ' Follow-up ', bodyRegion: ' Head ', location: 'Not anatomy' })
  const record = buildLegacyRecord(plan, ['a'.repeat(64), 'b'.repeat(64)])
  assert.equal(record.examTitle, 'Follow-up')
  assert.equal(record.bodyRegion, 'Head')
  assert.deepEqual(fillMissingLegacyLabels(record, plan.labels), {})
  assert.deepEqual(fillMissingLegacyLabels({ reportType: 'MRI', examTitle: 'Edited' }, plan.labels), { bodyRegion: 'Head' })
  assert.deepEqual(fillMissingLegacyLabels({ reportType: 'User report name', bodyRegion: 'Edited' }, plan.labels), {})
  assert.deepEqual(legacyLabels({ location: 'Not anatomy' }), { examTitle: '', bodyRegion: '' })
})
