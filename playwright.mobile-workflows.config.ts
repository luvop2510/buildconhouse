import { defineConfig } from '@playwright/test';

const matrix = [
  ['phone-320', 'webkit', 320, 568, true],
  ['android-360', 'chromium', 360, 800, true],
  ['iphone-390', 'webkit', 390, 844, true],
  ['phone-430', 'chromium', 430, 932, true],
  ['tablet-768', 'webkit', 768, 1024, true],
  ['ipad-820', 'webkit', 820, 1180, true],
  ['tablet-1024', 'chromium', 1024, 1366, true],
  ['phone-landscape', 'webkit', 844, 390, true],
  ['tablet-landscape', 'chromium', 1180, 820, true],
  ['desktop-1440', 'chromium', 1440, 900, false],
  ['desktop-1920', 'chromium', 1920, 1080, false],
] as const;

export default defineConfig({
  testDir: './e2e',
  testMatch: 'mobile-workflow-matrix.spec.ts',
  workers: 3,
  reporter: [['list'], ['json', { outputFile: 'output/playwright/mobile-workflows.json' }]],
  outputDir: 'output/playwright/mobile-workflows',
  use: {
    baseURL: 'http://127.0.0.1:8127',
    serviceWorkers: 'block',
    screenshot: 'only-on-failure',
    trace: 'retain-on-failure',
  },
  webServer: {
    command: 'AUDIT_PORT=8127 node scripts/serve-audit.mjs',
    url: 'http://127.0.0.1:8127/login',
  },
  projects: matrix.map(([name, browserName, width, height, hasTouch]) => ({
    name, use: { browserName, viewport: { width, height }, hasTouch, isMobile: hasTouch },
    testMatch: /iphone-390|android-360|ipad-820/.test(name)
      ? ['mobile-workflow-matrix.spec.ts', 'redesign-keyboard-viewport.spec.ts']
      : 'mobile-workflow-matrix.spec.ts',
  })),
});
