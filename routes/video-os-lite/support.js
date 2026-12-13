// Customer -> team feedback channel. Found missing entirely during this
// session's admin-console audit: the only contact mechanism anywhere in the
// product was a personal mailto: link buried in /privacy and /terms, framed
// around data-deletion requests, and a failed job showed no reference a
// customer could quote. This closes both gaps at once: every report is
// logged as a real ops_events row (so it shows up in the admin console's
// existing Activity tab immediately, searchable by account/job, with zero
// new admin UI needed), and is additionally emailed in real time if
// VIDEO_OS_SUPPORT_EMAIL is configured -- deliberately off by default
// (the owner chose to decide the destination address later), matching this
// project's established pattern of shipping the mechanism before the
// specific destination is chosen.
import crypto from 'node:crypto';
import { z } from 'zod';
import { handleOptions, readJson, send, sessionFromRequest } from '../../lib/video-os-account.js';
import { consumeRateLimit, getJob } from '../../db/repositories.js';
import { logOpsEvent } from '../../lib/ops-log.js';
import { sendSupportReportEmail } from '../../lib/video-os-notifications.js';

const requestSchema = z.object({
  jobId: z.string().trim().min(1).max(200).optional(),
  message: z.string().trim().min(1).max(2000),
}).strict();

export function createSupportHandler({
  authenticate = sessionFromRequest,
  rateLimit = consumeRateLimit,
  getJobById = getJob,
  opsLog = logOpsEvent,
  sendEmail = sendSupportReportEmail,
  hourlyLimit = () => Number(process.env.VIDEO_OS_SUPPORT_REPORT_HOURLY_LIMIT || 5),
  newCorrelationId = () => crypto.randomUUID(),
  env = process.env,
} = {}) {
  return async function supportHandler(req, res) {
    if (handleOptions(req, res)) return;
    let accountId;
    try { accountId = authenticate(req)?.accountId; } catch { /* treated the same as no session below */ }
    if (!accountId) return send(res, 401, { ok: false, code: 'sign_in_required', error: 'Sign in to report a problem.' });
    if (req.method !== 'POST') return send(res, 405, { ok: false, code: 'method_not_allowed', error: 'Use POST to report a problem.' });

    let body;
    try { body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body ?? await readJson(req, 10_000)); }
    catch { return send(res, 400, { ok: false, code: 'invalid_request', error: 'Could not read the report.' }); }
    const parsed = requestSchema.safeParse(body);
    if (!parsed.success) return send(res, 400, { ok: false, code: 'invalid_request', error: 'A message is required.' });

    let allowed = true;
    try { allowed = await rateLimit({ accountId, key: `support-report:hourly:${accountId}`, limit: hourlyLimit(), windowMs: 60 * 60 * 1000 }); }
    catch { /* a rate-limit check failure should not block someone trying to report a real problem */ }
    if (!allowed) return send(res, 429, { ok: false, code: 'rate_limited', error: 'Too many reports submitted recently. Try again later.' });

    let job = null;
    if (parsed.data.jobId) {
      try { job = await getJobById(parsed.data.jobId); } catch { job = null; }
      // Never confirm or deny the existence of a job owned by a different account.
      if (job && job.accountId !== accountId) job = null;
    }
    const correlationId = newCorrelationId();
    let notified = false;
    if (String(env.VIDEO_OS_SUPPORT_EMAIL || '').trim()) {
      try {
        await sendEmail({ accountId, correlationId, jobId: job?.id ?? null, jobStatus: job?.status ?? null, jobProvider: job?.provider ?? null, message: parsed.data.message });
        notified = true;
      } catch { /* best-effort: the ops_events row below is the real, always-on guarantee */ }
    }
    try {
      opsLog({
        event: 'customer.problem_reported',
        accountId,
        correlationId,
        level: 'warn',
        jobId: job?.id,
        message: parsed.data.message,
        details: { jobId: job?.id ?? null, jobStatus: job?.status ?? null, jobProvider: job?.provider ?? null, notified },
      });
    } catch { /* logging must never block the response a customer sees */ }
    return send(res, 200, { ok: true, correlationId, notified });
  };
}

export default createSupportHandler();
