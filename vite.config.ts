import { readFileSync } from 'node:fs'
import { defineConfig } from 'vitest/config'
import react from '@vitejs/plugin-react'

const isHarmonyBuild = process.env.CAREJOURNAL_HARMONY_BUILD === '1'

function resolveAppVersion(): string {
  try {
    const changelog = readFileSync(new URL('./ChangeLog.md', import.meta.url), 'utf8')
    const match = changelog.match(/^##\s+v(\d+\.\d+\.\d+)/m)
    if (match?.[1]) return match[1]
  } catch {
    // fallback to package.json
  }
  try {
    const pkg = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')) as { version?: string }
    if (pkg.version) return pkg.version
  } catch {
    // fallback
  }
  return '0.29.0'
}

function resolveAppBuild(): string {
  const now = new Date()
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}`
}

export default defineConfig({
  plugins: [react()],
  base: './',
  define: {
    __APP_VERSION__: JSON.stringify(resolveAppVersion()),
    __APP_BUILD__: JSON.stringify(resolveAppBuild()),
  },
  optimizeDeps: { entries: ['index.html'] },
  server: {
    host: '127.0.0.1',
    port: 14207,
    strictPort: true,
  },
  build: isHarmonyBuild ? {
    cssCodeSplit: false,
    rollupOptions: {
      output: {
        inlineDynamicImports: true,
      },
    },
  } : undefined,
  test: {
    environment: 'jsdom',
    setupFiles: ['./src/test/setup.ts'],
  },
})
