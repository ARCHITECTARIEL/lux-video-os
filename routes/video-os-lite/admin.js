// Routed through the consolidated workspace function to stay within the Vercel function limit.
import crypto from 'node:crypto';
import { sql } from 'drizzle-orm';
import { dispatchClaimedJob } from '../../api/video-os-lite/render-v2.js';
import { database } from '../../db/client.js';
import { logOpsEventAwaited, prepareOpsEvent, redactOpsValue, writeOpsEvent } from '../../lib/ops-log.js';
import {
  adminResolveJob, claimWorkflowStart, getAdminOverview, getJob, getJobEventTimeline, grantAdminCredit, listAdminTesters, listFailedOrStuckJobs,
  listMediaAssetsForJob, listRecentAccounts, listRecentCreditTransactions, listRecentJobs, listRecentStripeEvents,
  markJobReviewed, markJobVideoDeleted, quarantineMediaAsset, registerAdminTester, reserveRender, revokeAdminTester,
} from '../../db/repositories.js';
import { handleOptions, parseCookies, readJson, send, verifySessionToken } from '../../lib/video-os-account.js';
import { captureRouteError } from '../../lib/video-os-observability.js';
import { deletePrivateBlob, getPrivateBlob, PRIVATE_BLOB_CLASSIFICATIONS } from '../../lib/video-os-private-blob.js';
import { timingSafeMatch } from '../../lib/video-os-security.js';
import { getP0JobAttestation, P0JobAttestationError } from '../../db/p0-job-attestation.js';
import { handleProductionDbBindingDiagnostic } from '../../lib/production-db-binding-diagnostic.js';
import { handleCanaryScopeDiagnostic } from '../../lib/canary-scope-diagnostic.js';
import { reconcileStripePayments } from '../../lib/video-os-stripe-reconciliation.js';
import { renderRetryContract, reviewRetryDraft, studioRetryAction } from '../../lib/render-retry.js';
import { runWatchdogSweep } from '../../lib/video-os-watchdog.js';
import { ADMIN_ACTOR_TYPES, deferAdminResponse } from '../../lib/admin-request-audit.js';
import { standardNarrationRepository } from '../../db/standard-narration-repository.js';
import { STANDARD_NARRATION_REASON_CODES } from '../../lib/standard-narration-contract.js';
import { FinalDeliveryError, readAvailableFinalVideo } from '../../lib/video-os-final-delivery.js';

export function adminActorType(req, env = process.env) {
  const token = String(env.VIDEO_OS_ADMIN_TOKEN || '').trim();
  const cronSecret = String(env.CRON_SECRET || '').trim();
  const auth = /^Bearer ([^\s]+)$/i.exec(String(req.headers.authorization || ''))?.[1] || '';
  const diagnosticToken = String(env.VIDEO_OS_DB_BINDING_DIAGNOSTIC_OPERATOR_TOKEN || '').trim();
  if (diagnosticToken && timingSafeMatch(auth, diagnosticToken)) return 'none';
  if (token && timingSafeMatch(auth, token)) return 'admin_token';
  if (cronSecret && timingSafeMatch(auth, cronSecret)) return 'cron_secret';
  let cookieAdmin = false;
  try { cookieAdmin = verifySessionToken(parseCookies(req).vos_admin).accountId === 'admin'; } catch {}
  return cookieAdmin ? 'session' : 'none';
}

function isDiagnosticOperatorRequest(req, env = process.env) {
  const token = String(env.VIDEO_OS_ADMIN_TOKEN || '').trim();
  const match = /^Bearer ([^\s]+)$/i.exec(String(req.headers.authorization || ''));
  return Boolean(token && match) && timingSafeMatch(match[1], token);
}

const P0_ATTESTATION_MAX_WINDOW_MS = 2 * 60 * 60_000;
const ACTIVITY_DEFAULT_LIMIT = 50;
const ACTIVITY_MAX_LIMIT = 100;
const ACTIVITY_MAX_OFFSET = 10_000;
const OPS_LEVELS = new Set(['info', 'warn', 'error']);
const CRON_OPERATIONS = new Set(['watchdog-sweep', 'stripe-reconciliation']);
const WATCHDOG_CRON_PATH = '/api/video-os-lite/watchdog-cron';
const ADMIN_5XX_CODES = new Set(['stripe_not_configured', 'watchdog_dependencies_unhealthy', 'watchdog_heartbeat_unpersisted']);

function boundedQueryText(value, label, maxLength = 128) {
  const text = String(value || '').trim();
  if (text.length > maxLength) throw Object.assign(new Error(`${label} is too long.`), { statusCode: 400 });
  return text;
}

