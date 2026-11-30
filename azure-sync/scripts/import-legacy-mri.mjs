import { createHash } from 'node:crypto'
import { pathToFileURL } from 'node:url'
import { TableClient } from '@azure/data-tables'
import { BlobServiceClient } from '@azure/storage-blob'
import { AzurePowerShellCredential } from '@azure/identity'

const DEVICE_ID = 'legacy-mri-import-v1'
const BATCH_SIZE = 40
const CONCURRENCY = 20
const IMPORTED_AT = '2026-11-27T00:00:00.000Z'

function hash(value) {
  return createHash('sha256').update(value).digest('hex')
}

function studyDate(value) {
  if (typeof value !== 'string' || !/^\d{8}$/.test(value)) throw new Error('Invalid study date')
  const date = `${value.slice(0, 4)}-${value.slice(4, 6)}-${value.slice(6, 8)}`
  if (new Date(`${date}T00:00:00.000Z`).toISOString().slice(0, 10) !== date) {
    throw new Error('Invalid study date')
  }
  return date
}

export function planLegacyManifest(document) {
  if (!document || !document.manifest || !document.blobs) return null
  const studies = document.manifest.studies
  if (!Array.isArray(studies) || studies.length !== 1) throw new Error('Invalid study manifest')
  const study = studies[0]
  const modalities = Array.isArray(study.Modalities) ? study.Modalities : [study.Modalities]
  if (!modalities.includes('MR')) return null
  if (modalities.length !== 1 || !/^\d+(?:\.\d+)+$/.test(study.StudyInstanceUID ?? '')) {
    throw new Error('Invalid MR study identity')
  }
  const date = studyDate(study.StudyDate)
  const references = []
  const seen = new Set()
  for (const [seriesIndex, series] of (study.series ?? []).entries()) {
    if (series.Modality !== 'MR' || !Array.isArray(series.instances)) {
      throw new Error('Invalid MR series')
    }
    for (const [instanceIndex, instance] of series.instances.entries()) {
      const key = typeof instance.url === 'string' ? instance.url.split('/').at(-1) : ''
      const blob = document.blobs[key]
      if (!/^[a-f0-9]{32}$/i.test(key ?? '')
        || !blob
        || seen.has(key)
        || instance.metadata?.StudyInstanceUID !== study.StudyInstanceUID
        || typeof blob.container !== 'string'
        || typeof blob.name !== 'string'
        || !Number.isSafeInteger(blob.size)
        || blob.size <= 0) {
        throw new Error('Unmatched MR instance')
      }
      seen.add(key)
      references.push({
        container: blob.container,
        name: blob.name,
        size: blob.size,
        imageName: `序列 ${seriesIndex + 1} · 影像 ${instanceIndex + 1}.dcm`,
      })
    }
  }
  if (!references.length || references.length !== Object.keys(document.blobs).length
    || (study.NumInstances !== undefined && references.length !== Number(study.NumInstances))) {
    throw new Error('Incomplete MR manifest')
  }
  return { uid: study.StudyInstanceUID, uidHash: hash(study.StudyInstanceUID), date, references }
}

const recordId = (plan) => `legacy-mri-${plan.uidHash.slice(0, 32)}`

export function legacyLabels(value) {
  const field = (item) => typeof item === 'string' ? item.trim() : ''
  return { examTitle: field(value?.title), bodyRegion: field(value?.bodyRegion) }
}

export function fillMissingLegacyLabels(record, labels) {
  return Object.fromEntries(Object.entries(labels).filter(([field, value]) => value
    && !record[field]?.trim()
    && (field !== 'examTitle' || record.reportType === 'MRI')))
}

