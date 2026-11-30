import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const python = process.env.PYTHON || (process.platform === 'win32' ? 'python' : 'python3')
const path = fileURLToPath(new URL('./prepare-ohif.py', import.meta.url))
const { status, error } = spawnSync(python, [path], { stdio: 'inherit' })
if (error) console.error(`OHIF preparation requires Python 3.11+: ${error.message}`)
process.exitCode = status ?? 1
