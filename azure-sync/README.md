# CareJournal personal cloud sync API

This Azure Functions v4 project is the first self-hosted cloud-sync backend for CareJournal. It is designed for one account shared by that account's devices. It does not provide account registration or multi-user tenancy.

## Data layout

- Azure Table Storage contains the monotonically sequenced change journal, current entity pointers, and idempotency keys.
- Azure Blob Storage keeps versioned JSON entity payloads and original media in a private container. The API issues short-lived, blob-scoped user-delegation SAS URLs so clients can transfer large media directly.
- The Android app keeps the username, password, and server URL encrypted with an Android Keystore AES-GCM key. The server requires HTTPS except for localhost development.
- Data is protected by Azure Storage's server-side encryption and TLS; this version does not provide client-side end-to-end encryption. The server/storage administrator can access stored data.

## Configure and run locally

Use Node.js 20 or later and Azure Functions Core Tools v4. Create `local.settings.json` from `local.settings.example.json`; do not commit it. For local storage emulation, set `AzureWebJobsStorage` to a local Azurite connection string and authenticate the Azure SDK with `az login` for the data Storage account.

Set `SYNC_USERNAME`, `SYNC_PASSWORD` (at least 16 characters), `SYNC_JWT_SECRET` (at least 32 random bytes), and `SYNC_STORAGE_ACCOUNT`. Configure `SYNC_BLOB_CONTAINER`, `SYNC_TABLE_NAME`, and `CORS_ORIGINS` as needed. `CORS_ORIGINS` is a comma-separated allowlist; include the app's actual WebView origin and any browser origin used for development. Blob Storage CORS must separately allow `GET`, `PUT`, and `OPTIONS` from those origins and permit the `x-ms-version`, `x-ms-blob-content-type`, and `content-type` request headers for direct SAS transfers.

```powershell
npm ci
npm run build
npm start
```

The local API base path is `http://localhost:7071/api/v1`. `GET /health` checks the HTTP host; authenticated operations initialize the configured Table and private Blob container on first use.

The [OpenAPI contract](web/openapi.yaml), served at `/api/v1/openapi.yaml`, documents the storage-independent client protocol. A compatible endpoint can be hosted anywhere over HTTPS; the URL configured in CareJournal must not include `/api/v1`. Allow the web app's origin on the API and on any separate attachment or payload origin.

## Deploy to Azure

Create a Function App and its separate Functions host-storage account, then publish this directory with Core Tools:

```powershell
npm ci
npm run build
func azure functionapp publish <function-app-name>
```

Enable a system-assigned managed identity on the Function App. Grant it `Storage Table Data Contributor`, `Storage Blob Data Contributor`, and `Storage Blob Delegator` on the sync Storage account. Configure the Functions host storage using the Azure Functions identity-based connection settings and the runtime-required host-storage data roles. Set the application settings listed above in Function App configuration; keep the password and JWT secret in protected application settings or a secret store, never in source control or build output. Set the Function App's CORS allowlist and the sync Storage account's Blob CORS rules before using the Android client.

The Azure Functions host storage is distinct from the sync data storage so the runtime's host access does not require sharing a storage account key with the API. Review Azure costs, region, retention, backup, network, and access policies before storing medical data.

## Client behavior and current limits

The Android and HarmonyOS Settings pages accept the HTTPS Function App base URL, username, and password. Saving tests login and stores the credentials locally; **立即云同步** uploads queued changes (deduplicating already-uploaded media via `POST /blobs/upload-batch`) and pulls structured records only. New devices bootstrap from `GET /sync/snapshot` (falling back to `GET /sync` on older servers) and incremental pulls use `includePayload=true&compact=true&excludeDeviceId=...` to avoid per-entity round trips and skip redundant self-pulls when `POST /sync` reports `hasRemoteChanges: false`. LAN sync remains independent. Opening a cloud-backed report or DICOM study fetches media on demand (batch-signing SAS URLs via `POST /blobs/download-urls`) and stores a local cached copy; Settings also offers an explicit **离线缓存影像** action when full offline DICOM pre-caching is desired.

### Full browser workspace

Build from the repository root with `npm run build:browser` and copy the contents of `dist-browser` into `azure-sync/browser` before publishing. Open `/api/v1/app/` with the trailing slash. The browser build uses the same application pages as the mobile app; the original query preview at `/api/v1/records` is independent. The built frontend can also be hosted on its own HTTPS static site. Configure CORS on each user's API and file storage to allow that site's origin.

