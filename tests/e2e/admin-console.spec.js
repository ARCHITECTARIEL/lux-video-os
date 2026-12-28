import { expect, test } from '@playwright/test';

const overview = {
  users: { total: 42, new7d: 3, new30d: 9 },
  signIns: { last7d: 11, last30d: 30 },
  jobsByStatus: { ready: 12, failed: 2, provider_rendering: 1 },
  credits: { balance: 5000, reserved: 300, purchased: 8000, spent: 3000 },
  reconciliation: { stuckJobs: 1, readyWithoutAsset: 0 },
};

const attentionJobs = [
  { id: 'job-proof-1', accountId: 'account-proof-1', provider: 'heygen', status: 'failed', retryAction: 'studio', failureCategory: 'PROVIDER_SUBMIT', updatedAt: '2026-09-19T20:00:00.000Z' },
];

const readyJob = { id: 'job-proof-ready', accountId: 'account-proof-1', provider: 'heygen', status: 'ready', retryAction: 'admin', updatedAt: '2026-09-19T20:05:00.000Z', reviewedAt: null, videoDeletedAt: null };
const recentJobs = [readyJob, { id: 'job-proof-1', accountId: 'account-proof-1', provider: 'heygen', status: 'failed', updatedAt: '2026-09-19T20:00:00.000Z', reviewedAt: null, videoDeletedAt: null }];

const accounts = [
  { accountId: 'account-proof-1', email: 'proof@example.test', role: 'customer', createdAt: '2026-09-18T12:00:00.000Z', balance: 200, reserved: 0 },
];

const creditLedger = [
  { accountId: 'account-proof-1', sourceType: 'admin_grant', amount: 180, balanceAfter: 380, metadata: { note: 'backfilling a pre-fix trial grant' }, createdAt: '2026-09-23T17:00:00.000Z' },
  { accountId: 'account-proof-1', sourceType: 'render', amount: -90, balanceAfter: 290, metadata: {}, createdAt: '2026-09-23T16:00:00.000Z' },
];

const jobEvents = [
  { stageFrom: null, stageTo: 'reserved', eventType: 'render.reserved', failureCategory: null, createdAt: '2026-09-19T19:58:00.000Z' },
  { stageFrom: 'reserved', stageTo: 'workflow_started', eventType: 'workflow.prepared', failureCategory: null, createdAt: '2026-09-19T19:58:05.000Z' },
  { stageFrom: 'workflow_started', stageTo: 'failed', eventType: 'workflow.failed', failureCategory: 'PROVIDER_SUBMIT', createdAt: '2026-09-19T19:58:10.000Z' },
];

const activityEvents = [
  { id: 'ops-1', createdAt: '2026-10-14T12:00:00.000Z', level: 'error', event: 'provider.poll.failed', accountId: 'account-proof-1', entityType: 'job', entityId: 'job-proof-1', correlationId: 'corr-1', code: 'UPSTREAM_TIMEOUT', httpStatus: 504, message: 'Provider poll timed out.', details: { attempt: 3 } },
  { id: 'ops-2', createdAt: '2026-10-14T11:55:00.000Z', level: 'warn', event: 'enrollment.retry', accountId: 'account-proof-1', entityType: 'enrollment', entityId: 'enrollment-proof-1', correlationId: 'corr-2', code: 'RETRY_SCHEDULED', httpStatus: null, message: 'Retry scheduled.', details: {} },
];

const entityTimeline = [
  { source: 'ops', id: 'ops-1', createdAt: '2026-10-14T12:00:00.000Z', level: 'error', event: 'provider.poll.failed', accountId: 'account-proof-1', entityType: 'job', entityId: 'job-proof-1', correlationId: 'corr-1', code: 'UPSTREAM_TIMEOUT', httpStatus: 504, message: 'Provider poll timed out.', details: { attempt: 3 } },
  { source: 'provider', id: 'provider-event-1', createdAt: '2026-10-14T11:59:30.000Z', level: 'info', event: 'provider.video.created', accountId: 'account-proof-1', entityType: 'job', entityId: 'job-proof-1', correlationId: 'corr-1', code: null, httpStatus: 201, message: '', details: { operationKind: 'video_create', operationState: 'succeeded' } },
  { source: 'job', id: 'job-event-1', createdAt: '2026-10-14T11:59:00.000Z', level: 'info', event: 'provider.submitted', accountId: 'account-proof-1', entityType: 'job', entityId: 'job-proof-1', correlationId: 'corr-1', code: null, httpStatus: null, message: '', details: { stageFrom: 'provider_submitting', stageTo: 'provider_submitted', provider: 'heygen' } },
];

