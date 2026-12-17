import { readFileSync } from 'node:fs'
import { defineConfig } from 'vite'
import vue from '@vitejs/plugin-vue'

// Keep the GitHub-only support section and its payment images out of the app.
const manual = readFileSync(new URL('../README.md', import.meta.url), 'utf8').split('<!-- github-only -->')[0]!.trimEnd() + '\n'

export default defineConfig({
  base: './',
  define: { __PANNEST_MANUAL__: JSON.stringify(manual) },
  plugins: [vue(), {
    name: 'offline-manual',
    generateBundle() {
      this.emitFile({ type: 'asset', fileName: 'README.md', source: manual })
    },
  }],
  server: {
    host: '127.0.0.1', port: 5178,
    fs: { allow: ['.', '../docs/screenshots'] },
  },
  build: { outDir: 'dist', emptyOutDir: true },
})
