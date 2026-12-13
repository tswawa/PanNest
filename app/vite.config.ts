import { defineConfig } from 'vite'
import vue from '@vitejs/plugin-vue'

export default defineConfig({
  base: './',
  plugins: [vue()],
  server: {
    host: '127.0.0.1', port: 5178,
    fs: { allow: ['.', '../README.md', '../docs/screenshots'] },
  },
  build: { outDir: 'dist', emptyOutDir: true },
})