function boundedInteger(value, fallback, { min = 0, max } = {}) {
  if (value === null || value === undefined || value === '') return fallback;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < min || parsed > max) {
    throw Object.assign(new Error(`Expected a whole number between ${min} and ${max}.`), { statusCode: 400 });
  }
  return parsed;
}

function optionalDate(value, label) {
  if (!value) return null;
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) throw Object.assign(new Error(`${label} must be a valid date.`), { statusCode: 400 });
  return parsed;
}

export function parseActivityQuery(url, { requireEntity = false } = {}) {
  const entityId = boundedQueryText(url.searchParams.get('entityId'), 'entityId');
  if (requireEntity && !entityId) throw Object.assign(new Error('entityId is required.'), { statusCode: 400 });
  const level = boundedQueryText(url.searchParams.get('level'), 'level', 16).toLowerCase();
  if (level && !OPS_LEVELS.has(level)) throw Object.assign(new Error('level must be info, warn, or error.'), { statusCode: 400 });
  const from = optionalDate(url.searchParams.get('from'), 'from');
  const to = optionalDate(url.searchParams.get('to'), 'to');
  if (from && to && from > to) throw Object.assign(new Error('from must be earlier than to.'), { statusCode: 400 });
  return {
    accountId: boundedQueryText(url.searchParams.get('accountId'), 'accountId'),
    entityType: boundedQueryText(url.searchParams.get('entityType'), 'entityType', 32).toLowerCase(),
    entityId,
    event: boundedQueryText(url.searchParams.get('event'), 'event', 96),
    level,
    code: boundedQueryText(url.searchParams.get('code'), 'code', 80),
    from,
    to,
    limit: boundedInteger(url.searchParams.get('limit'), ACTIVITY_DEFAULT_LIMIT, { min: 1, max: ACTIVITY_MAX_LIMIT }),
    offset: boundedInteger(url.searchParams.get('offset'), 0, { min: 0, max: ACTIVITY_MAX_OFFSET }),
  };
}

function withoutTotalCount(row) {
  const { totalCount: _totalCount, ...event } = row;
  return event;
}

function pagedRows(rows, limit, offset) {
  // The CTE queries below deliberately return one count-only row when an
  // offset is past the last event. Filtering that placeholder preserves an
  // honest total while keeping the API's events collection empty.
  const events = rows.filter((row) => row.id).map(withoutTotalCount);
  const total = Number(rows[0]?.totalCount || 0);
  return { events, page: { limit, offset, total, hasMore: offset + events.length < total } };
}

// All values in these admin queries are bound through Drizzle's sql tag.
// The activity surface is deliberately read-only and never accepts a raw
// sort expression, column name, or SQL fragment from the request.
export async function listOpsActivity(filters, db = database()) {
  const conditions = [sql`true`];
  if (filters.accountId) conditions.push(sql`account_id = ${filters.accountId}`);
  if (filters.entityType) conditions.push(sql`entity_type = ${filters.entityType}`);
  if (filters.entityId) conditions.push(sql`entity_id = ${filters.entityId}`);
  if (filters.event) conditions.push(sql`event = ${filters.event}`);
  if (filters.level) conditions.push(sql`level = ${filters.level}`);
  if (filters.code === 'UNCODED') conditions.push(sql`code is null`);
  else if (filters.code) conditions.push(sql`code = ${filters.code}`);
  if (filters.from) conditions.push(sql`created_at >= ${filters.from}`);
  if (filters.to) conditions.push(sql`created_at <= ${filters.to}`);
  const result = await db.execute(sql`
    with filtered as (
      select id, created_at as "createdAt", level, event,
        account_id as "accountId", entity_type as "entityType", entity_id as "entityId",
        correlation_id as "correlationId", code, http_status as "httpStatus", message, details
      from ops_events
      where ${sql.join(conditions, sql` and `)}
    ), counted as (
      select count(*)::int as "totalCount" from filtered
    ), paged as (
      select * from filtered order by "createdAt" desc, id desc
      limit ${filters.limit} offset ${filters.offset}
    )
    select paged.*, counted."totalCount"
    from counted left join paged on true
    order by paged."createdAt" desc, paged.id desc
  `);
  const rows = result.rows || [];
  return pagedRows(rows, filters.limit, filters.offset);
}

export async function getOpsCodeSummary(db = database()) {
  const result = await db.execute(sql`
    select coalesce(code, 'UNCODED') as code, count(*)::int as count, max(created_at) as "latestAt"
    from ops_events
    where level = 'error' and created_at >= now() - interval '24 hours'
    group by coalesce(code, 'UNCODED')
    order by count(*) desc, coalesce(code, 'UNCODED') asc
    limit 20
  `);
  return result.rows || [];
}

