import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('.', import.meta.url))
const dependencies = fileURLToPath(new URL('../node_modules/', import.meta.url))
const shared = fileURLToPath(new URL('../shared/', import.meta.url))
const api = `http://127.0.0.1:${process.env.PORT ?? 8787}`

export default defineConfig({
  root,
  plugins: [react()],
  server: {
    port: Number(process.env.WEB_PORT ?? 5173),
    // The package also contains private backend data. Keep the shared client rules in their own directory.
    fs: { strict: true, allow: [root, dependencies, shared] },
    proxy: { '/api': api, '/files': api },
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (id.includes('/node_modules/react-dom/') || id.includes('/node_modules/react/') || id.includes('/node_modules/scheduler/')) {
            return 'vendor-react'
          }
        },
      },
    },
  },
})