export function buildLegacyRecord(plan, digests) {
  if (digests.length !== plan.references.length) throw new Error('Incomplete MR assets')
  const images = digests.map((digest, index) => ({
    id: `legacy-image-${hash(`${plan.uidHash}:${index}`).slice(0, 32)}`,
    assetId: `sha256:${digest}`,
    name: plan.references[index].imageName,
    mimeType: 'application/dicom',
    dataUrl: '',
    sha256: digest,
  }))
  return {
    id: recordId(plan),
    reportType: 'MRI',
    normalizedReportType: '磁共振（MRI）',
    ...fillMissingLegacyLabels({ reportType: 'MRI' }, plan.labels ?? {}),
    sampleDate: plan.date,
    indicators: [],
    images,
    linkedEventIds: [],
    fingerprint: `legacy-mri-v1:${plan.uidHash}`,
    ocrStatus: 'not_requested',
    ocrAttempts: 0,
    createdAt: `${plan.date}T00:00:00.000Z`,
    updatedAt: IMPORTED_AT,
  }
}

function change(kind, id, payload) {
  return {
    opId: hash(`${DEVICE_ID}:${kind}:${id}`),
    id,
    kind,
    updatedAt: IMPORTED_AT,
    payload,
  }
}

async function readJson(container, name) {
  return JSON.parse((await downloadBuffer(container.getBlobClient(name))).toString('utf8'))
}

async function curatedLabels(index, plan) {
  return readJson(index, `metadata/${plan.uidHash.slice(0, 32)}.json`)
    .then(legacyLabels)
    .catch((error) => {
      if (error?.statusCode === 404) return legacyLabels()
      throw error
    })
}

async function loadPlans(indexContainer) {
  const { generation } = await readJson(indexContainer, 'index.json')
  if (!/^[a-f0-9]{32}$/i.test(generation ?? '')) throw new Error('Invalid legacy index generation')
  const plans = []
  const ids = new Set()
  const prefix = `generations/${generation}/`
  for await (const blob of indexContainer.listBlobsFlat({ prefix })) {
    if (!/^[a-f0-9]{32}\.json$/i.test(blob.name.slice(prefix.length))) continue
    const plan = planLegacyManifest(await readJson(indexContainer, blob.name))
    if (!plan) continue
    if (ids.has(plan.uidHash) || blob.name !== `${prefix}${plan.uidHash.slice(0, 32)}.json`) {
      throw new Error('Invalid or duplicate MR study identity')
    }
    ids.add(plan.uidHash)
    plans.push(plan)
  }
  return plans.sort((a, b) => a.references.length - b.references.length || a.uidHash.localeCompare(b.uidHash))
}

async function backfillRecord(table, destination, plan, apply) {
  const partitionKey = 'carejournal'
  const id = recordId(plan)
  const rowKey = `entity:${hash(`record:${id}`)}`
  for (let attempt = 0; attempt < 8; attempt++) {
    const current = await table.getEntity(partitionKey, rowKey).catch((error) => {
      if (error?.statusCode !== 404) throw error
    })
    if (!current || current.deleted) return 'unmatched'
    if (current.id !== id || current.kind !== 'record' || !current.blobName || !current.etag) {
      throw new Error('Invalid current MR row')
    }
    if (!plan.labels.examTitle && !plan.labels.bodyRegion) return 'noLabels'
    const record = await readJson(destination, current.blobName)
    if (record.id !== id) throw new Error('Invalid current MR payload')
    const labels = fillMissingLegacyLabels(record, plan.labels)
    if (!Object.keys(labels).length) return 'unchanged'
    if (!apply) return 'pending'
    const updatedAt = new Date(Math.max(Date.now(), Date.parse(current.updatedAt) + 1 || 0,
      Date.parse(record.updatedAt) + 1 || 0)).toISOString()
    const json = JSON.stringify({ ...record, ...labels, updatedAt })
    const blobName = `entities/record/${hash(id)}/${hash(json)}.json`
    const blob = destination.getBlockBlobClient(blobName)
    await blob.uploadData(Buffer.from(json), {
      conditions: { ifNoneMatch: '*' },
      blobHTTPHeaders: { blobContentType: 'application/json; charset=utf-8' },
    }).catch((error) => {
      if (error?.statusCode !== 412) throw error
    })
    const head = await table.getEntity(partitionKey, 'head')
    const seq = Number(head.value) + 1
    const opId = hash(`legacy-mri-labels:${id}:${current.seq}:${JSON.stringify(labels)}`)
    const next = { partitionKey, rowKey, kind: 'record', id, seq, deleted: false, updatedAt, blobName }
    const journalKey = `change:${String(seq).padStart(20, '0')}`
    try {
      // Check the record as well as the journal head, so a concurrent edit or deletion wins the race.
      await table.submitTransaction([
        ['update', { partitionKey, rowKey: 'head', value: seq }, 'Replace', { etag: head.etag }],
        ['update', next, 'Replace', { etag: current.etag }],
        ['create', { ...next, rowKey: journalKey, opId }],
        ['create', { partitionKey, rowKey: `operation:${hash(`legacy-mri-labels:${opId}`)}`, seq }],
      ])
    } catch (error) {
      if ([409, 412].includes(error?.statusCode) && attempt < 7) continue
      throw error
    }
    const journal = await table.getEntity(partitionKey, journalKey)
    if (journal.id !== id || journal.blobName !== blobName
      || (await downloadBuffer(blob)).toString('utf8') !== json) {
      throw new Error('MR label change did not verify')
    }
    return 'updated'
  }
}

