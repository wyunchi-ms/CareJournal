import { render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AppProvider, useApp } from '../store/AppContext'
import * as browserCloudProfile from '../services/browserCloudProfile'
import * as cloudSync from '../services/cloudSync'
import { repository } from '../db/repository'
import type { ExamRecord } from '../types'

function Probe() {
  const { ready, records, cloudSyncAvailable, cloudSync: syncState } = useApp()
  return (
    <div>
      <span data-testid="ready">{String(ready)}</span>
      <span data-testid="available">{String(cloudSyncAvailable)}</span>
      <span data-testid="syncing">{String(syncState.syncing)}</span>
      <span data-testid="records">{records.map((r) => r.id).join(',')}</span>
    </div>
  )
}

afterEach(async () => {
  vi.restoreAllMocks()
  for (const kind of ['record', 'asset', 'event', 'syncTombstone', 'cloudOutbox', 'cloudSyncState', 'preferences'] as const) {
    await repository.replaceKind(kind, [])
  }
})

describe('AppProvider automatic cloud sync', () => {
  it('automatically syncs records on page load/refresh without prefetching DICOMs', async () => {
    vi.spyOn(browserCloudProfile, 'getBrowserCloudProfile').mockReturnValue({
      endpoint: 'https://sync.example.test',
      username: 'alice',
    })
    vi.spyOn(browserCloudProfile, 'getBrowserCloudToken').mockReturnValue('token-1')

    const syncedRecord: ExamRecord = {
      id: 'rec-auto-1',
      reportType: 'MRI',
      sampleDate: '2026-12-17',
      hospital: '示例医院',
      indicators: [],
      images: [{
        id: 'dcm-1',
        assetId: `sha256:${'a'.repeat(64)}`,
        name: 'slice1.dcm',
        mimeType: 'application/dicom',
        dataUrl: '',
        sha256: 'a'.repeat(64),
      }],
      linkedEventIds: [],
      fingerprint: 'fp-auto-1',
      ocrStatus: 'completed',
      ocrAttempts: 1,
      createdAt: '2026-12-17T00:00:00.000Z',
      updatedAt: '2026-12-17T00:00:00.000Z',
    }

    const syncSpy = vi.spyOn(cloudSync, 'synchronizeCloud').mockImplementation(async (merge, _report, options) => {
      expect(options?.prefetchDicom).toBe(false)
      await merge?.({
        version: 1,
        deviceName: 'CareJournal 云端',
        createdAt: '2026-12-17T00:00:00.000Z',
        events: [],
        chemotherapyTemplates: [],
        records: [syncedRecord],
        pins: [],
        reimbursementPlans: [],
        assets: [],
        tombstones: [],
      })
      return { sent: 0, received: 1, cursor: 1, skippedAssets: 0, dicom: { ready: 0, failed: 0 } }
    })

    render(<AppProvider><Probe /></AppProvider>)

    await waitFor(() => expect(screen.getByTestId('ready')).toHaveTextContent('true'))
    await waitFor(() => expect(syncSpy).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.getByTestId('records')).toHaveTextContent('rec-auto-1'))
    expect(screen.getByTestId('available')).toHaveTextContent('true')
    expect(screen.getByTestId('syncing')).toHaveTextContent('false')
  })
})