async function stubAdminApi(page, { authorized = true } = {}) {
  await page.route('**/api/video-os-lite/admin*', async (route) => {
    if (!authorized) return route.fulfill({ status: 401, json: { ok: false, error: 'Admin login required.' } });
    const url = new URL(route.request().url());
    const operation = url.searchParams.get('operation') || 'jobs';
    const method = route.request().method();
    if (operation === 'overview') return route.fulfill({ json: { ok: true, overview } });
    if (operation === 'jobs') return route.fulfill({ json: { ok: true, summary: { total: recentJobs.length, rendering: 0, ready: 1, failed: 1 }, jobs: recentJobs } });
    if (operation === 'attention') return route.fulfill({ json: { ok: true, jobs: attentionJobs } });
    if (operation === 'accounts') return route.fulfill({ json: { ok: true, accounts } });
    if (operation === 'activity') return route.fulfill({ json: { ok: true, events: activityEvents, page: { limit: 50, offset: 0, total: 2, hasMore: false } } });
    if (operation === 'activity-summary') return route.fulfill({ json: { ok: true, windowHours: 24, codes: [{ code: 'UPSTREAM_TIMEOUT', count: 3, latestAt: '2026-10-14T12:00:00.000Z' }] } });
    if (operation === 'entity-timeline') return route.fulfill({ json: { ok: true, entity: { type: 'job', id: url.searchParams.get('entityId') }, events: entityTimeline, page: { limit: 100, offset: 0, total: 3, hasMore: false } } });
    if (operation === 'job-events') return route.fulfill({ json: { ok: true, jobId: url.searchParams.get('jobId'), events: jobEvents } });
    if (operation === 'credit-ledger') return route.fulfill({ json: { ok: true, transactions: creditLedger } });
    if (operation === 'stripe-events') return route.fulfill({ json: { ok: true, events: [] } });
    if (operation === 'video') return route.fulfill({ status: 200, contentType: 'video/mp4', body: Buffer.from('fake-mp4-bytes') });
    if (method === 'POST' && operation === 'approve-job') return route.fulfill({ json: { ok: true, job: { ...readyJob, reviewedAt: '2026-09-19T20:10:00.000Z' } } });
    if (method === 'POST' && operation === 'delete-video') return route.fulfill({ json: { ok: true, job: { ...readyJob, videoDeletedAt: '2026-09-19T20:11:00.000Z' } } });
    if (method === 'POST' && operation === 'retry-job') {
      const { jobId } = route.request().postDataJSON();
      if (jobId === attentionJobs[0].id) return route.fulfill({ json: { ok: true, retryInStudio: true, jobId } });
      return route.fulfill({ json: { ok: true, job: { id: 'job-proof-retry', accountId: 'account-proof-1', provider: 'heygen', status: 'workflow_started', retryAction: null, updatedAt: '2026-09-19T20:12:00.000Z', reviewedAt: null, videoDeletedAt: null } } });
    }
    return route.fulfill({ status: 400, json: { ok: false, error: `Unknown admin operation: ${operation}` } });
  });
}

test('unauthorized visitors see the sign-in-required message, not the console', async ({ page }) => {
  await stubAdminApi(page, { authorized: false });
  await page.goto('/admin-console.html');
  await expect(page.locator('#admin-denied')).toBeVisible();
  await expect(page.locator('#admin-content')).toBeHidden();
  await expect(page.locator('#admin-auth-state')).toHaveText('Signed out');
});