async function validateSources(plans, source) {
  const refs = new Map()
  for (const plan of plans) {
    for (const ref of plan.references) {
      const key = `${ref.container}\0${ref.name}`
      if (refs.has(key)) throw new Error('An MR instance belongs to multiple studies')
      refs.set(key, ref)
    }
  }
  const byContainer = new Map()
  for (const ref of refs.values()) byContainer.set(ref.container, source.getContainerClient(ref.container))
  const found = new Set()
  let containerIndex = 0
  for (const [name, container] of byContainer) {
    console.log(`Checking source container ${++containerIndex}/${byContainer.size}...`)
    for await (const page of container.listBlobsFlat().byPage({ maxPageSize: 500 })) {
      for (const blob of page.segment.blobItems) {
        const key = `${name}\0${blob.name}`
        const ref = refs.get(key)
        if (!ref) continue
        if (blob.properties.contentLength !== ref.size) throw new Error('MR source size mismatch')
        found.add(key)
      }
      console.log(`Validated ${found.size}/${refs.size} MR source files...`)
    }
  }
  if (found.size !== refs.size) throw new Error('MR source blob missing')
}

async function login(base) {
  const response = await fetch(`${base}/api/v1/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: process.env.SYNC_USERNAME, password: process.env.SYNC_PASSWORD }),
    signal: AbortSignal.timeout(30000),
  })
  if (!response.ok) throw new Error(`Login failed: HTTP ${response.status}`)
  const { token } = await response.json()
  if (typeof token !== 'string') throw new Error('Login token missing')
  return token
}

function cloudApi(base) {
  let token
  return async (path, method = 'GET', body) => {
    token ??= await login(base)
    const send = () => fetch(`${base}/api/v1/${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, ...(body ? { 'content-type': 'application/json' } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(240000),
    })
    let response = await send()
    if (response.status === 401) {
      token = await login(base)
      response = await send()
    }
    if (!response.ok) throw new Error(`Sync API failed: HTTP ${response.status}`)
    return response.json()
  }
}

async function push(api, changes) {
  if (!changes.length) return []
  const result = await api('sync', 'POST', { deviceId: DEVICE_ID, changes })
  if (!Array.isArray(result.committed) || result.committed.length !== changes.length) {
    throw new Error('Incomplete cloud sync response')
  }
  return result.committed
}

