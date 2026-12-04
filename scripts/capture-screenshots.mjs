// Author: Preston Lee

/**
 * Stakeout screenshot capture
 *
 * Captures 1600×1600 square PNG screenshots of the Stakeout UI from a running
 * local instance. Output stays in private/screenshots/ (gitignored). Copy the
 * shots you want to publish with:
 *
 *   npm run promote-wiki-screenshots
 *
 * Run (UI already on :4200, API and worker up):
 *   npm run capture-screenshots
 *
 * First-time Playwright browser install (if needed):
 *   npx playwright install chromium
 *
 * ── Prerequisites ─────────────────────────────────────────────────────────────
 *
 * | Item       | Value                                      |
 * |------------|--------------------------------------------|
 * | App URL    | http://localhost:4200                      |
 * | Username   | stakeout                                   |
 * | Password   | stakeout-development-password              |
 *
 * Uses whatever data is already in the local database. Does not start services.
 *
 * ── Capture rules ─────────────────────────────────────────────────────────────
 *
 * 1. Viewport exactly 1600×1600 — capture the viewport, no crop.
 * 2. Hide or avoid overlapping tooltips and toasts.
 * 3. Overwrite existing files with the same names.
 * 4. Screenshots stay under private/screenshots/ until promoted into doc/wiki/images/.
 *
 * ── Screenshots ───────────────────────────────────────────────────────────────
 *
 * | File                    | Route / notes                                      |
 * |-------------------------|----------------------------------------------------|
 * | login.png               | /login, before submit                              |
 * | home-dashboards.png     | / after sign-in                                    |
 * | dashboard-overview.png  | first dashboard, Overview                          |
 * | history-timeline.png    | first dashboard, Timeline                          |
 * | dashboard-edit.png      | first dashboard, Edit, monitoring settings open    |
 * | kiosk.png               | first dashboard, ?kiosk=true                       |
 * | profile.png             | /profile                                           |
 * | admin-users.png         | /system/users                                      |
 * | admin-groups.png        | /system/groups                                     |
 * | admin-roles.png         | /system/roles                                      |
 * | admin-alerts.png        | /system/alerts                                     |
 */

import { chromium } from 'playwright';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const OUTPUT_DIR = path.join(ROOT, 'private/screenshots');
const BASE_URL = 'http://localhost:4200';
const VIEWPORT = { width: 1600, height: 1600 };
const USERNAME = 'stakeout';
const PASSWORD = 'stakeout-development-password';

const ADMIN_SCREENSHOTS = [
  { name: 'admin-users.png', route: '/system/users', waitFor: '#admin-users-list' },
  { name: 'admin-groups.png', route: '/system/groups', waitFor: '#admin-create-group' },
  { name: 'admin-roles.png', route: '/system/roles', waitFor: '#admin-create-role' },
  { name: 'admin-alerts.png', route: '/system/alerts', waitFor: '#admin-create-alert' },
];

async function sleep(page, ms) {
  await page.waitForTimeout(ms);
}

async function dismissOverlays(page) {
  await page
    .evaluate(() => {
      document.querySelectorAll('.toast.show, .tooltip.show').forEach((el) => el.remove());
      document.querySelectorAll('ng-toast').forEach((el) => {
        el.style.setProperty('display', 'none', 'important');
      });
    })
    .catch(() => {});
}

async function capture(page, filename, options = {}) {
  const { settleMs = 800 } = options;
  await dismissOverlays(page);
  if (settleMs > 0) await sleep(page, settleMs);
  const buffer = await page.screenshot({ type: 'png', fullPage: false });
  await writeFile(path.join(OUTPUT_DIR, filename), buffer);
  console.log(`✓ ${filename}`);
}

async function login(page) {
  await page.goto(`${BASE_URL}/login`);
  await page.waitForSelector('#login-dialog[open], #login-username', { timeout: 60000 });
  await page.waitForSelector('#login-username', { timeout: 30000 });
  await capture(page, 'login.png');

  await page.locator('#login-username').fill(USERNAME);
  await page.locator('#login-password').fill(PASSWORD);
  await page.locator('#login-submit').click();
  await page.waitForURL((url) => !url.pathname.startsWith('/login'), { timeout: 60000 });
  await page.waitForSelector('#nav-account', { timeout: 60000 });
}

