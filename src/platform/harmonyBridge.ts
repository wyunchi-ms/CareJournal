export interface HarmonyBridgeApi {
  getPlatformInfo(): Promise<string>
  appReady(): Promise<void>
  exitApp(): Promise<void>
  listEntities(kind: string): Promise<string>
  getEntity?(kind: string, id: string): Promise<string>
  putEntity(kind: string, id: string, updatedAt: string, payload: string): Promise<void>
  putEntities(entries: string): Promise<void>
  removeEntity(kind: string, id: string): Promise<void>
  replaceEntities(kind: string, entries: string): Promise<void>
  removeCompletedOcrJobs(): Promise<void>
  persistImage(id: string, mimeType: string, dataUrl: string, sha256: string): Promise<string>
  readImage(storagePath: string): Promise<string>
  garbageCollectImages(storagePaths: string): Promise<number>
  pickFiles(mimeTypes: string): Promise<string>
  saveFile(filename: string, mimeType: string, base64: string): Promise<string>
  httpPost(url: string, headers: string, body: string, connectTimeout: number, readTimeout: number): Promise<string>
  cloudCredentialsGet(): Promise<string>
  cloudCredentialsSet(value: string): Promise<void>
  cloudCredentialsRemove(): Promise<void>
  cloudRequest(method: string, url: string, headers: string, bodyBase64: string, readTimeout: number): Promise<string>
  lanStart(alias: string, publicKey: string): Promise<string>
  lanStop(): Promise<void>
  lanRefresh(): Promise<void>
  lanListPeers(): Promise<string>
  lanSendSync(host: string, port: number, envelope: string): Promise<string>
  lanSetTransferActive(active: boolean): Promise<void>
  lanCompleteSync(requestId: string, envelope: string): Promise<void>
  lanRejectSync(requestId: string, error: string): Promise<void>
}

declare global {
  interface Window {
    CareJournalHarmony?: HarmonyBridgeApi
  }
}

export function isHarmonyPlatform() {
  return typeof window !== 'undefined' && Boolean(window.CareJournalHarmony)
}

export function getHarmonyBridge() {
  const bridge = typeof window !== 'undefined' ? window.CareJournalHarmony : undefined
  if (!bridge) throw new Error('鸿蒙平台桥接尚未就绪')
  return bridge
}

export function parseHarmonyResult<T>(value: string): T {
  return JSON.parse(value) as T
}

function base64Bytes(bytes: Uint8Array) {
  const parts: string[] = []
  for (let offset = 0; offset < bytes.length; offset += 12288) {
    let binary = ''
    for (const byte of bytes.subarray(offset, offset + 12288)) binary += String.fromCharCode(byte)
    parts.push(btoa(binary))
  }
  return parts.join('')
}

export async function fetchHarmonyCloud(url: string, init?: RequestInit): Promise<Response> {
  if (!isHarmonyPlatform()) return fetch(url, { cache: 'no-store', ...init })
  const headers = Object.fromEntries(new Headers(init?.headers).entries())
  const body = init?.body
  const bytes = typeof body === 'string'
    ? new TextEncoder().encode(body)
    : body instanceof Uint8Array
      ? body
      : body instanceof ArrayBuffer
        ? new Uint8Array(body)
        : undefined
  if (body && !bytes) throw new Error('鸿蒙云同步请求内容格式无效')
  const raw = await getHarmonyBridge().cloudRequest(
    init?.method ?? 'GET',
    url,
    JSON.stringify(headers),
    bytes ? base64Bytes(bytes) : '',
    180000,
  )
  const result = parseHarmonyResult<{ status: number; bodyBase64: string }>(raw)
  const data = result.bodyBase64
    ? Uint8Array.from(atob(result.bodyBase64), (character) => character.charCodeAt(0))
    : new Uint8Array()
  return new Response([204, 205, 304].includes(result.status) ? null : data, { status: result.status })
}

export type HarmonyEventDetail =
  | { type: 'peersChanged'; peers: unknown[] }
  | { type: 'syncRequest'; requestId: string; envelope: string; peerAddress?: string }
  | { type: 'backPress' }
  | { type: 'foreground' }
  | { type: 'background' }

export function addHarmonyEventListener(listener: (detail: HarmonyEventDetail) => void) {
  if (typeof window === 'undefined') return () => undefined
  const handle = (event: Event) => listener((event as CustomEvent<HarmonyEventDetail>).detail)
  window.addEventListener('carejournal:harmony', handle)
  return () => window.removeEventListener('carejournal:harmony', handle)
}