export async function listEntityTimeline(filters, db = database()) {
  const entityType = filters.entityType || '';
  const result = await db.execute(sql`
    with timeline as (
      select 'ops'::text as source, oe.id::text as id, oe.created_at as "createdAt",
        oe.level, oe.event, oe.account_id as "accountId", oe.entity_type as "entityType",
        oe.entity_id as "entityId", oe.correlation_id as "correlationId", oe.code,
        oe.http_status as "httpStatus", oe.message, oe.details
      from ops_events oe
      where oe.entity_id = ${filters.entityId}
        and (${entityType} = '' or oe.entity_type = ${entityType})
      union all
      select 'job'::text as source, je.id::text as id, je.created_at as "createdAt",
        case when je.failure_category is not null or je.stage_to = 'failed' then 'error' else 'info' end as level,
        je.event_type as event, vj.account_id as "accountId", 'job'::text as "entityType",
        je.job_id as "entityId", je.correlation_id as "correlationId", je.failure_category as code,
        null::integer as "httpStatus", coalesce(je.details->>'message', '') as message,
        coalesce(je.details, '{}'::jsonb) || jsonb_build_object(
          'stageFrom', je.stage_from, 'stageTo', je.stage_to,
          'failureCategory', je.failure_category, 'provider', vj.provider
        ) as details
      from job_events je
      inner join video_jobs vj on vj.id = je.job_id
      where je.job_id = ${filters.entityId} and (${entityType} = '' or ${entityType} = 'job')
      union all
      select 'provider'::text as source, ple.id::text as id, ple.observed_at as "createdAt",
        case
          when plo.state in ('failed', 'ambiguous') or ple.provider_http_status >= 400 or ple.provider_code is not null then 'error'
          else 'info'
        end as level,
        ple.event_type as event, plo.application_account_id as "accountId",
        case
          when plo.job_id::text = ${filters.entityId} then 'job'
          when plo.identity_id::text = ${filters.entityId} then 'identity'
          else 'enrollment'
        end as "entityType",
        ${filters.entityId}::text as "entityId", ple.correlation_id as "correlationId",
        ple.provider_code as code, ple.provider_http_status as "httpStatus", ''::text as message,
        jsonb_strip_nulls(jsonb_build_object(
          'operationKind', plo.kind, 'operationState', plo.state, 'attempt', plo.attempt,
          'method', ple.method, 'pathTemplate', ple.path_template,
          'outcome', ple.outcome, 'observedResourceKind', ple.observed_resource_kind
        )) as details
      from provider_lifecycle_events ple
      inner join provider_lifecycle_operations plo
        on plo.id = ple.operation_id
        and plo.application_account_id = ple.application_account_id
        and plo.origin_scope_key = ple.origin_scope_key
      where (
        (${entityType} = '' and (
          plo.job_id::text = ${filters.entityId}
          or plo.identity_id::text = ${filters.entityId}
          or plo.enrollment_id::text = ${filters.entityId}
        ))
        or (${entityType} = 'job' and plo.job_id::text = ${filters.entityId})
        or (${entityType} = 'identity' and plo.identity_id::text = ${filters.entityId})
        or (${entityType} = 'enrollment' and plo.enrollment_id::text = ${filters.entityId})
      )
    ), counted as (
      select count(*)::int as "totalCount" from timeline
    ), paged as (
      select * from timeline order by "createdAt" desc, id desc
      limit ${filters.limit} offset ${filters.offset}
    )
    select paged.*, counted."totalCount"
    from counted left join paged on true
    order by paged."createdAt" desc, paged.id desc
  `);
  const rows = result.rows || [];
  return pagedRows(rows.map(row => row.id ? {
    ...row,
    details: redactOpsValue(row.details),
    message: redactOpsValue(row.message),
  } : row), filters.limit, filters.offset);
}

export function p0AttestationWindow(env = process.env, now = Date.now()) {
  const startedAt = Date.parse(String(env.VIDEO_OS_P0_ATTESTATION_STARTED_AT || ''));
  const expiresAt = Date.parse(String(env.VIDEO_OS_P0_ATTESTATION_EXPIRES_AT || ''));
  return env.VIDEO_OS_P0_ATTESTATION_ENABLED === 'true'
    && Number.isFinite(startedAt) && Number.isFinite(expiresAt)
    && startedAt <= now && expiresAt > now && expiresAt > startedAt
    && expiresAt - startedAt <= P0_ATTESTATION_MAX_WINDOW_MS;
}

function p0Response(res, status, payload) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'private, no-store, max-age=0');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');
  res.setHeader('Vary', 'Authorization');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.end(JSON.stringify(payload));
}