The browser workspace separates its IndexedDB, sync cursor, and pending uploads by normalized server URL and username. **离线打开** can reopen a cached archive without network access after initial load. With **在此浏览器记住登录**, the last workspace opens automatically and the browser can renew its bearer token using a password encrypted in IndexedDB with a non-exportable Web Crypto key. Bearer tokens stay in memory. Selecting **退出或切换档案** deletes the remembered login but not the offline archive. Browser storage does not protect against other people using the same browser profile or scripts running on the same origin; do not use it as an encrypted vault on a shared device. Clear the site's browser data to remove local copies. Offline availability is subject to storage quotas and eviction. Attachments download on demand and OHIF's application assets can be cached after the first viewing.

### Query cloud exam records

Open `/api/v1/records` on the Function App's HTTPS origin. The public page includes a demo with fictional records; access to real records requires the personal sync account. The browser keeps the login token only in memory and clears results on exit. The site does not provide editing or original-file viewing.

The authenticated `POST /api/v1/records/query` accepts a JSON body. Combine `from` and `to` (inclusive `YYYY-MM-DD` exam dates), `type`, `hospital`, `department`, `modality` (`MRI`, `CT`, `US`, `XR`, `PET`, `SPECT`), `hasAttachment`, `hasDicom`, and `keyword` as needed. Type, hospital, and department are exact matches after case and width normalization. Keyword terms match report names, hospital, department, modality, and indicator names or codes, not report text or numeric results. `limit` defaults to 50 (maximum 100). A `200` response contains `{ records, nextCursor }`; pass the cursor back with the same filters to continue. Records without an exam date sort last and are excluded by a date filter.

The separate, private `CJRecordIndex` Table (override with `SYNC_RECORD_INDEX_TABLE`) contains searchable record metadata, not report bodies, measurements, or original files. The first authenticated query creates and incrementally backfills the index from the existing journal. Subsequent queries catch up with edits and deletions before returning results. A `202` response includes `indexedThrough` and `journalThrough`; retry the same request to pick up from the saved checkpoint. This does not rewrite the journal or require a new phone sync for records already in the cloud. The managed identity needs access to create and write the index table. Keyword matching is a bounded metadata scan, not full-text search.

CareJournal opens all DICOM originals attached to the selected exam together in OHIF. OHIF uses the embedded DICOM metadata to organize studies and series.

Existing MRI objects in other Storage accounts are not automatically copied by deployment. Import only after validating their DICOM/report association and the destination mapping; preserve the source objects until the imported data is verified.

## Import a legacy MRI index

`scripts/import-legacy-mri.mjs` migrates single-study MR manifests from the legacy `mri-index` Blob container. It ignores CT/DX studies, preserves each original DICOM byte-for-byte, and creates a record with its images in series/instance order. It does not invent reports when the index contains no associated report files. Storage access uses the current Azure PowerShell login (`Connect-AzAccount`); that identity needs Blob Data Reader on the source and Blob Data Contributor on the destination.

Set `LEGACY_STORAGE_ACCOUNT` and `SYNC_STORAGE_ACCOUNT` to distinct account names, and optionally `SYNC_BLOB_CONTAINER` (default: `carejournal`). Run `node scripts/import-legacy-mri.mjs` from this directory first: without `--apply` it validates source references and reports counts without copying data or printing patient details. For the actual import, securely set `SYNC_SERVER_URL` to the Function App's HTTPS origin and `SYNC_USERNAME` and `SYNC_PASSWORD` to its existing account credentials. Run `node scripts/import-legacy-mri.mjs --apply --limit-studies=1` to verify the first study, then `node scripts/import-legacy-mri.mjs --apply` for all studies. The importer uses deterministic IDs and idempotent operations, so it can be restarted; source objects are never deleted or modified. Keep credentials out of terminal output and source control.

For already imported studies, run `node scripts/import-legacy-mri.mjs --backfill-metadata` to count matches and pending changes, then add `--apply` to fill missing curated titles and anatomical sites. This mode uses the Azure PowerShell identity for source Blob read and destination Blob/Table read/write. It appends record-only journal changes, skips deleted or missing records, keeps existing labels and attachments, and does not read or upload DICOM files.

For large indexes, `--apply --direct-table` batches asset journal entries in Azure Table transactions instead of sending each entry through the Function API. This mode needs Table Data Contributor on the destination, must target the same storage account and table as the Function App, and still verifies each completed record through the API. After confirming a prefix of studies, `--skip-studies=N` can resume from the next study in the importer's stable (smallest-first) order.