test('authorized owner sees real overview stats and can switch tabs', async ({ page }) => {
  await stubAdminApi(page);
  await page.goto('/admin-console.html');
  await expect(page.locator('#admin-content')).toBeVisible();
  await expect(page.locator('#admin-auth-state')).toHaveText('Owner access');

  const statGrid = page.locator('#stat-grid');
  await expect(statGrid).toContainText('42');
  await expect(statGrid).toContainText('11');
  await expect(statGrid).toContainText('5000');
  await expect(page.locator('#reconciliation-banner')).toBeVisible();
  await expect(page.locator('#reconciliation-banner')).toContainText('1 job(s) stuck');

  await page.locator('[data-admin-tab="attention"]').click();
  await expect(page.locator('#panel-attention')).toBeVisible();
  await expect(page.locator('#attention-table')).toContainText('job-proof-1');
  await expect(page.locator('#attention-table')).toContainText('PROVIDER_SUBMIT');

  await page.locator('[data-admin-tab="accounts"]').click();
  await expect(page.locator('#panel-accounts')).toBeVisible();
  await expect(page.locator('#accounts-table')).toContainText('proof@example.test');
});

test('admin loads Luxify look review on demand, with separate staff authentication', async ({ page }) => {
  await stubAdminApi(page);
  const actions = [];
  await page.route('**/api/video-os-lite/luxify-consent', async (route) => {
    actions.push(route.request().postDataJSON().action);
    return route.fulfill({ status: 401, json: { ok: false, error: 'Sign in to continue.' } });
  });
  await page.route('**/api/video-os-lite/session', route => route.fulfill({ json: { ok: true } }));
  await page.goto('/admin-console.html');
  await expect(page.locator('#admin-content')).toBeVisible();
  await expect(page.locator('#luxify-review-frame iframe')).toHaveCount(0);
  expect(actions).toEqual([]);

  await page.getByRole('tab', { name: 'Luxify look review' }).click();
  const staff = page.frameLocator('iframe[title="Luxify staff approval"]');
  await expect(staff.locator('#status')).toContainText('Sign in as a Lux workspace user');
  await expect(staff.getByRole('button', { name: 'Approve look' })).toBeHidden();
  expect(actions).toEqual(['staff-context']);
  await page.screenshot({ path: test.info().outputPath('luxify-admin-desktop.png'), animations: 'disabled' });

  await page.locator('#admin-sign-out').click();
  await expect(page.locator('#admin-denied')).toBeVisible();
  await expect(page.locator('#luxify-review-frame iframe')).toHaveCount(0);
});

test('admin sign-in can be retried when the access check fails after login', async ({ page }) => {
  let submitted = false;
  await page.route('**/api/video-os-lite/admin?operation=overview', (route) => route.fulfill({
    status: submitted ? 503 : 401,
    json: { ok: false, error: 'Could not verify admin access.' },
  }));
  await page.route('**/api/video-os-lite/admin-login', (route) => {
    submitted = true;
    return route.fulfill({ json: { ok: true } });
  });
  await page.goto('/admin-console.html');
  await page.locator('#admin-login-username').fill('fixture-admin');
  await page.locator('#admin-login-password').fill('fixture-password');
  await page.locator('#admin-login-submit').click();
  await expect(page.locator('#admin-login-status')).toContainText('Try signing in again');
  await expect(page.locator('#admin-login-submit')).toBeEnabled();
  await expect(page.locator('#admin-content')).toBeHidden();
  await expect(page.locator('#luxify-review-frame iframe')).toHaveCount(0);
});

