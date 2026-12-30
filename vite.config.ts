import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

export default defineConfig(({ mode }) => ({
  plugins: [react()],
  optimizeDeps: { entries: ['index.html'] },
  ...(mode === 'showcase' && {
    base: './',
    build: {
      outDir: 'showcase',
      assetsInlineLimit: 150000,
      cssCodeSplit: false,
      rollupOptions: { output: { inlineDynamicImports: true } },
    },
  }),
  server: {
    proxy: {
      // The API checks Origin against Host for guest requests on any Vite port.
      '/api': { target: process.env.CONTRIBLENS_API || 'http://127.0.0.1:3000', changeOrigin: false },
    },
  },
}))
