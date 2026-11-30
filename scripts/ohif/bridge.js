/* global window, document */

const assetBase = new URL('./', window.location.href).href
const narrowScreen = window.matchMedia('(max-width: 760px)').matches
console.time('scriptToView')
window.PUBLIC_URL = assetBase
window.config = {
  routerBasename: '/',
  showStudyList: false,
  showLoadingIndicator: true,
  showWarningMessageForCrossOrigin: false,
  maxNumberOfWebWorkers: 2,
  investigationalUseDialog: { option: 'never' },
  extensions: [],
  modes: [],
  modesConfiguration: narrowScreen ? {
    '@ohif/mode-longitudinal': {
      routes: {
        0: { layoutInstance: { props: {
          leftPanelClosed: { $set: true },
          rightPanelClosed: { $set: true },
        } } },
      },
    },
  } : {},
  customizationService: { 'ohif.captureViewportModal': { enabled: false } },
  dataSources: [{
    namespace: '@ohif/extension-default.dataSourcesModule.dicomlocal',
    sourceName: 'dicomlocal',
    configuration: { name: 'dicomlocal', friendlyName: 'CareJournal' },
  }],
  defaultDataSourceName: 'dicomlocal',
}

let port
let openRoute
let gridService
const routeReady = new Promise(resolve => { openRoute = resolve })

async function* readFiles(total, concurrency) {
  const queue = []
  let wake
  let requested = 0
  port.onmessage = ({ data }) => {
    if (data?.type !== 'file' && data?.type !== 'skipped') return
    queue.push(data)
    wake?.()
  }
  const request = () => {
    if (requested >= total) return
    requested += 1
    port.postMessage({ type: 'next' })
  }
  for (let i = 0; i < Math.min(total, concurrency); i++) request()
  for (let i = 0; i < total; i++) {
    if (!queue.length) await new Promise(resolve => { wake = resolve })
    wake = undefined
    const message = queue.shift()
    if (message.type === 'file') yield message.file
    request()
  }
}

const notify = (type) => port?.postMessage({ type })

window.CareJournalOhif = {
  assetBase,
  notify,
  parsed: (ok) => port?.postMessage({ type: 'parsed', ok }),
  async waitForRoute() {
    let timeout
    try {
      await Promise.race([routeReady, new Promise((_, reject) => {
        timeout = window.setTimeout(() => reject(new Error('OHIF viewer route timed out')), 30_000)
      })])
    } finally {
      window.clearTimeout(timeout)
    }
  },
  routeReady(services) {
    if (!port) return
    window.requestAnimationFrame(() => window.requestAnimationFrame(() => {
      gridService = services.viewportGridService
      openRoute()
      notify('opened')
    }))
  },
  fillGrid(added) {
    if (!gridService || !added?.length) return
    const { layout, isHangingProtocolLayout, viewports } = gridService.getState()
    if (!isHangingProtocolLayout || layout.numRows !== 2 || layout.numCols !== 2) return
    const empty = [...viewports.values()].filter(viewport => !viewport.displaySetInstanceUIDs?.length)
    const updates = added.filter(set => !set.unsupported).slice(0, empty.length).map((set, index) => ({
      viewportId: empty[index].viewportId,
      displaySetInstanceUIDs: [set.displaySetInstanceUID],
    }))
    if (updates.length) gridService.setDisplaySetsForViewports(updates)
  },
  isConnected: () => Boolean(port),
  defaultGridProtocol(service, fallback) {
    if (!port || !window.matchMedia('(min-width: 1100px) and (min-height: 700px)').matches) return fallback
    const id = 'carejournal-2x2'
    const base = service.getProtocolById('default')
    const stage = base.stages[0]
    const first = stage.viewports[0]
    service.addProtocol(id, {
      ...base,
      id,
      name: '2×2',
      stages: [{
        ...stage,
        viewportStructure: { ...stage.viewportStructure, properties: { rows: 2, columns: 2 } },
        viewports: [first, ...[1, 2, 3].map(index => ({
          ...first,
          viewportOptions: { ...first.viewportOptions, viewportId: `carejournal-viewport-${index}` },
          displaySets: first.displaySets.map(set => ({ ...set, matchedDisplaySetsIndex: index })),
        }))],
      }],
    })
    return id
  },
  catalog: [],
  selectExam(id) {
    port?.postMessage({ type: 'select-exam', id })
  },
  connect(importFiles) {
    if (window.parent === window || port) return
    const channel = new MessageChannel()
    channel.port1.onmessage = ({ data }) => {
      if (data?.type !== 'connect') return
      port = channel.port1
      window.CareJournalOhif.catalog = Array.isArray(data.catalog) ? data.catalog : []
      window.CareJournalOhif.examId = data.examId
      importFiles(readFiles(data.total, data.concurrency)).catch(() => notify('error'))
    }
    // The parent can have an opaque origin in an embedded WebView. No data are sent here.
    window.parent.postMessage({ type: 'carejournal-ohif:ready' }, '*', [channel.port2])
  },
}

document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && !event.defaultPrevented) notify('escape')
})