function p0BindingFromHeaders(headers = {}) {
  return {
    proofId: String(headers['x-p0-proof-id'] || '').trim(),
    jobId: String(headers['x-p0-job-id'] || '').trim(),
    correlationId: String(headers['x-p0-correlation-id'] || '').trim(),
    accountHash: String(headers['x-p0-account-hash'] || '').trim().toLowerCase(),
    deploymentIdHash: String(headers['x-p0-deployment-id-hash'] || '').trim().toLowerCase(),
    sourceCommitHash: String(headers['x-p0-source-commit-hash'] || '').trim().toLowerCase(),
    deploymentMode: String(headers['x-p0-deployment-mode'] || '').trim().toLowerCase(),
    renderMode: String(headers['x-p0-render-mode'] || '').trim(),
  };
}

function exactP0Host(req, env) {
  try {
    return env.VERCEL_ENV === 'production'
      && new URL(String(env.VIDEO_OS_PUBLIC_ORIGIN || '')).host === String(req.headers.host || '').toLowerCase();
  } catch {
    return false;
  }
}

export async function handleP0AttestationRequest(req, res, {
  env = process.env,
  now = Date.now(),
  attest = getP0JobAttestation,
} = {}) {
  if (!p0AttestationWindow(env, now) || !exactP0Host(req, env)) {
    return p0Response(res, 404, { ok: false, code: 'attestation_unavailable' });
  }
  if (req.method !== 'GET') return p0Response(res, 405, { ok: false, code: 'method_not_allowed' });
  if (!isDiagnosticOperatorRequest(req, env)) {
    return p0Response(res, 401, { ok: false, code: 'operator_required' });
  }
  try {
    const result = await attest(p0BindingFromHeaders(req.headers), { env });
    return p0Response(res, 200, result);
  } catch (error) {
    if (error instanceof P0JobAttestationError) {
      return p0Response(res, error.statusCode, { ok: false, code: error.code });
    }
    return p0Response(res, 503, { ok: false, code: 'attestation_unavailable' });
  }
}

function adminJobWithRetry(job) {
  const action = studioRetryAction(job);
  if (action) return { ...job, retryAction: action === 'draft' ? 'studio' : action };
  const legacyRetry = renderRetryContract(job) === 'legacy' && ['ready', 'failed', 'cancelled'].includes(job.status);
  return { ...job, retryAction: legacyRetry ? 'admin' : null };
}

async function jobsSummary() {
  const jobs = await listRecentJobs(100);
  const failed = jobs.filter((job) => job.status === 'failed').length;
  const rendering = jobs.filter((job) => ['provider_submitted', 'provider_rendering', 'finishing'].includes(job.status)).length;
  const ready = jobs.filter((job) => job.status === 'ready').length;
  return { summary: { total: jobs.length, rendering, ready, failed }, jobs: jobs.map(adminJobWithRetry) };
}

function jsonFailure(res, status, error) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.end(JSON.stringify({ ok: false, error }));
}

