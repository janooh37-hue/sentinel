import { defineConfig } from 'vite'
import { fileURLToPath, URL } from 'node:url'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import { visualizer } from 'rollup-plugin-visualizer'

// https://vite.dev/config/
export default defineConfig({
  plugins: [
    react(),
    tailwindcss(),
    // Only generate stats.html when BUNDLE_STATS=1 env var is set.
    // Run: $env:BUNDLE_STATS=1; npm run build
    ...(process.env['BUNDLE_STATS']
      ? [visualizer({ open: false, gzipSize: true, filename: 'dist/stats.html' })]
      : []),
  ],
  resolve: {
    alias: {
      '@': fileURLToPath(new URL('./src', import.meta.url)),
    },
  },
  server: {
    port: 5173,
    fs: {
      // Permit the one backend-owned catalog imported into the frontend bundle.
      allow: [
        fileURLToPath(new URL('.', import.meta.url)),
        fileURLToPath(new URL('../backend/templates/vehicle_classes.json', import.meta.url)),
      ],
    },
    strictPort: true,
    proxy: {
      '/api': {
        // 8765 is the default local backend, but a side-by-side stack (a
        // worktree preview, a second branch) needs its own port. Without this
        // override every API call is silently answered by whichever instance
        // owns 8765 — including its SPA fallback, which returns 200 HTML.
        target: process.env.GSSG_API_TARGET ?? 'http://127.0.0.1:8765',
        changeOrigin: false,
      },
    },
  },
  // Workers are built apart from the pages and need the rule below repeated.
  worker: { rollupOptions: { output: { sourcemapExcludeSources: true } } },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    // Maps without source text, for backend/app/core/source_maps.py. Never served.
    sourcemap: 'hidden',
    rollupOptions: {
      input: {
        main: fileURLToPath(new URL('./index.html', import.meta.url)),
        // The employee page: its own entry, so it never downloads the staff app.
        portal: fileURLToPath(new URL('./portal.html', import.meta.url)),
      },
      output: {
        sourcemapExcludeSources: true,
        // Split the heavy, rarely-changing vendor deps out of the shared
        // `index` chunk so they cache independently of app code. Lazy route
        // chunks (App.tsx `lazy()`) are unaffected — these only carve the
        // eagerly-imported vendors out of the entry bundle. Function form
        // (vs the record form) sidesteps a Rolldown-Vite typing quirk.
        manualChunks(id) {
          // Each language is fetched when first needed (lib/i18n.ts). As named
          // chunks they stay cached across deploys that change only code.
          const locale = /[\\/]src[\\/]locales[\\/](en|ar)\.json$/.exec(id)
          if (locale) return `locale-${locale[1]}`
          if (!id.includes('node_modules')) return undefined
          if (/[\\/]node_modules[\\/](react|react-dom|react-router|react-router-dom)[\\/]/.test(id))
            return 'vendor-react'
          if (/[\\/]node_modules[\\/]@tanstack[\\/]react-query[\\/]/.test(id))
            return 'vendor-query'
          if (/[\\/]node_modules[\\/](i18next|react-i18next|i18next-browser-languagedetector)[\\/]/.test(id))
            return 'vendor-i18n'
          if (/[\\/]node_modules[\\/]@radix-ui[\\/]/.test(id))
            return 'vendor-radix'
          // lucide-react ships one module per icon, and Rolldown otherwise
          // emits each shared icon as its own ~850-byte chunk: about 25 extra
          // requests on the first dashboard load, each a full round trip to
          // the origin on a Cloudflare cache miss.
          if (/[\\/]node_modules[\\/]lucide-react[\\/]/.test(id))
            return 'vendor-icons'
          return undefined
        },
      },
    },
  },
})
