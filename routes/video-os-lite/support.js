// Reports are stored for the admin console's Activity tab. A configured
// support mailbox also receives a best-effort notification after storage.
import crypto from 'node:crypto';
import { z } from 'zod';
import { handleOptions, readJson, send, sessionFromRequest } from '../../lib/video-os-account.js';
import { consumeRateLimit, getJob } from '../../db/repositories.js';
import { prepareOpsEvent, writeOpsEvent } from '../../lib/ops-log.js';
import { sendSupportReportEmail } from '../../lib/video-os-notifications.js';

const requestSchema = z.object({
  jobId: z.string().trim().min(1).max(200).optional(),
  message: z.string().trim().min(1).max(2000),
}).strict();

const reportUnavailable = { ok: false, code: 'support_unavailable', error: 'Could not save your report. Try again later.' };

export function createSupportHandler({
  authenticate = sessionFromRequest,
  rateLimit = consumeRateLimit,
  getJobById = getJob,
  opsWriter,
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

    let allowed;
    try { allowed = await rateLimit({ accountId, key: `support-report:hourly:${accountId}`, limit: hourlyLimit(), windowMs: 60 * 60 * 1000 }); }
    catch { return send(res, 503, reportUnavailable); }
    if (!allowed) return send(res, 429, { ok: false, code: 'rate_limited', error: 'Too many reports submitted recently. Try again later.' });

    let job = null;
    if (parsed.data.jobId) {
      try { job = await getJobById(parsed.data.jobId); } catch { job = null; }
      // Never confirm or deny the existence of a job owned by a different account.
      if (job && job.accountId !== accountId) job = null;
    }
    const correlationId = newCorrelationId();
    const message = parsed.data.message;
    const details = { jobId: job?.id ?? null, jobStatus: job?.status ?? null, jobProvider: job?.provider ?? null };
    const { row } = prepareOpsEvent({ event: 'customer.problem_reported', accountId, correlationId, level: 'warn', jobId: job?.id, message, details });
    if (!(await writeOpsEvent(row, opsWriter, { audit: true }))) return send(res, 503, reportUnavailable);

    let notified = false;
    if (String(env.VIDEO_OS_SUPPORT_EMAIL || '').trim()) {
      try {
        await sendEmail({ accountId, correlationId, message, ...details });
        notified = true;
      } catch { /* The report is already saved. */ }
    }
    return send(res, 200, { ok: true, correlationId, notified });
  };
}

export default createSupportHandler();
