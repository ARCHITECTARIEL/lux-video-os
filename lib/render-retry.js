import { classifyLuxifyMarker } from './luxify-contract.js';
import { assertPersistedLuxifyJob } from './luxify-job-binding.js';
import { hasScriptedPhotoContractMarker, isScriptedPhotoRequest, renderTierForJob } from './scripted-photo-contract.js';
import { scriptedPhotoSaveProjectRequestSchema } from './video-os-validation.js';

const uncertainFailureCategories = new Set([
  'ADMIN_MANUAL_RESOLUTION', 'PROVIDER_CANCEL_UNKNOWN', 'PROVIDER_IDENTITY_MISSING',
  'PROVIDER_POLL', 'PROVIDER_RETRY_DEFERRED', 'PROVIDER_RETRYABLE', 'PROVIDER_SUBMIT_UNKNOWN', 'PROVIDER_TIMEOUT',
]);

export function renderRetryContract(job) {
  const cinematic = classifyLuxifyMarker(job.input, { provider: job.provider });
  if (cinematic) return cinematic === 'luxify' ? 'luxify' : 'unsupported';
  if (isScriptedPhotoRequest(job.input) && job.provider === 'heygen') return 'scripted-photo';
  if (hasScriptedPhotoContractMarker(job.input)) return 'unsupported';
  return ['heygen', 'sadtalker'].includes(job.provider) ? 'legacy' : 'unsupported';
}

export function studioRetryAction(job) {
  const contract = renderRetryContract(job);
  if (!['scripted-photo', 'luxify'].includes(contract) || !['failed', 'cancelled'].includes(job.status)) return null;
  // An application timeout can release credits before the upstream render ends.
  // Recover a claimed provider submission before starting another paid render.
  const submissionClaimed = job.providerJobId || job.output?.heygenSubmission?.claimedAt;
  if (uncertainFailureCategories.has(job.failureCategory)
    || (submissionClaimed && job.failureCategory !== 'PROVIDER_REJECTED')) return 'recovery';
  return 'draft';
}

export function reviewRetryDraft(job) {
  if (studioRetryAction(job) !== 'draft') return null;
  if (renderRetryContract(job) === 'luxify') {
    try {
      const { intent } = assertPersistedLuxifyJob(job);
      const { title, prompt, lookIdentityIds, aspectRatio, resolution, durationSeconds } = intent;
      return { mode: 'luxify', title, prompt, lookIdentityIds, aspectRatio, resolution, durationSeconds };
    } catch { return null; }
  }
  const { contractVersion, tier, script, identityId } = job.input;
  const { title, format, projectId } = job;
  try {
    renderTierForJob(job);
  } catch { return null; }
  if (job.input.projectId !== projectId
    || !scriptedPhotoSaveProjectRequestSchema.safeParse({ action: 'save-project', contractVersion, projectId, tier, title, format, script, identityId }).success) return null;
  return { mode: 'scripted-photo', tier, title, format, script, identityId };
}
