import { defineConfig, devices } from '@playwright/test'

/**
 * Playwright config for the browser tests. Two modes:
 *
 *   pnpm -C frontend run e2e
 *     The specs that mock the API, in Chromium, against `vite dev` (port 5173).
 *
 *   E2E_REAL_API=1 pnpm -C frontend exec playwright test
 *     The real-API specs: the journey in Chromium and WebKit, attendance and permissions in
 *     Chromium. A production build served by `vite preview`, in front of a real backend on a
 *     fresh temporary database (scripts/seed_e2e_db.py).
 *     E2E_PYTHON names the interpreter that has requirements.txt installed (default `python`);
 *     E2E_WEB_PORT and E2E_API_PORT move the two servers.
 */
const CI = !!process.env['CI']
const REAL_API = !!process.env['E2E_REAL_API']
const JOURNEY = 'real-api-journey.spec.ts'
const SEEDED = ['attendance.spec.ts', 'attendance-corrections.spec.ts', 'attendance-shots.spec.ts', 'capability-catalog.spec.ts']
  .map((file) => `**/${file}`)

const webPort = process.env['E2E_WEB_PORT'] ?? '5273'
const apiPort = process.env['E2E_API_PORT'] ?? '8877'
const webUrl = `http://127.0.0.1:${webPort}`
const apiUrl = `http://127.0.0.1:${apiPort}`

export default defineConfig({
  testDir: './e2e',
  fullyParallel: false,
  forbidOnly: CI,
  retries: CI ? 2 : 0,
  workers: 1,
  reporter: 'list',

  use: {
    // Overridable so a side-by-side worktree preview can be reviewed without
    // stealing 5173 from another running dev server.
    baseURL: REAL_API ? webUrl : (process.env.PLAYWRIGHT_BASE_URL ?? 'http://localhost:5173'),
    trace: 'on-first-retry',
  },

  projects: REAL_API
    ? [
        { name: 'chromium', testMatch: [JOURNEY, ...SEEDED], use: { ...devices['Desktop Chrome'] } },
        {
          name: 'webkit',
          testMatch: JOURNEY,
          // Headless Linux WebKit freezes the page in `pushManager.getSubscription()`, which
          // sign-out calls once the service worker is registered. So WebKit runs without it:
          // the journey says nothing about the service worker or push there.
          use: { ...devices['Desktop Safari'], serviceWorkers: 'block' as const },
        },
      ]
    : [{ name: 'chromium', testIgnore: [JOURNEY, ...SEEDED], use: { ...devices['Desktop Chrome'] } }],

  webServer: REAL_API
    ? [
        // Never reused: these specs sign in, so they must only ever reach the servers they started.
        {
          command: `"${process.env['E2E_PYTHON'] ?? 'python'}" ../scripts/seed_e2e_db.py --port ${apiPort}`,
          url: `${apiUrl}/api/v1/system/health`,
          reuseExistingServer: false,
          gracefulShutdown: { signal: 'SIGTERM', timeout: 10_000 },
          timeout: 120_000,
        },
        {
          command: `pnpm exec vite build && pnpm exec vite preview --host 127.0.0.1 --port ${webPort} --strictPort`,
          env: { GSSG_API_TARGET: apiUrl },
          url: webUrl,
          reuseExistingServer: false,
          timeout: 180_000,
        },
      ]
    : {
        command: 'pnpm run dev',
        url: 'http://localhost:5173',
        reuseExistingServer: !CI,
        timeout: 120_000,
      },
})