async function openFirstDashboard(page) {
  await page.goto(`${BASE_URL}/`);
  await page.waitForSelector('#dashboards_list', { timeout: 60000 });
  await page.waitForFunction(
    () => !document.querySelector('#dashboards_list')?.textContent?.includes('Loading dashboards'),
    { timeout: 60000 },
  );

  const dashboards = page.locator('#dashboards_list li[role="button"]');
  if ((await dashboards.count()) === 0) {
    await capture(page, 'home-dashboards.png');
    console.warn('⚠ No dashboards in the sidebar — skipping dashboard, history, and kiosk shots');
    return false;
  }
  // Home redirects to the first dashboard once the list loads. Wait for that
  // so the landing shot is the settled sidebar, not the loading state.
  await page.waitForURL(/\/dashboards\//, { timeout: 60000 });
  await capture(page, 'home-dashboards.png');
  await page.waitForSelector('app-history-panel', { timeout: 60000 });
  await page.locator('.history-tabs button', { hasText: /^overview$/ }).click();
  await capture(page, 'dashboard-overview.png');
  return true;
}

async function captureDashboardViews(page) {
  await page.locator('.history-tabs button', { hasText: /^timeline$/ }).click();
  await page.locator('.history-tabs button[aria-current="page"]', { hasText: /^timeline$/ }).waitFor({ timeout: 30000 });
  await page.waitForFunction(
    () => !document.querySelector('.history-panel')?.textContent?.includes('Loading availability history'),
    { timeout: 60000 },
  );
  await capture(page, 'history-timeline.png');

  // The Edit control is a clipped radio. Click its label.
  await page.locator('label[for="nav-edit"]').click();
  const settings = page.locator('details.monitoring-settings');
  await settings.waitFor({ state: 'visible', timeout: 30000 });
  if ((await settings.getAttribute('open')) === null) {
    await settings.locator('summary').click();
  }
  await settings.scrollIntoViewIfNeeded();
  await page.getByText('Public', { exact: true }).waitFor({ state: 'visible', timeout: 30000 });
  await capture(page, 'dashboard-edit.png');

  await page.locator('label[for="nav-view"]').click();
  await page.locator('.history-tabs button', { hasText: /^overview$/ }).click();
  await page.locator('.history-tabs button[aria-current="page"]', { hasText: /^overview$/ }).waitFor({ timeout: 30000 });
  await page.getByRole('button', { name: 'Kiosk', exact: true }).click();
  await page.waitForSelector('#kiosk-exit', { timeout: 30000 });
  await capture(page, 'kiosk.png');
  await page.locator('#kiosk-exit').click();
  await page.waitForSelector('#nav-primary', { timeout: 30000 });
}

async function captureAccountPages(page) {
  await page.goto(`${BASE_URL}/profile`);
  await page.waitForSelector('#profile', { timeout: 60000 });
  await capture(page, 'profile.png');

  for (const shot of ADMIN_SCREENSHOTS) {
    await page.goto(`${BASE_URL}${shot.route}`);
    await page.waitForSelector(shot.waitFor, { timeout: 60000 });
    await capture(page, shot.name);
  }
}

async function main() {
  await mkdir(OUTPUT_DIR, { recursive: true });

  const browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({
    viewport: VIEWPORT,
    deviceScaleFactor: 1,
    colorScheme: 'light',
  });
  const page = await context.newPage();

  try {
    await login(page);
    const hasDashboard = await openFirstDashboard(page);
    if (hasDashboard) await captureDashboardViews(page);
    await captureAccountPages(page);
    console.log(`\nDone. Wrote screenshots to ${OUTPUT_DIR}`);
    console.log('Next: npm run promote-wiki-screenshots');
  } finally {
    await browser.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