test('Luxify staff refreshes a self-grant, retries failed look checks, and clears stale look state', async ({ page }, testInfo) => {
  await stubAdminApi(page);
  let granted = false;
  let checks = 0;
  const actions = [];
  await page.route('**/api/video-os-lite/luxify-consent', async (route) => {
    const body = route.request().postDataJSON();
    actions.push(body);
    const ok = data => route.fulfill({ json: { ok: true, ...data } });
    if (body.action === 'staff-context') return ok({ isCeo: true, ceoEmailVerified: true, canManageStaff: true, hasStaffGrant: granted });
    if (body.action === 'list-staff') return ok({ grants: [] });
    if (body.action === 'staff-lookup') {
      if (body.email === 'owner@example.test') return ok({ accountId: 'fixture-owner', emailVerified: true });
      return ok({ accountId: 'fixture-subject', accountRef: 'subject', identities: [{ identityId: 'look-fixture', displayName: 'Pilot presenter', lookRef: 'presenter' }] });
    }
    if (body.action === 'grant-staff') { granted = true; return ok({}); }
    if (body.action === 'list-look-approvals') return ok({ approvals: [] });
    if (body.action === 'check-capability') {
      checks++;
      if (checks === 1) return route.fulfill({ status: 503, json: { ok: false, error: 'Capability check unavailable. Try again.' } });
      return ok({ eligible: true, avatarType: 'photo_avatar', evidenceRef: 'proof', expiresAt: '2027-01-02T12:00:00Z' });
    }
    if (body.action === 'approve-look') return ok({});
    return route.fulfill({ status: 400, json: { ok: false, error: 'Unexpected fixture action' } });
  });
  await page.goto('/admin-console.html');
  await page.getByRole('tab', { name: 'Luxify look review' }).click();
  const staff = page.frameLocator('iframe[title="Luxify staff approval"]');
  await staff.locator('#staff-email').fill('owner@example.test');
  await staff.locator('#explicit-grant').check();
  await staff.locator('#grant-staff').click();
  await expect(staff.locator('#status')).toContainText('Staff access granted.');
  await staff.locator('#subject-email').fill('presenter@example.test');
  await staff.locator('#find-subject').click();
  const check = staff.locator('#check-capability');
  await expect(check).toBeEnabled();
  await check.click();
  await expect(staff.locator('#status')).toContainText('Try again.');
  await expect(check).toBeEnabled();
  await check.click();
  await expect(staff.locator('#capability-result')).toContainText('Eligible for Luxify');
  const frame = page.locator('iframe[title="Luxify staff approval"]');
  const fitsPanel = () => frame.evaluate(el => el.contentDocument.documentElement.scrollHeight <= el.clientHeight + 1);
  await expect.poll(fitsPanel).toBe(true);
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.screenshot({ path: testInfo.outputPath('verified-look-review-desktop.png'), animations: 'disabled', fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(staff.locator('#approve-look')).toBeEnabled();
  await expect.poll(fitsPanel).toBe(true);
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.screenshot({ path: testInfo.outputPath('verified-look-review-mobile.png'), animations: 'disabled', fullPage: true });
  await staff.locator('#approve-look').click();
  await expect(staff.locator('#status')).toContainText('Look approved');
  expect(actions.find(x => x.action === 'approve-look')).toEqual({ action: 'approve-look', accountId: 'fixture-subject', identityId: 'look-fixture' });

  await staff.locator('#subject-email').fill('another@example.test');
  await expect(staff.locator('#capability-result')).toHaveText('');
  await expect(staff.locator('#approve-look')).toBeDisabled();
});

test('the billing ledger shows a credit grant\'s note, and a real dash for a transaction with none', async ({ page }) => {
  await stubAdminApi(page);
  await page.goto('/admin-console.html');
  await page.locator('[data-admin-tab="billing"]').click();
  await expect(page.locator('#panel-billing')).toBeVisible();

  const ledgerRows = page.locator('#ledger-table tbody tr');
  await expect(ledgerRows).toHaveCount(2);
  await expect(ledgerRows.nth(0)).toContainText('backfilling a pre-fix trial grant');
  await expect(ledgerRows.nth(1)).toContainText('—');
});

test('activity filters render redacted events and open a combined entity timeline', async ({ page }) => {
  await stubAdminApi(page);
  await page.goto('/admin-console.html');
  await page.locator('[data-admin-tab="activity"]').click();

  await expect(page.locator('#panel-activity')).toBeVisible();
  await expect(page.locator('#activity-summary-grid')).toContainText('UPSTREAM_TIMEOUT');
  await expect(page.locator('#activity-summary-grid')).toContainText('3');
  const rows = page.locator('#activity-table tbody tr');
  await expect(rows).toHaveCount(2);
  await expect(rows.first()).toContainText('provider.poll.failed');
  await expect(rows.first()).toContainText('Provider poll timed out.');
  await expect(page.locator('#activity-page-label')).toHaveText('1–2 of 2');

  await page.locator('#activity-code').fill('UPSTREAM_TIMEOUT');
  await page.locator('#activity-filters button[type="submit"]').click();
  await expect(page.locator('#activity-table')).toContainText('UPSTREAM_TIMEOUT');

  await rows.first().locator('button', { hasText: 'Timeline' }).click();
  const dialog = page.locator('#entity-timeline-dialog');
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText('job: job-proof-1');
  await expect(dialog).toContainText('provider.poll.failed');
  await expect(dialog).toContainText('provider.video.created');
  await expect(dialog).toContainText('provider.submitted');
  await expect(dialog).toContainText('JOB LIFECYCLE');
  await expect(dialog).toContainText('PROVIDER LIFECYCLE');
});

test('activity controls remain usable without page-level overflow on a narrow viewport', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await stubAdminApi(page);
  await page.goto('/admin-console.html');
  await page.locator('[data-admin-tab="activity"]').click();

  await expect(page.locator('#activity-filters button[type="submit"]')).toBeVisible();
  await expect(page.locator('#activity-table')).toContainText('provider.poll.failed');
  const viewport = await page.evaluate(() => ({ clientWidth: document.documentElement.clientWidth, scrollWidth: document.documentElement.scrollWidth }));
  expect(viewport.scrollWidth).toBeLessThanOrEqual(viewport.clientWidth);
});

test('viewing a job timeline shows its real, ordered stage history', async ({ page }) => {
  await stubAdminApi(page);
  await page.goto('/admin-console.html');
  await page.locator('[data-admin-tab="attention"]').click();
  await page.locator('#attention-table button', { hasText: 'View timeline' }).click();

  const dialog = page.locator('#job-timeline-dialog');
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText('job-proof-1');
  const items = dialog.locator('.timeline-list li');
  await expect(items).toHaveCount(3);
  await expect(items.nth(0)).toContainText('reserved');
  await expect(items.nth(2)).toContainText('failed');
  await expect(items.nth(2)).toContainText('PROVIDER_SUBMIT');

  await page.locator('#job-timeline-close').click();
  await expect(dialog).toBeHidden();
});

test('a ready job’s timeline shows a video player and approve/delete/retry controls', async ({ page }) => {
  await stubAdminApi(page);
  await page.goto('/admin-console.html');
  await page.locator('[data-admin-tab="jobs"]').click();
  await expect(page.locator('#jobs-table')).toContainText('job-proof-ready');

  await page.locator('#jobs-table tr', { hasText: 'job-proof-ready' }).locator('button', { hasText: 'View' }).click();
  const dialog = page.locator('#job-timeline-dialog');
  await expect(dialog).toBeVisible();
  await expect(page.locator('#job-video-player')).toBeVisible();
  await expect(page.locator('#job-video-empty')).toBeHidden();
  await expect(page.locator('#job-resolve-section')).toBeHidden();
  await expect(page.locator('#job-retry-button')).toBeVisible();

  await page.locator('#job-approve-button').click();
  await expect(page.locator('#job-approve-button')).toContainText('Reviewed');

  await page.locator('#job-delete-video-button').click();
  await expect(page.locator('#job-delete-video-button')).toContainText('Confirm delete');
  await page.locator('#job-delete-video-button').click();
  await expect(page.locator('#job-video-player')).toBeHidden();
  await expect(page.locator('#job-video-empty')).toContainText('Video deleted');
});

test('retrying a job replaces the dialog with the newly created job', async ({ page }) => {
  await stubAdminApi(page);
  await page.goto('/admin-console.html');
  await page.locator('[data-admin-tab="jobs"]').click();
  await page.locator('#jobs-table tr', { hasText: 'job-proof-ready' }).locator('button', { hasText: 'View' }).click();

  await page.locator('#job-retry-button').click();
  await expect(page.locator('#job-timeline-subtitle')).toHaveText('job-proof-retry');
});

test('a current failed render shows owner retry instructions in the same admin timeline', async ({ page }) => {
  await stubAdminApi(page);
  await page.goto('/admin-console.html');
  await page.locator('[data-admin-tab="attention"]').click();
  await page.locator('#attention-table tr', { hasText: attentionJobs[0].id }).getByRole('button', { name: 'View' }).click();
  await page.getByRole('button', { name: 'Studio retry instructions' }).click();
  await expect(page.locator('#job-timeline-subtitle')).toHaveText(attentionJobs[0].id);
  await expect(page.locator('#job-retry-status')).toHaveText(/My Videos.*Review retry draft.*current quote/);
});