// Admin video preview/download is intentionally its own path, not a
// permissive mode of api/video-os-lite/download-v2.js: that route enforces
// the customer's own session owns the job (getOwnedJob), which an admin
// reviewing any account's video never will. isAdminRequest() above is the
// authorization boundary here instead.
async function handleVideoStream(req, res, jobId) {
  if (!jobId) return jsonFailure(res, 400, 'jobId is required.');
  const job = await getJob(jobId);
  if (!job) return jsonFailure(res, 404, 'Job not found.');
  let result;
  try {
    result = await readAvailableFinalVideo(job);
  } catch (error) {
    if (error instanceof FinalDeliveryError) return jsonFailure(res, error.statusCode, error.message);
    throw error;
  }
  res.statusCode = 200;
  res.setHeader('Content-Type', 'video/mp4');
  res.setHeader('Content-Disposition', 'inline');
  res.setHeader('Cache-Control', 'private, no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  if (result.etag) res.setHeader('ETag', result.etag);
  res.setHeader('Content-Length', String(result.bytes.length));
  res.end(result.bytes);
}

async function handleGet(req, res, operation, url) {
  if (operation === 'jobs') return send(res, 200, { ok: true, ...(await jobsSummary()) });
  if (operation === 'overview') return send(res, 200, { ok: true, overview: await getAdminOverview() });
  if (operation === 'attention') return send(res, 200, { ok: true, jobs: (await listFailedOrStuckJobs(200)).map(adminJobWithRetry) });
  if (operation === 'testers') return send(res, 200, { ok: true, testers: await listAdminTesters() });
  if (operation === 'accounts') {
    const search = boundedQueryText(url.searchParams.get('search'), 'search', 160);
    return send(res, 200, { ok: true, accounts: await listRecentAccounts(200, search) });
  }
  if (operation === 'credit-ledger') return send(res, 200, { ok: true, transactions: await listRecentCreditTransactions(200) });
  if (operation === 'stripe-events') return send(res, 200, { ok: true, events: await listRecentStripeEvents(200) });
  if (operation === 'activity') {
    const activity = await listOpsActivity(parseActivityQuery(url));
    return send(res, 200, { ok: true, ...activity });
  }
  if (operation === 'activity-summary') {
    return send(res, 200, { ok: true, windowHours: 24, codes: await getOpsCodeSummary() });
  }
  if (operation === 'entity-timeline') {
    const filters = parseActivityQuery(url, { requireEntity: true });
    const timeline = await listEntityTimeline(filters);
    return send(res, 200, { ok: true, entity: { type: filters.entityType || null, id: filters.entityId }, ...timeline });
  }
  if (operation === 'video') return handleVideoStream(req, res, String(url.searchParams.get('jobId') || '').trim());
  if (operation === 'job-events') {
    const jobId = String(url.searchParams.get('jobId') || '').trim();
    if (!jobId) return send(res, 400, { ok: false, error: 'jobId is required.' });
    return send(res, 200, { ok: true, jobId, events: await getJobEventTimeline(jobId) });
  }
  if (operation === 'job-assets') {
    const jobId = String(url.searchParams.get('jobId') || '').trim();
    if (!jobId) return send(res, 400, { ok: false, error: 'jobId is required.' });
    return send(res, 200, { ok: true, jobId, assets: await listMediaAssetsForJob(jobId) });
  }
  return send(res, 400, { ok: false, error: `Unknown admin operation: ${operation}` });
}

async function handleDeleteVideo(jobId) {
  const job = await getJob(jobId);
  if (!job) return null;
  const pathname = job.output?.privatePathname;
  if (pathname) {
    const existing = await getPrivateBlob(pathname);
    if (existing?.blob?.etag) {
      // Best-effort: if the Blob is already gone or the etag has moved on,
      // the DB-side videoDeletedAt marker below is still the source of
      // truth for "is this available," so a Blob-side failure here must
      // not block that.
      await deletePrivateBlob(PRIVATE_BLOB_CLASSIFICATIONS.FINISHED_CUSTOMER_VIDEO, pathname, { ifMatch: existing.blob.etag }).catch(() => {});
    }
  }
  return markJobVideoDeleted(jobId);
}

const ADMIN_RETRY_UUID_NAMESPACE = Buffer.from('0ccdfab1fe2b44dbad6abe7a4924fa05', 'hex');

function adminRetryKey(jobId) {
  // UUIDv8 carries a namespaced SHA-256 digest for a stable reservation identity.
  const bytes = crypto.createHash('sha256').update(ADMIN_RETRY_UUID_NAMESPACE).update(jobId).digest();
  bytes[6] = (bytes[6] & 0x0f) | 0x80;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  return bytes.subarray(0, 16).toString('hex').replace(/^(........)(....)(....)(....)(............)$/, '$1-$2-$3-$4-$5');
}

// Use the customer reservation path so a new Standard retry rechecks consent,
// sources, entitlement and credits against a fresh one-time quote.
async function reserveStandardRetry(job, reservation, repository, existing) {
  const binding = job.input || {};
  const audioAssetId = binding.audioReference?.assetId;
  if (!binding.projectId || !binding.identityId || !audioAssetId || !binding.narrationConsentId || !binding.initiatingUser) {
    throw Object.assign(new Error('Standard job is missing the binding fields a retry needs.'), { statusCode: 409, failureCategory: 'RECONCILIATION' });
  }
  const quote = existing
    ? { id: existing.input?.quoteId, contractVersion: existing.input?.contractVersion }
    : await repository.createQuote(job.accountId, binding.initiatingUser, {
      projectId: binding.projectId, identityId: binding.identityId, audioAssetId, narrationConsentId: binding.narrationConsentId, format: job.format,
    });
  return repository.reserveRender({
    ...reservation,
    input: {
      contractVersion: quote.contractVersion, quoteId: quote.id, narrationConsentId: binding.narrationConsentId,
      projectId: binding.projectId, identityId: binding.identityId, audioReference: { assetId: audioAssetId },
      initiatingUser: binding.initiatingUser,
    },
  });
}

async function handleRetryJob(jobId, {
  getJob: readJob = getJob,
  reserveRender: reserve = reserveRender,
  standardNarrationRepository: standardRepository = standardNarrationRepository,
  claimWorkflowStart: claim = claimWorkflowStart,
  dispatchClaimedJob: dispatch = dispatchClaimedJob,
} = {}) {
  const job = await readJob(jobId);
  if (!job) return null;
  const contract = renderRetryContract(job);
  if (contract !== 'legacy') {
    // Current render contracts require new customer review, pricing and consent checks.
    if (reviewRetryDraft(job)) return { retryInStudio: true, jobId: job.id };
    const message = studioRetryAction(job) === 'recovery'
      ? 'Check the recorded provider render before starting a retry.'
      : 'A Studio retry is unavailable for this render.';
    throw Object.assign(new Error(message), { statusCode: 409, failureCategory: 'RECONCILIATION' });
  }
  // Each source job has one child retry. A further attempt can target that child.
  const idempotencyKey = adminRetryKey(job.id);
  const reservation = {
    jobId: `job-${idempotencyKey}`, accountId: job.accountId, idempotencyKey,
    correlationId: `admin-retry-${job.id}`, title: job.title, format: job.format,
  };
  const verifyRetry = existing => {
    if (!existing) return null;
    if (existing.id !== reservation.jobId || existing.accountId !== job.accountId || existing.provider !== job.provider
      || existing.idempotencyKey !== idempotencyKey || existing.correlationId !== reservation.correlationId) {
      throw Object.assign(new Error('Retry reservation does not match the original job.'), { statusCode: 409, failureCategory: 'RECONCILIATION' });
    }
    return existing;
  };
  const existing = verifyRetry(await readJob(reservation.jobId));
  if (existing && existing.status !== 'reserved') return { job: existing, replayed: true };
  if (!existing && !['ready', 'failed', 'cancelled'].includes(job.status)) {
    throw Object.assign(new Error('Wait for this render to finish or be resolved before retrying.'), { statusCode: 409, failureCategory: 'RECONCILIATION' });
  }

  let reserved;
  if (job.provider === 'sadtalker') {
    try {
      reserved = await reserveStandardRetry(job, reservation, standardRepository, existing);
    } catch (error) {
      // Concurrent requests may propose separate quotes. Revalidate the winning
      // quote before claiming a reservation left behind before dispatch.
      if (existing || error?.code !== STANDARD_NARRATION_REASON_CODES.IDEMPOTENCY_MISMATCH) throw error;
      const raced = verifyRetry(await readJob(reservation.jobId));
      if (!raced) throw error;
      if (raced.status !== 'reserved') return { job: raced, replayed: true };
      reserved = await reserveStandardRetry(job, reservation, standardRepository, raced);
    }
  } else {
    reserved = await reserve({ ...reservation, provider: job.provider, costCredits: job.costCredits, input: job.input });
  }
  const retry = verifyRetry(reserved.job);
  if (retry.status === 'reserved' && await claim(retry.id)) await dispatch(retry.id, job.provider);
  return { job: await readJob(retry.id), replayed: reserved.replayed };
}

async function completeWatchdogSweep(deps, options) {
  const sweep = await (deps.runWatchdogSweep || runWatchdogSweep)(options);
  // An overlapping delivery cannot certify that its winning peer finished.
  if (sweep.claimConflicts > 0) return { sweep, heartbeatPersisted: false, overlap: true };
  const { entry, row } = prepareOpsEvent({
    level: 'info', persist: true, event: 'watchdog_heartbeat', status: 200,
    code: 'WATCHDOG_SWEEP_COMPLETED', message: 'Watchdog sweep completed.',
    details: { oldestStaleAgeMinutes: sweep.oldestStaleAgeMinutes || 0 },
  });
  console.log(JSON.stringify(entry));
  const heartbeatPersisted = await writeOpsEvent(row, deps.opsWriter, { audit: true });
  return { sweep, heartbeatPersisted, overlap: false };
}

function watchdogSweepStatus(sweep) {
  return sweep.severity === 'critical' || sweep.alerted > 0 || sweep.timedOut > 0 || sweep.released > 0
    || sweep.jobs?.recovery?.some(job => job.outcome === 'recovery_failed') || sweep.hostedConsentUrlCleanup?.failed
    ? 'warn' : 'ok';
}

async function nativeWatchdogReady(env, probe) {
  if (![env.DATABASE_URL, env.BLOB_READ_WRITE_TOKEN, env.HEYGEN_API_KEY].every(value => String(value || '').trim())) return false;
  let timer;
  try {
    await Promise.race([
      Promise.resolve().then(probe),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('timeout')), 2000); }),
    ]);
    return true;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

