import { loadConfig } from './config.js'
import { createSyncServer } from './server.js'
import { DataStore } from './store.js'

const config = loadConfig()
const store = new DataStore(config.dataDir, config.maxJsonBytes)
const server = createSyncServer(config, store)

server.listen(config.port, config.host, () => {
  const displayBase = config.publicBaseUrl ?? `http://${config.host === '0.0.0.0' ? 'localhost' : config.host}:${config.port}`
  console.log(`[carejournal-sync] Listening on http://${config.host}:${config.port}`)
  console.log(`[carejournal-sync] Data directory: ${config.dataDir}`)
  console.log(`[carejournal-sync] Web App:        ${displayBase}/api/v1/app/`)
  console.log(`[carejournal-sync] Swagger Docs:   ${displayBase}/api/v1/docs`)
  console.log(`[carejournal-sync] OpenAPI YAML:   ${displayBase}/api/v1/openapi.yaml`)
})

let shuttingDown = false
function shutdown(signal: string) {
  if (shuttingDown) return
  shuttingDown = true
  console.log(`[carejournal-sync] Received ${signal}, shutting down gracefully...`)
  server.close(() => {
    store.close()
    process.exit(0)
  })
  setTimeout(() => {
    store.close()
    process.exit(1)
  }, 10_000).unref()
}

process.on('SIGTERM', () => shutdown('SIGTERM'))
process.on('SIGINT', () => shutdown('SIGINT'))