async function directAssetWriter(account, credentials, destination) {
  const table = new TableClient(
    `https://${account}.table.core.windows.net`,
    process.env.SYNC_TABLE_NAME || 'CJJournal',
    credentials,
  )
  const existing = new Set()
  for await (const entity of table.listEntities({
    queryOptions: {
      filter: "PartitionKey eq 'carejournal' and RowKey ge 'entity:' and RowKey lt 'entity;'",
    },
  })) {
    if (entity.kind === 'asset' && !entity.deleted && typeof entity.id === 'string') {
      existing.add(entity.id)
    }
  }
  console.log(`Found ${existing.size} previously indexed cloud assets.`)
  return async (changes) => {
    const pending = changes.filter((item) => !existing.has(item.id))
    for (let offset = 0; offset < pending.length; offset += 30) {
      const batch = pending.slice(offset, offset + 30)
      const names = await concurrentMap(batch, async (item) => {
        const json = JSON.stringify(item.payload)
        const name = `entities/asset/${hash(item.id)}/${hash(json)}.json`
        await destination.getBlockBlobClient(name).uploadData(Buffer.from(json), {
          blobHTTPHeaders: { blobContentType: 'application/json; charset=utf-8' },
          conditions: { ifNoneMatch: '*' },
        }).catch((error) => {
          if (error?.statusCode !== 412) throw error
        })
        return name
      }).catch((error) => {
        throw new Error('MR asset index payload upload failed', { cause: error })
      })
      for (let attempt = 0; attempt < 8; attempt++) {
        const head = await table.getEntity('carejournal', 'head').catch((error) => {
          throw new Error('MR asset index head read failed', { cause: error })
        })
        let seq = Number(head.value)
        const actions = [
          ['update', {
            partitionKey: 'carejournal', rowKey: 'head', value: seq + batch.length,
          }, 'Replace', { etag: head.etag }],
        ]
        batch.forEach((item, index) => {
          const next = ++seq
          const current = {
            partitionKey: 'carejournal',
            rowKey: `entity:${hash(`asset:${item.id}`)}`,
            kind: 'asset',
            id: item.id,
            seq: next,
            deleted: false,
            updatedAt: item.updatedAt,
            blobName: names[index],
          }
          actions.push(['upsert', current, 'Replace'])
          actions.push(['create', {
            partitionKey: 'carejournal',
            rowKey: `change:${String(next).padStart(20, '0')}`,
            seq: next,
            opId: item.opId,
            kind: 'asset',
            id: item.id,
            deleted: false,
            updatedAt: item.updatedAt,
            blobName: names[index],
          }])
          actions.push(['create', {
            partitionKey: 'carejournal',
            rowKey: `operation:${hash(`${DEVICE_ID}:${item.opId}`)}`,
            seq: next,
          }])
        })
        try {
          await table.submitTransaction(actions)
          break
        } catch (error) {
          if (![409, 412].includes(error?.statusCode) || attempt === 7) {
            throw new Error('MR asset index transaction failed', { cause: error })
          }
        }
      }
      for (const item of batch) existing.add(item.id)
    }
  }
}

async function concurrentMap(items, operation, concurrency = CONCURRENCY) {
  const results = new Array(items.length)
  let next = 0
  let failure
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (!failure && next < items.length) {
      const index = next++
      try {
        results[index] = await operation(items[index], index)
      } catch (error) {
        failure = error
      }
    }
  }))
  if (failure) throw failure
  return results
}

async function downloadBuffer(blob) {
  try {
    return await blob.downloadToBuffer()
  } catch {
    const response = await blob.download(0, undefined, { maxRetryRequests: 3 })
    if (!response.readableStreamBody) throw new Error('MR blob stream unavailable')
    const chunks = []
    for await (const chunk of response.readableStreamBody) chunks.push(chunk)
    return Buffer.concat(chunks)
  }
}

async function uploadInstance(ref, source, destination, ordinal) {
  let stage = 'download'
  try {
    const blob = source.getContainerClient(ref.container).getBlobClient(ref.name)
    const bytes = await downloadBuffer(blob)
    if (bytes.length !== ref.size) throw new Error('Downloaded MR size mismatch')
    const digest = hash(bytes)
    const target = destination.getBlockBlobClient(`assets/${digest}`)
    stage = 'upload'
    try {
      await target.uploadData(bytes, {
        conditions: { ifNoneMatch: '*' },
        blobHTTPHeaders: { blobContentType: 'application/dicom' },
      })
    } catch (error) {
      if (error?.statusCode !== 409 && error?.statusCode !== 412) throw error
      stage = 'verify-existing'
      const stored = await downloadBuffer(target)
      if (hash(stored) !== digest) throw new Error('Existing cloud asset has incorrect contents')
    }
    return digest
  } catch (error) {
    if (error?.message === 'Downloaded MR size mismatch'
      || error?.message === 'Existing cloud asset has incorrect contents') throw error
    throw new Error(`MR ${stage} request failed (image ${ordinal})`, { cause: error })
  }
}

