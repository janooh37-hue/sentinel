/// <reference types="vitest" />
import { defineConfig, mergeConfig } from 'vite'

import viteConfig from './vite.config'

export default mergeConfig(
  viteConfig,
  defineConfig({
    test: {
      environment: 'jsdom',
      // Each test file still gets its own modules and window, but as a VM context in a
      // process that keeps running, so jsdom is loaded once per process, not once per file.
      pool: 'vmForks',
      globals: true,
      setupFiles: ['./src/test/setup.ts'],
      css: false,
      // Exclude Playwright E2E specs — they use @playwright/test's test() which
      // collides with Vitest's test(). Run E2E separately via `npm run e2e`.
      exclude: ['e2e/**', 'node_modules/**'],
    },
  }),
)