async function handlePost(req, res, operation, deps = {}) {
  const payload = await readJson(req, 5_000);
  if (operation === 'resolve-job') {
    const jobId = String(payload.jobId || '').trim();
    if (!jobId) return send(res, 400, { ok: false, error: 'jobId is required.' });
    const job = await adminResolveJob(jobId, payload.note);
    if (!job) return send(res, 404, { ok: false, error: 'Job not found.' });
    return send(res, 200, { ok: true, job: adminJobWithRetry(job) });
  }
  if (operation === 'approve-job') {
    const jobId = String(payload.jobId || '').trim();
    if (!jobId) return send(res, 400, { ok: false, error: 'jobId is required.' });
    const job = await markJobReviewed(jobId);
    if (!job) return send(res, 404, { ok: false, error: 'Job not found.' });
    return send(res, 200, { ok: true, job: adminJobWithRetry(job) });
  }
  if (operation === 'delete-video') {
    const jobId = String(payload.jobId || '').trim();
    if (!jobId) return send(res, 400, { ok: false, error: 'jobId is required.' });
    const job = await (deps.handleDeleteVideo || handleDeleteVideo)(jobId);
    if (!job) return send(res, 404, { ok: false, error: 'Job not found.' });
    return send(res, 200, { ok: true, job: adminJobWithRetry(job) });
  }
  if (operation === 'retry-job') {
    const jobId = String(payload.jobId || '').trim();
    if (!jobId) return send(res, 400, { ok: false, error: 'jobId is required.' });
    const result = await handleRetryJob(jobId, deps);
    if (!result) return send(res, 404, { ok: false, error: 'Job not found.' });
    if (result.job) result.job = adminJobWithRetry(result.job);
    return send(res, 200, { ok: true, ...result });
  }
  if (operation === 'watchdog-sweep') {
    const staleAfterMinutes = Number(payload.staleAfterMinutes) || undefined;
    const { sweep, heartbeatPersisted, overlap } = await completeWatchdogSweep(deps, staleAfterMinutes ? { staleAfterMinutes } : undefined);
    if (overlap) return send(res, 409, { ok: false, code: 'watchdog_overlap_detected' });
    if (!heartbeatPersisted) return send(res, 503, { ok: false, code: 'watchdog_heartbeat_unpersisted' });
    return send(res, 200, { ok: true, sweep });
  }
  if (operation === 'stripe-reconciliation') {
    const lookbackHours = Number(payload.lookbackHours) || undefined;
    const reconciliation = await (deps.reconcileStripePayments || reconcileStripePayments)(lookbackHours ? { lookbackHours } : undefined);
    console.log(JSON.stringify({ event: 'video_os_stripe_reconciliation', mismatchCount: reconciliation.mismatchCount, sessionsChecked: reconciliation.sessionsChecked }));
    return send(res, 200, { ok: true, reconciliation });
  }
  if (operation === 'grant-credit') {
    const accountId = String(payload.accountId || '').trim();
    const amount = Number(payload.amount);
    const idempotencyKey = String(payload.idempotencyKey || '').trim();
    if (!accountId) return send(res, 400, { ok: false, error: 'accountId is required.' });
    if (!Number.isInteger(amount) || amount === 0 || Math.abs(amount) > 100_000) return send(res, 400, { ok: false, error: 'amount must be a non-zero integer with a magnitude of 100,000 or less.' });
    if (!idempotencyKey) return send(res, 400, { ok: false, error: 'idempotencyKey is required.' });
    const result = await (deps.grantAdminCredit || grantAdminCredit)({ accountId, amount, note: payload.note, idempotencyKey });
    await logOpsEventAwaited({ level: 'info', persist: true, event: 'admin.credit.granted', accountId, code: result.duplicate ? 'CREDIT_GRANT_REPLAYED' : 'CREDIT_GRANTED', message: 'Admin credit grant was recorded.', details: { adminActor: 'admin', amount, duplicate: Boolean(result.duplicate) } }, { writer: deps.opsWriter });
    return send(res, 200, { ok: true, ...result });
  }
  if (operation === 'quarantine-asset') {
    const mediaAssetId = String(payload.mediaAssetId || '').trim();
    if (!mediaAssetId) return send(res, 400, { ok: false, error: 'mediaAssetId is required.' });
    const asset = await (deps.quarantineMediaAsset || quarantineMediaAsset)(mediaAssetId);
    if (!asset) return send(res, 404, { ok: false, error: 'Media asset not found.' });
    // The free-form reason is not logged because it may contain private data.
    // media_assets has no reason column; see quarantineMediaAsset().
    await logOpsEventAwaited({ level: 'info', persist: true, event: 'admin.asset.quarantined', accountId: asset.accountId, entityType: 'asset', entityId: mediaAssetId, message: 'Admin asset quarantine was recorded.', details: { adminActor: 'admin' } }, { writer: deps.opsWriter });
    return send(res, 200, { ok: true, asset });
  }
  if (operation === 'register-tester') {
    const email = String(payload.email || '').trim();
    const name = String(payload.name || '').trim();
    const credits = Number(payload.credits) || 5000;
    const note = String(payload.note || '').trim();
    if (!email) return send(res, 400, { ok: false, error: 'email is required.' });
    const tester = await (deps.registerAdminTester || registerAdminTester)({ email, name, credits, note });
    await logOpsEventAwaited({ level: 'info', persist: true, event: 'admin.tester.registered', accountId: tester.account?.id, message: 'Admin tester registration was recorded.', details: { adminActor: 'admin', testerDomain: /^[^@\s]+@([a-z0-9.-]+)$/i.exec(email)?.[1] || '[redacted]' } }, { writer: deps.opsWriter });
    return send(res, 200, { ok: true, tester });
  }
  if (operation === 'revoke-tester') {
    const accountId = String(payload.accountId || '').trim();
    if (!accountId) return send(res, 400, { ok: false, error: 'accountId is required.' });
    const result = await revokeAdminTester(accountId);
    console.log(JSON.stringify({ event: 'video_os_admin_revoke_tester', accountId }));
    return send(res, 200, { ok: true, result });
  }
  return send(res, 400, { ok: false, error: `Unknown admin operation: ${operation}` });
}