async function importStudy(plan, source, destination, api, writeAssets) {
  const digests = []
  const pushed = new Set()
  for (let offset = 0; offset < plan.references.length; offset += BATCH_SIZE) {
    const refs = plan.references.slice(offset, offset + BATCH_SIZE)
    const batch = await concurrentMap(refs, (ref, index) =>
      uploadInstance(ref, source, destination, offset + index + 1))
    digests.push(...batch)
    const changes = []
    for (const digest of batch) {
      const id = `sha256:${digest}`
      if (pushed.has(id)) continue
      pushed.add(id)
      changes.push(change('asset', id, {
        id,
        name: `DICOM-${digest.slice(0, 16)}.dcm`,
        mimeType: 'application/dicom',
        dataUrl: '',
        sha256: digest,
        createdAt: IMPORTED_AT,
        updatedAt: IMPORTED_AT,
      }))
    }
    await writeAssets(changes)
    console.log(`  Synced ${digests.length}/${plan.references.length} DICOM assets...`)
  }
  const record = buildLegacyRecord(plan, digests)
  const [{ seq }] = await push(api, [change('record', record.id, record)])
  const page = await api(`sync?cursor=${seq - 1}&limit=1`)
  const pointer = page.changes?.[0]
  if (pointer?.id !== record.id || !pointer.payloadUrl) throw new Error('Imported record is missing from journal')
  const response = await fetch(pointer.payloadUrl, { signal: AbortSignal.timeout(30000) })
  if (!response.ok) throw new Error('Imported record payload is unavailable')
  const remote = await response.json()
  if (remote.id !== record.id || remote.images?.length !== record.images.length) {
    throw new Error('Imported record did not verify')
  }
}

async function main() {
  const apply = process.argv.includes('--apply')
  const direct = process.argv.includes('--direct-table')
  const backfill = process.argv.includes('--backfill-metadata')
  if (direct && !apply) throw new Error('Invalid import mode')
  const skipArg = process.argv.find((argument) => argument.startsWith('--skip-studies='))
  const skip = skipArg ? Number(skipArg.slice('--skip-studies='.length)) : 0
  if (!Number.isSafeInteger(skip) || skip < 0 || (skip && !apply)) {
    throw new Error('Invalid study offset')
  }
  const limitArg = process.argv.find((argument) => argument.startsWith('--limit-studies='))
  const limit = limitArg ? Number(limitArg.slice('--limit-studies='.length)) : undefined
  if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1)) {
    throw new Error('Invalid study limit')
  }
  const sourceAccount = process.env.LEGACY_STORAGE_ACCOUNT
  const targetAccount = process.env.SYNC_STORAGE_ACCOUNT
  const containerName = process.env.SYNC_BLOB_CONTAINER || 'carejournal'
  if (!sourceAccount || !targetAccount || sourceAccount === targetAccount) {
    throw new Error('Set distinct source and destination storage accounts')
  }
  const credentials = new AzurePowerShellCredential({ processTimeoutInMs: 30000 })
  const source = new BlobServiceClient(`https://${sourceAccount}.blob.core.windows.net`, credentials)
  const target = new BlobServiceClient(`https://${targetAccount}.blob.core.windows.net`, credentials)
  const destination = target.getContainerClient(containerName)
  console.log('Checking destination and reading legacy index...')
  if (!await destination.exists()) throw new Error('Destination container not initialized')
  const index = source.getContainerClient('mri-index')
  const plans = await loadPlans(index)
  if (!plans.length) throw new Error('No MR studies found')
  if (backfill) {
    if (direct || skip || limit !== undefined) throw new Error('Invalid metadata backfill options')
    const table = new TableClient(`https://${targetAccount}.table.core.windows.net`,
      process.env.SYNC_TABLE_NAME || 'CJJournal', credentials)
    const counts = { studies: plans.length, titles: 0, bodyRegions: 0, unmatched: 0, noLabels: 0, unchanged: 0, pending: 0, updated: 0 }
    await concurrentMap(plans, async (plan) => {
      plan.labels = await curatedLabels(index, plan)
      if (plan.labels.examTitle) counts.titles++
      if (plan.labels.bodyRegion) counts.bodyRegions++
      const state = await backfillRecord(table, destination, plan, apply)
      counts[state]++
    }, apply ? 1 : CONCURRENCY)
    console.log(JSON.stringify(counts))
    return
  }
  if (!apply) {
    console.log(`Checking source blobs for ${plans.length} MR studies...`)
    await validateSources(plans, source)
  }
  const assets = plans.reduce((sum, plan) => sum + plan.references.length, 0)
  const bytes = plans.reduce((sum, plan) => sum + plan.references.reduce((total, ref) => total + ref.size, 0), 0)
  console.log(`${apply ? 'Planned' : 'Validated'} ${plans.length} MR studies, ${assets} original DICOM files (${(bytes / 2 ** 30).toFixed(2)} GiB).`)
  if (!apply) return
  if (!process.env.SYNC_USERNAME || !process.env.SYNC_PASSWORD || !process.env.SYNC_SERVER_URL) {
    throw new Error('Set server URL and administrator credentials for import')
  }
  const api = cloudApi(process.env.SYNC_SERVER_URL.replace(/\/+$/, ''))
  const writeAssets = direct
    ? await directAssetWriter(targetAccount, credentials, destination)
    : (changes) => push(api, changes)
  if (skip >= plans.length) throw new Error('Invalid study offset')
  const selected = plans.slice(skip, limit === undefined ? undefined : skip + limit)
  for (const [ordinal, plan] of selected.entries()) {
    plan.labels = await curatedLabels(index, plan)
    await importStudy(plan, source, destination, api, writeAssets)
    console.log(`Verified MR study ${skip + ordinal + 1}/${plans.length} (${plan.references.length} images).`)
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    const code = /^[a-z0-9_-]{1,60}$/i.test(error?.code ?? '') ? error.code : 'unknown'
    const cause = /^[a-z0-9_-]{1,60}$/i.test(error?.cause?.code ?? '') ? error.cause.code : 'unknown'
    const causeName = /^[a-z0-9_-]{1,60}$/i.test(error?.cause?.name ?? '') ? error.cause.name : 'unknown'
    const frames = String(error?.stack ?? '').split('\n').slice(1, 4)
      .map((line) => /at (?:async )?([a-zA-Z0-9_.<>]+)/.exec(line)?.[1] ?? 'unknown')
      .join(' > ')
    const safeMessages = new Set([
      'Downloaded MR size mismatch',
      'Existing cloud asset has incorrect contents',
      'Incomplete cloud sync response',
      'Imported record is missing from journal',
      'Imported record payload is unavailable',
      'Imported record did not verify',
      'Incomplete MR assets',
      'MR source blob missing',
      'MR source size mismatch',
      'MR download request failed',
      'MR upload request failed',
      'MR verify-existing request failed',
      'MR asset index payload upload failed',
      'MR asset index head read failed',
      'MR asset index transaction failed',
    ])
    const safe = safeMessages.has(error?.message)
      || /^MR (?:download|upload|verify-existing) request failed \(image \d+\)$/.test(error?.message ?? '')
    console.error(`Legacy MR import stopped: ${safe
      || error?.message?.startsWith('Invalid ')
      || error?.message?.startsWith('Set ')
      || error?.message?.startsWith('No MR')
      ? `${error.message} (${causeName}, cause ${cause})`
      : `${error?.name ?? 'Error'} (status ${error?.statusCode ?? 'unknown'}, code ${code}, cause ${cause}, stack ${frames})`}`)
    process.exitCode = 1
  })
}