export function createAdminHandler(deps = {}) {
  return async function handler(req, res) {
    const env = deps.env || process.env;
    const url = new URL(req.url, `https://${req.headers.host || 'lux-video-os.vercel.app'}`);
    const nativeCron = url.pathname === WATCHDOG_CRON_PATH;
    const operation = nativeCron ? 'watchdog-sweep' : url.searchParams.get('operation') || 'jobs';
    let actorType = 'none';
    try {
      if (deps.resolveAdminActor) actorType = deps.resolveAdminActor(req, env);
      else if (deps.isAdminRequest) actorType = deps.isAdminRequest(req) ? 'admin_token' : 'none';
      else actorType = adminActorType(req, env);
    } catch {
      actorType = 'none';
    }
    if (!ADMIN_ACTOR_TYPES.has(actorType)) actorType = 'none';
    const deferred = deferAdminResponse(req, res, {
      operation, actorType, env, writer: deps.opsWriter, fetchImpl: deps.fetchImpl,
    });
    try {
      if (actorType === 'cron_secret' && !CRON_OPERATIONS.has(operation)) {
        return send(res, 403, { ok: false, code: 'cron_scope_forbidden' });
      }
      if (operation === 'p0-attestation') return await handleP0AttestationRequest(req, res);
      if (operation === 'canary-scope') {
        if (req.method !== 'GET') {
          res.setHeader('Allow', 'GET');
          return send(res, 405, { ok: false, error: 'Canary scope requires GET.' });
        }
        return await handleCanaryScopeDiagnostic(req, res);
      }
      if (operation === 'db-binding' && req.method === 'GET') {
        return await handleProductionDbBindingDiagnostic(req, res, { requireOperator: true });
      }
      if (handleOptions(req, res)) return;
      if (!['GET', 'POST'].includes(req.method)) return send(res, 405, { ok: false, error: 'Use GET or POST for admin requests.' });
      try {
        if (nativeCron) {
          if (req.method !== 'GET') {
            res.setHeader('Allow', 'GET');
            return send(res, 405, { ok: false, code: 'method_not_allowed' });
          }
          if (actorType !== 'cron_secret') {
            return send(res, actorType === 'none' ? 401 : 403, { ok: false, code: 'cron_auth_required' });
          }
          const probe = deps.watchdogDbProbe || (() => database().execute(sql`select 1`));
          if (!await nativeWatchdogReady(env, probe)) {
            return send(res, 503, { ok: false, code: 'watchdog_dependencies_unhealthy' });
          }
          const { sweep, heartbeatPersisted, overlap } = await completeWatchdogSweep(deps);
          if (overlap) return send(res, 409, { ok: false, code: 'watchdog_overlap_detected' });
          if (!heartbeatPersisted) return send(res, 503, { ok: false, code: 'watchdog_heartbeat_unpersisted' });
          return send(res, 200, { ok: true, status: watchdogSweepStatus(sweep),
            oldestStaleAgeMinutes: sweep.oldestStaleAgeMinutes || 0 });
        }
        if (actorType === 'none') return send(res, 401, { ok: false, error: 'Admin login required.' });
        if (req.method === 'POST') return await handlePost(req, res, operation, deps);
        return await handleGet(req, res, operation, url);
      } catch (error) {
        captureRouteError(error, { route: 'admin', failureCategory: error?.failureCategory || 'ADMIN' });
        if (res.headersSent) return; // a streaming response (operation=video) may have already started
        const status = Number.isInteger(error?.statusCode) && error.statusCode >= 400 && error.statusCode <= 599 ? error.statusCode : 500;
        const code = ADMIN_5XX_CODES.has(error?.code) ? error.code : 'admin_internal_error';
        send(res, status, { ok: false, error: status < 500 ? error.message : 'Admin request failed.', ...(status >= 500 ? { code } : {}) });
      }
    } finally {
      await deferred.wait();
    }
  };
}

export default createAdminHandler();
