import {
  buildProviderReconsentRequest,
  clearEnrollmentResume,
  createIdempotencyKey,
  ENROLLMENT_CONTRACT_VERSION,
  ENROLLMENT_POLICY_VERSION,
  ENROLLMENT_PURPOSE,
  readEnrollmentResume,
  uploadEnrollmentVideo,
  writeEnrollmentResume,
} from './enrollment-client.js';
import {
  cameraAccessMessage,
  plainMediaError,
  PHOTO_CAPTURE_LIMITS,
  PHOTO_TOO_SMALL_MESSAGE,
  planPhotoDownscale,
  portraitCameraConstraintAttempts,
  portraitCropLayout,
  prefersNativePhotoCapture,
  preferredRecorderMimeType,
  recorderFileExtension,
  recordingWallClockSeconds,
  selectSnapshotEncoding,
  signedOutNotice,
  validateVideoFile,
  VIDEO_TYPES,
} from './identity-capture.js';
import {
  ENROLLMENT_SCRIPT_LINES,
  nextScriptLineIndex,
  scriptLineIndexAt,
} from './script-pace.js';

const DEFAULT_VIDEO_LIMITS = Object.freeze({
  maximumSizeInBytes: 100 * 1024 * 1024,
  minimumDurationSeconds: 5,
  maximumDurationSeconds: 60,
  maximumDimensionPx: 4096,
  allowedContentTypes: [...VIDEO_TYPES],
});
const ENROLLMENT_ACTIVE_STATES = new Set(['AWAITING_UPLOAD', 'SOURCE_HASHING', 'AWAITING_EXTRACTION_CONSENT', 'EXTRACTION_QUEUED', 'EXTRACTING']);
const ENROLLMENT_TERMINAL_STATES = new Set(['FAILED', 'REVOKED', 'EXPIRED', 'CANCELLED', 'CANCELED']);
const ENROLLMENT_FAILURE_PLAIN = Object.freeze({
  FRAME_RATE_UNAVAILABLE: 'This recording needs a frame rate we can verify. Record it again, or upload a phone video with a steady frame rate.',
  FRAME_RATE_LIMIT: 'This video is faster than 120 frames per second. Record it again, or upload a slower phone video.',
  PIXEL_RATE_LIMIT: 'This video is too large and too fast to prepare. Use a smaller or slower recording.',
  PIXEL_AREA_LIMIT: 'This video is too large to prepare. Use a smaller recording.',
  DIMENSION_LIMIT: 'This video is wider or taller than 4096 pixels. Use a smaller recording.',
  DIMENSIONS_UNAVAILABLE: 'This video size could not be read. Record it again, or upload an MP4, MOV, or WebM file.',
  DURATION_MINIMUM: 'The phone video needs to be at least 5 seconds.',
  DURATION_LIMIT: 'The phone video needs to be 60 seconds or shorter.',
  FRAME_COUNT_LIMIT: 'This video has too many frames to prepare. Use a shorter or slower recording.',
  VIDEO_FRAMES_REQUIRED: 'This video has no picture frames to prepare. Record it again.',
  VIDEO_CODEC_UNSUPPORTED: 'This video codec is not supported. Use an MP4, MOV, or WebM recording.',
  AUDIO_CODEC_UNSUPPORTED: 'This WebM recording needs Opus audio. Record it again, or upload an MP4.',
  CONTAINER_UNSUPPORTED: 'Use an MP4, MOV, or WebM video.',
  VIDEO_STREAM_REQUIRED: 'This file needs a video track. Record it again, or choose a phone video.',
  AUDIO_STREAM_REQUIRED: 'This file needs an audio track. Record it again with the microphone on.',
  STREAM_COUNT_UNSUPPORTED: 'Use a video with one picture track and one audio track.',
  AUDIO_NEAR_SILENT: 'This recording is too quiet to prepare a voice. Record it again somewhere quieter.',
  EMPTY_MEDIA: 'This video file is empty. Choose the recording again.',
  SOURCE_BYTE_LIMIT: 'This video is larger than 100 MB. Use a shorter recording.',
  MEDIA_INSPECTION_FAILED: 'This video could not be read. Record it again, or upload an MP4, MOV, or WebM file.',
  VIDEO_DECODE_FAILED: 'This video could not be played back for setup. Record it again, or upload an MP4.',
  FFMPEG_TIMEOUT: 'Preparing this video took too long. Record a shorter video and try again.',
  FFMPEG_UNAVAILABLE: 'Video preparation is unavailable right now. Try again in a little while.',
});
const CONSENT_IDS = ['consent-face', 'consent-extraction', 'consent-voice', 'consent-process', 'consent-archive', 'consent-provider-exposure'];
const REQUEST_TIMEOUT_MS = 30_000;
const ENROLLMENT_POLL_MS = 2_000;
const ENROLLMENT_POLL_LIMIT = 180;

const state = {
  accountId: null,
  step: 1,
  photoFile: null,
  photoAssetId: null,
  photoUrl: null,
  videoFile: null,
  videoUrl: null,
  videoMetadata: null,
  videoAccepted: false,
  videoLimits: { ...DEFAULT_VIDEO_LIMITS },
  recorder: null,
  recordingTimer: null,
  captureRequestToken: 0,
  photoCamera: null,
  photoCaptureToken: 0,
  photoPrepareToken: 0,
  photoFrozenFrame: null,
  identities: [],
  providerSubmissionEnabled: false,
  hostedConsentByIdentity: new Map(),
  pendingHostedInvitations: new Map(),
  lastHostedConsentStatusFetchAt: 0,
  hostedConsentPollTimer: null,
  activeIdentityId: null,
  pollTimer: null,
  pollCount: 0,
  enrollmentEnabled: false,
  extractionEnabled: false,
  enrollments: [],
  activeEnrollment: null,
  enrollmentPollTimer: null,
  enrollmentPollCount: 0,
  uploadInstruction: null,
  uploadController: null,
  resume: null,
  consentSourceSignature: null,
  consentSourceHash: null,
  providerReconsentMode: false,
  providerReconsentIdempotencyKey: null,
  wizardOpener: null,
  menuOpener: null,
  submitting: false,
  uncertainCommit: null,
};

const $ = selector => document.querySelector(selector);

function setLocalPreviewSource(element, objectUrl) {
  // This URL is minted from a selected File/Blob and is never parsed as markup.
  element.src = objectUrl;
}

const api = async (url, options = {}) => {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  const method = String(options.method || 'GET').toUpperCase();
  try {
    const response = await fetch(url, {
      ...options,
      signal: controller.signal,
      headers: { 'Content-Type': 'application/json', ...(options.headers || {}) },
    });
    const data = await response.json().catch(() => ({ ok: false, error: 'The server returned an unreadable response.' }));
    if (!response.ok || data.ok === false) throw Object.assign(new Error(data.error || 'Request failed.'), { status: response.status, code: data.code, payload: data });
    return data;
  } catch (error) {
    if (controller.signal.aborted) {
      const message = ['GET', 'HEAD'].includes(method)
        ? 'The request took too long. Check your connection and try again.'
        : 'The request took too long, so its final status is unknown. Reload this page to check before trying again.';
      throw Object.assign(new Error(message), { code: 'REQUEST_TIMEOUT' });
    }
    if (error?.name === 'TypeError') throw Object.assign(new Error('The connection was interrupted. Check your network and try again.'), { code: 'NETWORK' });
    throw plainMediaError(error) === error?.message ? error : Object.assign(new Error(plainMediaError(error)), { code: error?.code, status: error?.status });
  } finally {
    clearTimeout(timeout);
  }
};

function notice(message, tone = 'info', origin = 'page') {
  const element = $('#notice');
  element.textContent = message;
  element.className = `notice ${tone}`;
  element.dataset.origin = origin;
  element.setAttribute('role', tone === 'error' ? 'alert' : 'status');
  element.setAttribute('aria-live', tone === 'error' ? 'assertive' : 'polite');
  element.hidden = !message;
}

function wizardStatus(message = '', tone = 'info') {
  const element = $('#wizard-status');
  element.textContent = message;
  element.className = `wizard-status ${tone}`;
}

function updateSessionLabels(label) {
  $('#session-label').textContent = label;
  $('#mobile-session-label').textContent = label;
}

function focusableElements(container) {
  return [...container.querySelectorAll('a[href], button:not([disabled]), input:not([disabled]), audio[controls], video[controls], [tabindex]:not([tabindex="-1"])')]
    .filter(element => !element.hidden && element.getClientRects().length > 0);
}

function trapFocus(event, container) {
  if (event.key !== 'Tab') return;
  const controls = focusableElements(container);
  const first = controls[0];
  const last = controls.at(-1);
  if (!first || !last) return;
  if (event.shiftKey && document.activeElement === first) {
    event.preventDefault();
    last.focus();
  } else if (!event.shiftKey && document.activeElement === last) {
    event.preventDefault();
    first.focus();
  }
}

function statusLabel(value) {
  return String(value || 'DRAFT').replaceAll('_', ' ').toLowerCase().replace(/(^|\s)\S/g, letter => letter.toUpperCase());
}

function linkedEnrollmentForIdentity(identityId) {
  return state.enrollments.find(enrollment => enrollment?.identity?.id === identityId) || null;
}

function providerBridgeConsentActive(enrollment) {
  const consent = enrollment?.providerBridgeConsent;
  return consent?.status === 'active'
    && consent.policyVersion === ENROLLMENT_POLICY_VERSION
    && consent.temporaryPublicProviderExposureAuthorized === true;
}

function providerLifecyclePresentation(value) {
  const lifecycle = value && typeof value === 'object' ? value : null;
  if (!lifecycle) return null;
  const presentations = {
    not_started: ['Provider creation not started', 'No provider upload has started.'],
    preparing: ['Preparing presenter', 'Provider creation is in progress.'],
    temporary_sources_pending_removal: ['Removing temporary provider files', 'Temporary provider file removal is still pending.'],
    ready: ['Ready', 'Provider presenter creation and required temporary-file cleanup are reported ready.'],
    removal_requested: ['Removal requested', 'Provider removal was requested and remains pending.'],
    needs_attention: ['Needs attention', 'Provider setup or cleanup needs attention. No removal completion is claimed.'],
  };
  const stateName = Object.hasOwn(presentations, lifecycle.state) ? lifecycle.state : 'needs_attention';
  const [label, detail] = presentations[stateName];
  return { state: stateName, label, detail };
}

function presenterProgress(identity) {
  if (!identity) return null;
  const components = [identity.avatarStatus || 'DRAFT', identity.voiceStatus || 'DRAFT'];
  if (components.every(status => status === 'DRAFT')) return null;
  const readyCount = components.filter(status => status === 'READY').length;
  const count = `${readyCount} of ${components.length} components ready`;
  const section = document.createElement('div');
  section.className = 'presenter-progress';
  const label = document.createElement('strong');
  label.textContent = 'Presenter progress';
  const bar = document.createElement('progress');
  bar.max = components.length;
  bar.value = readyCount;
  bar.setAttribute('aria-label', 'Presenter creation progress');
  bar.setAttribute('aria-valuetext', count);
  const status = document.createElement('span');
  status.textContent = count;
  section.append(label, bar, status);
  return section;
}

function appendProviderLifecycle(container, enrollment) {
  const presentation = providerLifecyclePresentation(enrollment?.providerLifecycle);
  if (!presentation) return;
  const panel = document.createElement('div');
  panel.className = 'identity-provider-state';
  panel.dataset.state = presentation.state;
  const label = document.createElement('strong');
  label.textContent = presentation.label;
  const detail = document.createElement('span');
  detail.textContent = presentation.detail;
  panel.append(label, detail);
  container.append(panel);
}

function appendProviderConsentState(container, enrollment) {
  if (providerBridgeConsentActive(enrollment)) return;
  const status = enrollment?.providerBridgeConsent?.status;
  let message = 'Updated provider consent is required. New provider uploads are held.';
  if (status === 'revoked') message = 'Provider permission was withdrawn. New provider uploads are held.';
  else if (status === 'source_unavailable') message = 'Updated provider consent needs attention because the original owned sources are unavailable.';
  else if (status === 'missing' && enrollment?.providerBridgeConsent?.reconsentAvailable) {
    message = 'Review the updated provider exposure permission before a provider upload.';
  }
  const note = document.createElement('p');
  note.className = 'provider-consent-hold';
  note.textContent = message;
  container.append(note);
}

function button(label, className, action) {
  const element = document.createElement('button');
  element.type = 'button';
  element.className = `button ${className}`;
  element.textContent = label;
  element.addEventListener('click', action);
  return element;
}

function componentRow(label, status) {
  const row = document.createElement('div');
  row.className = 'component-row';
  const name = document.createElement('span');
  name.textContent = label;
  const value = document.createElement('strong');
  value.textContent = statusLabel(status);
  row.append(name, value);
  return row;
}

function appendHostedConsent(container, identity) {
  const result = state.hostedConsentByIdentity.get(identity.id);
  if (!result?.availability?.enabled) return;
  const panel = document.createElement('section');
  panel.className = 'hosted-consent-panel';
  panel.setAttribute('aria-label', 'Presenter consent');
  const heading = document.createElement('h4');
  heading.textContent = 'Presenter consent';
  const detail = document.createElement('p');
  const status = result.consent?.providerConsentStatus;
  detail.textContent = status === 'ACCEPTED'
    ? 'The Render (processed by HeyGen) has accepted this presenter’s consent.'
    : status === 'REJECTED'
      ? 'The Render (processed by HeyGen) rejected the consent recording. Contact support before another attempt.'
      : result.consent?.hostedSessionState === 'RETURNED'
        ? 'The presenter returned. Consent through The Render (processed by HeyGen) is still being checked.'
        : result.consent?.hostedSessionState === 'ISSUED'
          ? 'The presenter can finish the one-time recording through the invitation.'
          : 'Invite the person shown to review a separate notice and record consent once.';
  panel.append(heading, detail);
  if (status !== 'ACCEPTED' && status !== 'REJECTED') {
    const form = document.createElement('form');
    form.className = 'hosted-consent-form';
    const email = document.createElement('input');
    email.type = 'email';
    email.required = true;
    email.autocomplete = 'email';
    email.placeholder = 'Presenter email';
    email.setAttribute('aria-label', 'Presenter email');
    const issue = document.createElement('button');
    issue.type = 'submit';
    issue.className = 'button secondary';
    issue.textContent = 'Email invitation';
    const feedback = document.createElement('p');
    feedback.setAttribute('role', 'status');
    form.append(email, issue, feedback);
    const pendingInvitation = state.pendingHostedInvitations.get(identity.id);
    if (pendingInvitation && pendingInvitation.expiresAt > Date.now()) {
      feedback.textContent = `Invitation emailed to the presenter. It expires ${new Date(pendingInvitation.expiresAt).toLocaleString()}.`;
    }
    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      issue.disabled = true;
      feedback.textContent = 'Sending invitation…';
      try {
        const response = await api('/api/video-os-lite/provider-consent', {
          method: 'POST',
          body: JSON.stringify({ action: 'issue-notice', identityId: identity.id, subjectEmail: email.value.trim() }),
        });
        if (response.invitation.delivered !== true) throw new Error('Invitation delivery was not confirmed.');
        feedback.textContent = `Invitation emailed to the presenter. It expires ${new Date(response.invitation.expiresAt).toLocaleString()}.`;
        state.pendingHostedInvitations.set(identity.id, {
          expiresAt: Date.parse(response.invitation.expiresAt),
        });
        clearTimeout(state.hostedConsentPollTimer);
        state.hostedConsentPollTimer = setTimeout(() => { loadIdentities().catch(() => {}); }, 15_000);
      } catch (error) {
        feedback.textContent = error.message;
      } finally {
        issue.disabled = false;
      }
    });
    panel.append(form);
  }
  container.append(panel);
}

function createCardAudioPreview({ id, kind, label }) {
  const audio = document.createElement('audio');
  audio.id = id;
  audio.controls = true;
  audio.preload = 'none';
  audio.dataset.previewKind = kind;
  audio.setAttribute('aria-label', label);
  audio.hidden = true;
  return audio;
}

function toggleCardAudioPreview(card, previewButton, { audio, failureMessage, src, statusElement }) {
  if (!audio.hidden) {
    audio.onerror = null;
    audio.pause();
    audio.removeAttribute('src');
    audio.load?.();
    audio.hidden = true;
    previewButton.setAttribute('aria-expanded', 'false');
    statusElement.textContent = '';
    statusElement.hidden = true;
    return;
  }
  for (const candidate of card.querySelectorAll('audio[data-preview-kind]')) {
    candidate.onerror = null;
    candidate.pause();
    candidate.removeAttribute('src');
    candidate.load?.();
    candidate.hidden = true;
  }
  for (const control of card.querySelectorAll('[data-preview-toggle]')) control.setAttribute('aria-expanded', 'false');
  audio.preload = 'metadata';
  statusElement.textContent = '';
  statusElement.hidden = true;
  audio.onerror = () => {
    if (audio.hidden) return;
    const restoreTriggerFocus = document.activeElement === audio;
    audio.pause();
    audio.removeAttribute('src');
    audio.load?.();
    audio.hidden = true;
    previewButton.setAttribute('aria-expanded', 'false');
    statusElement.textContent = failureMessage;
    statusElement.hidden = false;
    if (restoreTriggerFocus && previewButton.isConnected && !previewButton.disabled) previewButton.focus();
  };
  audio.src = src;
  audio.hidden = false;
  previewButton.setAttribute('aria-expanded', 'true');
  audio.focus();
}

function renderIdentity(identity) {
  const linkedEnrollment = linkedEnrollmentForIdentity(identity.id);
  const card = document.createElement('article');
  card.className = 'identity-card';
  const media = document.createElement('div');
  media.className = 'identity-media';
  if (identity.portraitUrl) {
    const portrait = document.createElement('img');
    portrait.className = 'identity-portrait';
    portrait.src = identity.portraitUrl;
    portrait.alt = `${identity.displayName} portrait`;
    portrait.addEventListener('error', () => {
      const fallback = document.createElement('div');
      fallback.className = 'identity-media-fallback';
      fallback.textContent = 'Portrait unavailable';
      portrait.replaceWith(fallback);
    }, { once: true });
    media.append(portrait);
  } else {
    const fallback = document.createElement('div');
    fallback.className = 'identity-media-fallback';
    fallback.textContent = 'Portrait unavailable';
    media.append(fallback);
  }
  const body = document.createElement('div');
  body.className = 'identity-body';
  const title = document.createElement('div');
  title.className = 'identity-title';
  const heading = document.createElement('h3');
  heading.textContent = identity.displayName;
  const pill = document.createElement('span');
  pill.className = `status-pill ${identity.ready ? 'ready' : ''}`;
  pill.dataset.status = identity.overallStatus || 'DRAFT';
  pill.textContent = statusLabel(identity.overallStatus);
  title.append(heading, pill);
  const created = document.createElement('p');
  created.className = 'fine-print';
  created.textContent = `Created ${new Date(identity.createdAt).toLocaleDateString()}`;
  const actions = document.createElement('div');
  actions.className = 'identity-actions';
  const previewMedia = [];
  const previewStatus = document.createElement('p');
  previewStatus.id = 'identity-voice-preview-status-' + identity.id;
  previewStatus.className = 'component-error';
  previewStatus.setAttribute('role', 'status');
  previewStatus.setAttribute('aria-live', 'polite');
  previewStatus.setAttribute('aria-atomic', 'true');
  previewStatus.hidden = true;
  if (identity.ready) {
    const use = document.createElement('a');
    use.className = 'button primary';
    use.href = `/?identityId=${encodeURIComponent(identity.id)}`;
    use.textContent = 'Use in Video OS';
    actions.append(use);
  }
  const extractedVoicePreviewUrl = safeOwnedPreview(linkedEnrollment?.derivedAudio?.previewUrl, 'voice');
  if (extractedVoicePreviewUrl) {
    const audioId = 'identity-extracted-voice-' + identity.id;
    const extractedAudio = createCardAudioPreview({
      id: audioId,
      kind: 'extracted',
      label: identity.displayName + ' extracted voice sample',
    });
    previewMedia.push(extractedAudio);
    const extractedPreviewButton = button('Preview extracted voice sample', 'secondary', () => {
      toggleCardAudioPreview(card, extractedPreviewButton, {
        audio: extractedAudio,
        failureMessage: 'The extracted voice sample could not be loaded. Try again or reload this page.',
        src: extractedVoicePreviewUrl,
        statusElement: previewStatus,
      });
    });
    extractedPreviewButton.dataset.previewToggle = 'extracted';
    extractedPreviewButton.setAttribute('aria-controls', audioId);
    extractedPreviewButton.setAttribute('aria-describedby', previewStatus.id);
    extractedPreviewButton.setAttribute('aria-expanded', 'false');
    actions.append(extractedPreviewButton);
  }
  if (identity.voicePreviewUrl) {
    const audioId = 'identity-provider-voice-' + identity.id;
    const providerAudio = createCardAudioPreview({
      id: audioId,
      kind: 'provider',
      label: identity.displayName + ' The Render cloned voice preview',
    });
    previewMedia.push(providerAudio);
    const previewButton = button('Preview The Render cloned voice', 'secondary', () => {
      toggleCardAudioPreview(card, previewButton, {
        audio: providerAudio,
        failureMessage: 'The Render cloned voice preview could not be loaded. Try again or reload this page.',
        src: identity.voicePreviewUrl,
        statusElement: previewStatus,
      });
    });
    previewButton.dataset.previewToggle = 'provider';
    previewButton.setAttribute('aria-controls', audioId);
    previewButton.setAttribute('aria-describedby', previewStatus.id);
    previewButton.setAttribute('aria-expanded', 'false');
    actions.append(previewButton);
  }
  if (identity.avatarStatus === 'FAILED') actions.append(button('Retry avatar', 'secondary', () => retryIdentityComponent(identity.id, 'avatar')));
  if (identity.voiceStatus === 'FAILED') actions.append(button('Retry voice', 'secondary', () => retryIdentityComponent(identity.id, 'voice')));
  if (!providerBridgeConsentActive(linkedEnrollment) && linkedEnrollment?.providerBridgeConsent?.reconsentAvailable === true) {
    actions.append(button('Review provider consent', 'secondary', () => openProviderReconsent(linkedEnrollment)));
  }
  if (identity.avatarStatus === 'DRAFT' && identity.voiceStatus === 'DRAFT') {
    const start = button('Start creation', 'primary', () => submitIdentity(identity.id));
    const consentReady = providerBridgeConsentActive(linkedEnrollment);
    start.disabled = !state.providerSubmissionEnabled || !consentReady;
    start.title = !consentReady
      ? 'Review the updated provider exposure permission before provider creation.'
      : start.disabled ? 'Provider submission is held until privacy, entitlement, and cost checks pass.' : '';
    actions.append(start);
  }
  actions.append(button('Archive', 'ghost', () => archiveIdentity(identity.id, identity.displayName)));
  body.append(title, created, componentRow('Photo avatar', identity.avatarStatus), componentRow('Reusable voice', identity.voiceStatus));
  const progress = presenterProgress(identity);
  if (progress) body.append(progress);
  appendProviderLifecycle(body, linkedEnrollment);
  appendProviderConsentState(body, linkedEnrollment);
  appendHostedConsent(body, identity);
  if (identity.avatarFailure?.message) {
    const error = document.createElement('p'); error.className = 'component-error'; error.textContent = `Avatar: ${identity.avatarFailure.message}`; body.append(error);
  }
  if (identity.voiceFailure?.message) {
    const error = document.createElement('p'); error.className = 'component-error'; error.textContent = `Voice: ${identity.voiceFailure.message}`; body.append(error);
  }
  body.append(...previewMedia, actions);
  if (extractedVoicePreviewUrl || identity.voicePreviewUrl) body.append(previewStatus);
  if (identity.avatarStatus === 'DRAFT' && identity.voiceStatus === 'DRAFT' && !state.providerSubmissionEnabled) {
    const held = document.createElement('p');
    held.className = 'provider-hold';
    held.textContent = 'Creation is held until privacy, entitlement, and cost checks pass.';
    body.append(held);
  }
  card.append(media, body);
  return card;
}

function renderIdentities() {
  $('#identity-list').replaceChildren(...state.identities.map(renderIdentity));
  $('#empty-state').hidden = state.identities.length > 0;
}

async function loadIdentities() {
  const data = await api('/api/video-os-lite/identities');
  state.identities = data.identities || [];
  state.providerSubmissionEnabled = data.providerSubmissionEnabled === true;
  renderIdentities();
  if (state.identities.length && Date.now() - state.lastHostedConsentStatusFetchAt >= 15_000) {
    state.lastHostedConsentStatusFetchAt = Date.now();
    const statuses = await Promise.all(state.identities.map(async (identity) => {
      try { return [identity.id, await api(`/api/video-os-lite/provider-consent?action=status&identityId=${encodeURIComponent(identity.id)}`)]; }
      catch { return [identity.id, null]; }
    }));
    state.hostedConsentByIdentity = new Map(statuses);
    for (const [identityId, invitation] of state.pendingHostedInvitations) {
      if (!Number.isFinite(invitation.expiresAt) || invitation.expiresAt <= Date.now()) state.pendingHostedInvitations.delete(identityId);
    }
    for (const [identityId, result] of statuses) {
      if (result?.consent?.terminalOutcome) state.pendingHostedInvitations.delete(identityId);
    }
    renderIdentities();
    clearTimeout(state.hostedConsentPollTimer);
    state.hostedConsentPollTimer = null;
    if (state.pendingHostedInvitations.size || statuses.some(([, result]) => result?.consent && !result.consent.terminalOutcome)) {
      state.hostedConsentPollTimer = setTimeout(() => { loadIdentities().catch(() => {}); }, 15_000);
    }
  }
  const processing = state.identities.some(identity => ['CREATING_AVATAR', 'CLONING_VOICE', 'PROCESSING'].includes(identity.overallStatus));
  if (processing) scheduleIdentityPolling(); else stopIdentityPolling();
  return data;
}

function normalizeVideoLimits(value = {}) {
  const source = value.sourceVideo || value.video || value;
  return {
    maximumSizeInBytes: Number(source.maximumSizeInBytes || source.maxBytes || DEFAULT_VIDEO_LIMITS.maximumSizeInBytes),
    minimumDurationSeconds: Number(source.minimumDurationSeconds || source.minDurationSeconds || (source.minimumDurationMs && source.minimumDurationMs / 1_000) || DEFAULT_VIDEO_LIMITS.minimumDurationSeconds),
    maximumDurationSeconds: Number(source.maximumDurationSeconds || source.maxDurationSeconds || (source.maximumDurationMs && source.maximumDurationMs / 1_000) || DEFAULT_VIDEO_LIMITS.maximumDurationSeconds),
    maximumDimensionPx: Number(source.maximumDimensionPx || source.maxDimensionPx || source.maximumDimension || DEFAULT_VIDEO_LIMITS.maximumDimensionPx),
    allowedContentTypes: Array.isArray(source.allowedContentTypes) && source.allowedContentTypes.length
      ? source.allowedContentTypes.map(item => String(item).toLowerCase())
      : [...DEFAULT_VIDEO_LIMITS.allowedContentTypes],
  };
}

function activeResumeEnrollment() {
  const resumeId = state.resume?.enrollmentId;
  return state.enrollments.find(item => item.id === resumeId)
    || state.enrollments.find(item => ENROLLMENT_ACTIVE_STATES.has(item.status) || item.status === 'FAILED')
    || null;
}

function enrollmentFailureMessage(failure) {
  const code = String(failure?.code || '');
  if (Object.hasOwn(ENROLLMENT_FAILURE_PLAIN, code)) return ENROLLMENT_FAILURE_PLAIN[code];
  const message = String(failure?.message || '').trim();
  if (message && !/^[A-Z0-9_-]+$/.test(message)) return message;
  return 'Setup could not finish. Start over with a new photo and phone video.';
}

function terminalEnrollmentCopy(enrollment) {
  const status = String(enrollment?.status || '');
  if (['REVOKED', 'CANCELLED', 'CANCELED'].includes(status)) {
    return {
      heading: 'Setup was cancelled',
      message: 'This setup was cancelled. Start over when you want to create an identity.',
    };
  }
  if (status === 'EXPIRED') {
    const failure = enrollment?.failure;
    return {
      heading: 'This setup expired',
      message: failure?.code || failure?.message
        ? enrollmentFailureMessage(failure)
        : 'This setup expired before it finished. Start over with a new photo and phone video.',
    };
  }
  return {
    heading: 'Setup could not finish',
    message: enrollmentFailureMessage(enrollment?.failure),
  };
}

function enrollmentSummary(enrollment) {
  const detail = {
    AWAITING_UPLOAD: 'Waiting for the original phone video upload.',
    SOURCE_HASHING: 'Verifying the uploaded video bytes.',
    AWAITING_EXTRACTION_CONSENT: 'Waiting for explicit extraction and voice permissions.',
    EXTRACTION_QUEUED: 'Voice-sample extraction is queued.',
    EXTRACTING: 'Preparing the authorized reusable voice sample.',
    FAILED: enrollmentFailureMessage(enrollment?.failure),
    REVOKED: 'This setup was cancelled.',
    CANCELLED: 'This setup was cancelled.',
    CANCELED: 'This setup was cancelled.',
    EXPIRED: 'This setup expired before it finished.',
  }[enrollment?.status];
  return detail ? `${statusLabel(enrollment?.status)}: ${detail}` : statusLabel(enrollment?.status);
}

function renderEnrollmentResume() {
  const enrollment = activeResumeEnrollment();
  $('#enrollment-resume').hidden = !enrollment;
  if (!enrollment) return;
  $('#resume-copy').textContent = enrollmentSummary(enrollment);
  $('#resume-enrollment').disabled = !state.enrollmentEnabled;
}

function setCreateAvailability() {
  const enabled = state.enrollmentEnabled && state.extractionEnabled;
  for (const selector of ['#create-button', '#empty-create-button']) {
    const control = $(selector);
    control.disabled = !enabled;
    control.title = enabled ? '' : 'Phone-video enrollment is currently unavailable.';
  }
}

async function loadEnrollments() {
  const data = await api('/api/video-os-lite/enrollments');
  state.enrollmentEnabled = data.enabled === true;
  state.extractionEnabled = data.extractionEnabled === true;
  state.videoLimits = normalizeVideoLimits(data.limits || {});
  state.enrollments = Array.isArray(data.enrollments) ? data.enrollments : [];
  state.resume = readEnrollmentResume(state.accountId);
  const resumable = activeResumeEnrollment();
  if (resumable) state.activeEnrollment = resumable;
  setCreateAvailability();
  renderEnrollmentResume();
  renderIdentities();
  return data;
}

function ensureResumeMetadata() {
  if (!state.resume?.createIdempotencyKey) {
    state.resume = { enrollmentId: null, createIdempotencyKey: createIdempotencyKey(), consentIdempotencyKey: null, retryIdempotencyKey: null, revokeIdempotencyKey: null };
  }
  state.resume = writeEnrollmentResume(state.resume, state.accountId);
  return state.resume;
}

function updateResumeMetadata(patch) {
  state.resume = writeEnrollmentResume({ ...ensureResumeMetadata(), ...patch }, state.accountId);
  return state.resume;
}

function clearResumeMetadata() {
  clearEnrollmentResume(state.accountId);
  state.resume = null;
}

const stepNames = ['Photo', 'Video', 'Consent', 'Creating', 'Ready'];

function setProviderReconsentMode(enabled) {
  state.providerReconsentMode = enabled;
  if (!enabled) state.providerReconsentIdempotencyKey = null;
  $('#wizard').classList.toggle('reconsent-mode', enabled);
  $('#provider-reconsent-note').hidden = !enabled;
  $('#identity-name').readOnly = enabled;
  $('#wizard-title').textContent = enabled ? 'Review provider consent' : 'Build your private presenter';
  $('#wizard-description').textContent = enabled
    ? 'Review the updated provider exposure permission for your existing account-owned identity sources.'
    : 'Add one photo and one phone video, then review every authorization before anything is saved.';
}

function setStep(step) {
  if (state.step === 2 && step !== 2) cancelActiveCapture();
  if (step !== 1) stopPhotoCamera();
  state.step = step;
  if (step === 3) syncConsentMediaReview();
  document.querySelectorAll('[data-panel]').forEach(panel => { panel.hidden = Number(panel.dataset.panel) !== step; });
  const activePanel = document.querySelector(`[data-panel="${step}"]`);
  if (activePanel) activePanel.scrollTop = 0;
  document.querySelectorAll('[data-step]').forEach(item => {
    const number = Number(item.dataset.step);
    item.classList.toggle('current', number === step);
    item.classList.toggle('complete', number < step);
    if (number === step) item.setAttribute('aria-current', 'step'); else item.removeAttribute('aria-current');
  });
  $('#compact-step-label').textContent = `${step} of 5: ${stepNames[step - 1]}`;
  document.querySelectorAll('[data-segment]').forEach(segment => {
    const number = Number(segment.dataset.segment);
    segment.classList.toggle('current', number === step);
    segment.classList.toggle('complete', number < step);
  });
  $('#back-button').hidden = state.providerReconsentMode;
  $('#back-button').disabled = state.submitting || state.providerReconsentMode || step === 1 || step >= 4;
  $('#next-button').disabled = state.submitting || Boolean(state.uncertainCommit);
  $('#next-button').hidden = step === 2 || step >= 4;
  if (step === 2) syncNativeCaptureOffer();
  $('#next-button').textContent = state.providerReconsentMode && step === 3 ? 'Save updated consent' : 'Continue';
  $('#wizard-actions').hidden = step === 5;
  if (step === 4) updateProgress();
  const readyCreate = $('#ready-create-provider');
  const focusTarget = state.providerReconsentMode && step === 3
    ? '#consent-face'
    : step === 5 && !readyCreate.hidden && !readyCreate.disabled
      ? '#ready-create-provider'
      : { 1: '#photo-input', 2: '#record-button', 3: '#identity-name', 4: '#close-wizard', 5: '#ready-done' }[step];
  if ($('#wizard').open) requestAnimationFrame(() => {
    if (activePanel) activePanel.scrollTop = 0;
    $(focusTarget)?.focus({ preventScroll: true });
    if (activePanel) activePanel.scrollTop = 0;
  });
}

function beginNewEnrollment() {
  clearCreatingTerminal();
  setProviderReconsentMode(false);
  state.activeEnrollment = null;
  state.activeIdentityId = null;
  state.uploadInstruction = null;
  state.photoAssetId = null;
  state.resume = { enrollmentId: null, createIdempotencyKey: createIdempotencyKey(), consentIdempotencyKey: null, retryIdempotencyKey: null, revokeIdempotencyKey: null };
  writeEnrollmentResume(state.resume, state.accountId);
}

function openWizard() {
  if (!state.enrollmentEnabled || !state.extractionEnabled) {
    notice('Phone-video identity enrollment is currently unavailable. Existing identities were not changed.', 'error');
    return;
  }
  if ($('#wizard').open) return;
  if (activeResumeEnrollment()) {
    notice('Continue or cancel the saved setup before starting another identity.', 'info');
    void openEnrollmentResume();
    return;
  }
  beginNewEnrollment();
  state.wizardOpener = document.activeElement;
  $('#wizard').showModal();
  setStep(1);
}

function hasUnsavedMedia() {
  return Boolean((state.photoFile || state.videoFile || state.recorder) && !state.activeEnrollment?.id);
}

function closeWizard(force = false) {
  if (state.submitting && !force) {
    wizardStatus('This saved operation is still being confirmed. Wait for recovery controls.', 'error');
    return;
  }
  if (!force && hasUnsavedMedia() && !window.confirm('Discard the photo or video that has not been saved yet?')) return;
  cleanupCapture({ invalidate: true });
  if ($('#wizard').open) $('#wizard').close();
}

function revokeObjectUrl(key) {
  if (state[key]) URL.revokeObjectURL(state[key]);
  state[key] = null;
}

function clearConsentError() {
  for (const id of CONSENT_IDS) $(`#${id}`).removeAttribute('aria-invalid');
  $('#consent-error').textContent = '';
  $('#consent-error').hidden = true;
}

function clearConsentChecks(message = '') {
  for (const id of CONSENT_IDS) {
    const input = $(`#${id}`);
    input.checked = false;
    input.removeAttribute('aria-invalid');
  }
  state.consentSourceSignature = null;
  state.consentSourceHash = null;
  clearConsentError();
  if (message) wizardStatus(message);
}

function resetWizard() {
  cleanupCapture({ invalidate: true });
  state.photoFile = null;
  state.photoAssetId = null;
  state.videoFile = null;
  state.videoMetadata = null;
  state.videoAccepted = false;
  state.uncertainCommit = null;
  state.uploadInstruction = null;
  state.uploadController?.abort();
  state.uploadController = null;
  $('#commit-uncertain').hidden = true;
  $('#identity-form').reset();
  setProviderReconsentMode(false);
  revokeObjectUrl('photoUrl');
  revokeObjectUrl('videoUrl');
  $('#photo-preview').hidden = true;
  $('#photo-preview').removeAttribute('src');
  $('#photo-prompt').hidden = false;
  $('#consent-photo-preview').removeAttribute('src');
  $('#consent-video-preview').pause?.();
  $('#consent-video-preview').removeAttribute('src');
  syncReadyMediaReview(null);
  resetVideoPresentation();
  clearValidation();
  clearConsentChecks();
  wizardStatus();
  clearCreatingTerminal();
  hideUploadStatus();
  if (!state.activeEnrollment?.id) clearResumeMetadata();
  if ($('#notice').dataset.origin === 'wizard') notice('');
}

function validPhotoFile(file) {
  if (!file) throw new Error('Choose your photo first.');
  if (!['image/jpeg', 'image/png'].includes(file.type)) throw new Error('Choose a supported photo file.');
  if (!file.size) throw new Error('The photo file is empty.');
  if (file.size > 3_000_000) throw new Error('The photo must be 3 MB or smaller.');
}

function clearFieldError(control, errorElement) {
  control?.removeAttribute('aria-invalid');
  if (errorElement) { errorElement.textContent = ''; errorElement.hidden = true; }
}

function showFieldError(control, errorElement, message) {
  control?.setAttribute('aria-invalid', 'true');
  errorElement.textContent = message;
  errorElement.hidden = false;
  wizardStatus(message, 'error');
  notice(message, 'error', 'wizard');
  control?.focus();
  return false;
}

function clearValidation() {
  clearFieldError($('#photo-input'), $('#photo-error'));
  clearFieldError($('#video-input'), $('#video-error'));
  $('#video-capture-input').removeAttribute('aria-invalid');
  $('#record-button').removeAttribute('aria-invalid');
  clearFieldError($('#identity-name'), $('#identity-name-error'));
  clearConsentError();
}

function consentInputs() {
  return CONSENT_IDS.map(id => $(`#${id}`));
}

function videoSignature(file = state.videoFile) {
  return file ? `${file.name}\0${file.type}\0${file.size}\0${file.lastModified}` : null;
}

function safeOwnedPreview(value, kind) {
  const normalized = String(value || '');
  if (kind === 'photo') return normalized.startsWith('/api/video-os-lite/asset?') ? normalized : '';
  if (!['video', 'voice'].includes(kind) || !normalized.startsWith('/api/video-os-lite/enrollments?')) return '';
  try {
    const url = new URL(normalized, 'https://video-os.invalid');
    if (url.pathname !== '/api/video-os-lite/enrollments' || !url.searchParams.get('enrollmentId') || url.searchParams.get('preview') !== kind) return '';
  } catch {
    return '';
  }
  return normalized;
}

function syncConsentMediaReview() {
  const photoPreview = $('#consent-photo-preview');
  const photoUrl = state.photoUrl || safeOwnedPreview(state.activeEnrollment?.photo?.previewUrl, 'photo');
  if (photoUrl) photoPreview.src = photoUrl; else photoPreview.removeAttribute('src');
  const videoPreview = $('#consent-video-preview');
  const videoUrl = state.videoUrl || safeOwnedPreview(state.activeEnrollment?.sourceVideo?.previewUrl, 'video');
  videoPreview.pause?.();
  if (videoUrl) videoPreview.src = videoUrl; else videoPreview.removeAttribute('src');
  const source = state.activeEnrollment?.sourceVideo;
  const duration = state.videoMetadata?.duration || (Number(source?.durationMs) > 0 ? Number(source.durationMs) / 1_000 : null);
  const dimensions = state.videoMetadata
    ? `${state.videoMetadata.width} × ${state.videoMetadata.height}`
    : source?.width && source?.height ? `${source.width} × ${source.height}` : '';
  $('#consent-video-caption').textContent = ['Phone video', duration ? `${duration.toFixed(duration < 10 ? 1 : 0)} seconds` : '', dimensions].filter(Boolean).join(' · ');
}

function syncReadyMediaReview(enrollment) {
  const panel = $('#ready-media-review');
  const photoUrl = safeOwnedPreview(enrollment?.photo?.previewUrl, 'photo');
  const videoUrl = safeOwnedPreview(enrollment?.sourceVideo?.previewUrl, 'video');
  const voiceUrl = safeOwnedPreview(enrollment?.derivedAudio?.previewUrl, 'voice');
  const available = Boolean(enrollment?.status === 'IDENTITY_READY' && photoUrl && videoUrl && voiceUrl);
  panel.hidden = !available;

  const photo = $('#ready-photo-preview');
  const video = $('#ready-video-preview');
  const audio = $('#ready-extracted-voice-preview');
  const status = $('#ready-media-preview-status');
  if (!available) {
    photo.removeAttribute('src');
    video.pause?.();
    video.removeAttribute('src');
    audio.pause?.();
    audio.removeAttribute('src');
    status.textContent = '';
    status.hidden = true;
    return;
  }
  const sourcesChanged = photo.getAttribute('src') !== photoUrl
    || video.getAttribute('src') !== videoUrl
    || audio.getAttribute('src') !== voiceUrl;
  if (sourcesChanged) {
    status.textContent = '';
    status.hidden = true;
  }
  if (photo.getAttribute('src') !== photoUrl) photo.src = photoUrl;
  if (video.getAttribute('src') !== videoUrl) video.src = videoUrl;
  if (audio.getAttribute('src') !== voiceUrl) audio.src = voiceUrl;
}

function validateStep() {
  wizardStatus();
  if (state.step === 1) {
    try { validPhotoFile(state.photoFile); }
    catch (error) { return showFieldError($('#photo-input'), $('#photo-error'), error.message); }
    clearFieldError($('#photo-input'), $('#photo-error'));
  }
  if (state.step === 2) {
    if (!state.videoFile) return showFieldError($('#video-input'), $('#video-error'), 'Record or choose your phone video first.');
    if (!state.videoAccepted) return showFieldError($('#video-input'), $('#video-error'), 'Preview the selected video, then choose Use this video.');
    clearFieldError($('#video-input'), $('#video-error'));
  }
  if (state.step === 3) {
    if (!$('#identity-name').value.trim()) return showFieldError($('#identity-name'), $('#identity-name-error'), 'Name this identity.');
    clearFieldError($('#identity-name'), $('#identity-name-error'));
    const missing = consentInputs().filter(input => !input.checked);
    if (missing.length) {
      missing.forEach(input => input.setAttribute('aria-invalid', 'true'));
      $('#consent-error').textContent = 'All six authorizations are required.';
      $('#consent-error').hidden = false;
      wizardStatus($('#consent-error').textContent, 'error');
      notice($('#consent-error').textContent, 'error', 'wizard');
      missing[0].focus();
      return false;
    }
    clearConsentError();
    const serverHash = state.activeEnrollment?.sourceVideo?.sha256 || null;
    if (serverHash) state.consentSourceHash = state.consentSourceHash || serverHash;
    else state.consentSourceSignature = state.consentSourceSignature || videoSignature();
  }
  notice('');
  return true;
}

function fileDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(new Error('The selected photo could not be read.'));
    reader.readAsDataURL(file);
  });
}

async function uploadPhoto(file, requestKey) {
  return api('/api/video-os-lite/uploads', {
    method: 'POST',
    headers: { 'x-request-id': requestKey },
    body: JSON.stringify({ kind: 'identity_photo', name: file.name, dataUrl: await fileDataUrl(file) }),
  });
}

function setWizardBusy(busy, message = '') {
  state.submitting = busy;
  $('#wizard').setAttribute('aria-busy', String(busy));
  $('#close-wizard').disabled = busy;
  $('#next-button').disabled = busy || Boolean(state.uncertainCommit);
  $('#back-button').disabled = busy || state.step === 1 || state.step >= 4;
  if (busy) $('#ready-create-provider').disabled = true;
  else updateReadyProviderAction();
  if (message) wizardStatus(message);
}

function isUncertainError(error) {
  return !Number.isInteger(error?.status);
}

function isProviderReconsentUncertain(error) {
  return isUncertainError(error) || Number(error?.status) >= 500;
}

function showCommitUncertain(show) {
  $('#commit-uncertain').hidden = !show;
  $('#next-button').disabled = state.submitting || show;
  if (show) $('#check-my-identities').focus();
}

function enrollmentBody(action, enrollment, idempotencyKey) {
  return { action, contractVersion: ENROLLMENT_CONTRACT_VERSION, enrollmentId: enrollment.id, expectedStateVersion: enrollment.stateVersion, idempotencyKey };
}

function setEnrollment(enrollment, { persistResume = true } = {}) {
  if (!enrollment?.id) throw new Error('Enrollment response did not include an identity.');
  const previousHash = state.activeEnrollment?.sourceVideo?.sha256 || state.consentSourceHash;
  const nextHash = enrollment.sourceVideo?.sha256 || null;
  state.activeEnrollment = enrollment;
  state.activeIdentityId = enrollment.identity?.id || state.activeIdentityId;
  if (persistResume) updateResumeMetadata({ enrollmentId: enrollment.id });
  const index = state.enrollments.findIndex(item => item.id === enrollment.id);
  if (index >= 0) state.enrollments[index] = enrollment; else state.enrollments.unshift(enrollment);
  if (previousHash && nextHash && previousHash !== nextHash) {
    clearConsentChecks('The stored source video changed. Review every permission again.');
  } else if (nextHash && state.consentSourceSignature && state.videoFile && state.consentSourceSignature === videoSignature()) {
    state.consentSourceHash = nextHash;
  }
  renderEnrollmentResume();
  updateProgress();
  return enrollment;
}

function sourceVideoVerified(enrollment) {
  return Boolean(enrollment?.sourceVideo?.sha256 && /^[a-f0-9]{64}$/i.test(enrollment.sourceVideo.sha256));
}

async function submitEnrollmentConsent(enrollment) {
  if (!sourceVideoVerified(enrollment)) throw new Error('The server has not finished verifying this video.');
  if (!consentInputs().every(input => input.checked)) {
    setStep(3);
    wizardStatus('Review and confirm every permission for the verified source video.', 'error');
    return null;
  }
  if (state.videoFile && state.consentSourceSignature && state.consentSourceSignature !== videoSignature()) {
    clearConsentChecks('The selected video changed. Review every permission again.');
    setStep(3);
    return null;
  }
  if (state.consentSourceHash && state.consentSourceHash !== enrollment.sourceVideo.sha256) {
    clearConsentChecks('The verified video hash changed. Review every permission again.');
    setStep(3);
    return null;
  }
  state.consentSourceHash = enrollment.sourceVideo.sha256;
  const resume = ensureResumeMetadata();
  const consentIdempotencyKey = resume.consentIdempotencyKey || createIdempotencyKey();
  updateResumeMetadata({ consentIdempotencyKey });
  const data = await api('/api/video-os-lite/enrollments', {
    method: 'POST',
    body: JSON.stringify({
      ...enrollmentBody('consent', enrollment, consentIdempotencyKey),
      policyVersion: ENROLLMENT_POLICY_VERSION,
      purpose: ENROLLMENT_PURPOSE,
      sourceVideoSha256: enrollment.sourceVideo.sha256,
      audioExtractionAuthorization: true,
      faceAuthorization: true,
      voiceAuthorization: true,
      providerProcessingAuthorization: true,
      archiveDeleteAcknowledgment: true,
      temporaryPublicProviderExposureAuthorization: true,
    }),
  });
  return setEnrollment(data.enrollment);
}

async function readBackProviderReconsent(enrollmentId) {
  const data = await api(`/api/video-os-lite/enrollments?enrollmentId=${encodeURIComponent(enrollmentId)}`);
  const enrollment = setEnrollment(data.enrollment, { persistResume: false });
  return { enrollment, confirmed: providerBridgeConsentActive(enrollment) };
}

async function submitProviderReconsent() {
  const enrollment = state.activeEnrollment;
  const requestKey = state.providerReconsentIdempotencyKey || createIdempotencyKey();
  state.providerReconsentIdempotencyKey = requestKey;
  let request;
  try {
    request = buildProviderReconsentRequest(enrollment, requestKey);
  } catch (error) {
    wizardStatus(error.message, 'error');
    notice(error.message, 'error', 'wizard');
    return;
  }

  setWizardBusy(true, 'Saving updated consent. This action does not start a provider upload.');
  notice('Saving updated provider consent. No provider upload is being started.', 'info', 'wizard');
  try {
    const data = await api('/api/video-os-lite/enrollments', { method: 'POST', body: JSON.stringify(request) });
    const updated = setEnrollment(data.enrollment, { persistResume: false });
    if (!providerBridgeConsentActive(updated)) throw new Error('The server did not confirm updated provider consent. Reload to check before trying again.');
    await Promise.all([loadIdentities(), loadEnrollments()]);
    closeWizard(true);
    notice('Updated provider consent is saved. No provider upload was started.', 'success');
  } catch (error) {
    if (isProviderReconsentUncertain(error)) {
      try {
        const readback = await readBackProviderReconsent(enrollment.id);
        if (readback.confirmed) {
          await Promise.all([loadIdentities(), loadEnrollments()]);
          closeWizard(true);
          notice('Updated provider consent is saved. No provider upload was started.', 'success');
          return;
        }
        wizardStatus('The save result is still unconfirmed. Reload this page to read the current consent state before trying again.', 'error');
        notice('Updated consent is unconfirmed. No provider upload was started by this screen.', 'error', 'wizard');
      } catch {
        wizardStatus('The save result could not be read back. Reload this page before trying again.', 'error');
        notice('Updated consent is unconfirmed. No provider upload was started by this screen.', 'error', 'wizard');
      }
    } else {
      wizardStatus(error.message, 'error');
      notice(error.message, 'error', 'wizard');
    }
  } finally {
    setWizardBusy(false);
  }
}

function uploadPercent(progress) {
  const percentage = Number(progress?.percentage);
  if (Number.isFinite(percentage)) return Math.max(0, Math.min(100, Math.round(percentage)));
  const loaded = Number(progress?.loaded || progress?.loadedBytes);
  const total = Number(progress?.total || progress?.totalBytes);
  if (Number.isFinite(loaded) && Number.isFinite(total) && total > 0) return Math.max(0, Math.min(100, Math.round(loaded / total * 100)));
  return 0;
}

function showUploadProgress(percent) {
  $('#upload-status').hidden = false;
  $('#upload-success').hidden = true;
  $('#cancel-upload').hidden = false;
  $('#retry-upload').hidden = true;
  $('#upload-meter').hidden = false;
  $('#upload-meter').value = percent;
  const label = `Uploading the phone video: ${percent}%.`;
  $('#upload-progress-label').textContent = label;
  $('#creating-detail').textContent = label;
}

function showUploadSaved() {
  $('#upload-meter').hidden = true;
  $('#cancel-upload').hidden = true;
  $('#retry-upload').hidden = true;
  $('#upload-success').hidden = false;
  $('#upload-success').textContent = 'The phone video is saved.';
  $('#upload-progress-label').textContent = 'The phone video is saved.';
  $('#creating-detail').textContent = 'Checking the saved video before voice preparation.';
}

function showUploadRetry(message) {
  $('#upload-status').hidden = false;
  $('#upload-meter').hidden = true;
  $('#cancel-upload').hidden = true;
  $('#retry-upload').hidden = false;
  $('#upload-success').hidden = true;
  $('#upload-progress-label').textContent = message;
  $('#creating-detail').textContent = message;
}

function hideUploadStatus() {
  const panel = $('#upload-status');
  if (!panel) return;
  panel.hidden = true;
  $('#upload-success').hidden = true;
  $('#retry-upload').hidden = true;
  $('#cancel-upload').hidden = false;
  $('#upload-meter').hidden = false;
  $('#upload-meter').value = 0;
}

async function uploadAndReconcile(enrollment, instruction) {
  if (!state.videoFile) {
    setStep(2);
    throw new Error('Choose the original phone video again to resume its private upload. The file was not stored in this browser.');
  }
  state.pendingUpload = { enrollment, instruction };
  state.uploadController?.abort();
  state.uploadController = new AbortController();
  const controller = state.uploadController;
  showUploadProgress(0);
  try {
    await uploadEnrollmentVideo(instruction, state.videoFile, {
      abortSignal: controller.signal,
      onUploadProgress: progress => showUploadProgress(uploadPercent(progress)),
    });
  } catch (error) {
    const cancelled = controller.signal.aborted || error?.name === 'AbortError';
    const raw = String(error?.message || '');
    const interrupted = error?.name === 'TypeError' || /fetch|network|connection/i.test(raw);
    const message = cancelled
      ? 'The upload was cancelled. Your video is still on this device.'
      : interrupted
        ? 'The upload was interrupted. Check your connection and retry. Your video is still on this device.'
        : plainMediaError(error, 'The upload was interrupted. Check your connection and retry. Your video is still on this device.');
    showUploadRetry(message);
    throw Object.assign(new Error(message), { code: cancelled ? 'UPLOAD_CANCELLED' : 'UPLOAD_INTERRUPTED' });
  }
  if (controller.signal.aborted) {
    const message = 'The upload was cancelled. Your video is still on this device.';
    showUploadRetry(message);
    throw Object.assign(new Error(message), { code: 'UPLOAD_CANCELLED' });
  }
  state.uploadController = null;
  showUploadSaved();
  let current = enrollment;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const reconciled = await api('/api/video-os-lite/enrollments', {
        method: 'POST',
        body: JSON.stringify({ action: 'reconcile-upload', contractVersion: ENROLLMENT_CONTRACT_VERSION, enrollmentId: current.id, expectedStateVersion: current.stateVersion }),
      });
      return setEnrollment(reconciled.enrollment);
    } catch (error) {
      if (error.status !== 409) throw error;
      const readback = await api(`/api/video-os-lite/enrollments?enrollmentId=${encodeURIComponent(current.id)}`);
      current = setEnrollment(readback.enrollment);
      if (current.status !== 'AWAITING_UPLOAD') return current;
      if (attempt < 2) await new Promise(resolve => setTimeout(resolve, 500 * (attempt + 1)));
    }
  }
  throw Object.assign(new Error('The video upload is saved, but its processing state has not caught up yet. Check status before uploading again.'), { status: 409, code: 'upload_reconciliation_pending' });
}

async function requestEnrollmentRetry(enrollment) {
  const action = enrollment.retry?.action === 'upload-instructions' ? 'upload-instructions' : 'retry';
  const resume = ensureResumeMetadata();
  const retryIdempotencyKey = resume.retryIdempotencyKey || createIdempotencyKey();
  if (action === 'retry') updateResumeMetadata({ retryIdempotencyKey });
  const body = action === 'retry'
    ? enrollmentBody(action, enrollment, retryIdempotencyKey)
    : { action, contractVersion: ENROLLMENT_CONTRACT_VERSION, enrollmentId: enrollment.id, expectedStateVersion: enrollment.stateVersion };
  const data = await api('/api/video-os-lite/enrollments', { method: 'POST', body: JSON.stringify(body) });
  if (data.enrollment) setEnrollment(data.enrollment);
  if (data.upload) state.uploadInstruction = data.upload;
  return data;
}

async function advanceEnrollment(enrollment) {
  setEnrollment(enrollment);
  if (enrollment.status === 'AWAITING_UPLOAD') {
    const retry = state.uploadInstruction ? { enrollment, upload: state.uploadInstruction } : await requestEnrollmentRetry(enrollment);
    setStep(4);
    return advanceEnrollment(await uploadAndReconcile(retry.enrollment || enrollment, retry.upload));
  }
  if (enrollment.status === 'AWAITING_EXTRACTION_CONSENT') {
    const consented = await submitEnrollmentConsent(enrollment);
    if (consented) return advanceEnrollment(consented);
    return;
  }
  if (['SOURCE_HASHING', 'EXTRACTION_QUEUED', 'EXTRACTING'].includes(enrollment.status)) {
    clearCreatingTerminal();
    setStep(4);
    scheduleEnrollmentPolling();
    return;
  }
  if (enrollment.status === 'IDENTITY_READY') {
    clearResumeMetadata();
    stopEnrollmentPolling();
    if (enrollment.identity?.id) state.activeIdentityId = enrollment.identity.id;
    await loadIdentities().catch(() => {});
    updateProgress();
    setStep(5);
    return;
  }
  if (ENROLLMENT_TERMINAL_STATES.has(enrollment.status)) {
    if (enrollment.status !== 'FAILED') clearResumeMetadata();
    showTerminalEnrollment(enrollment);
    return;
  }
}

async function createOrResumeEnrollment() {
  const displayName = $('#identity-name').value.trim();
  if (state.activeEnrollment?.id) return advanceEnrollment(state.activeEnrollment);
  if (!state.photoFile || !state.videoFile) throw new Error('The photo and phone video are required before enrollment.');
  const resume = ensureResumeMetadata();
  clearCreatingTerminal();
  setStep(4);
  $('#creating-detail').textContent = 'Storing the authorized photo before creating the private video upload.';
  if (!state.photoAssetId) {
    const photo = await uploadPhoto(state.photoFile, resume.createIdempotencyKey);
    state.photoAssetId = photo.assetId;
  }
  const data = await api('/api/video-os-lite/enrollments', {
    method: 'POST',
    body: JSON.stringify({
      action: 'create', contractVersion: ENROLLMENT_CONTRACT_VERSION, idempotencyKey: resume.createIdempotencyKey,
      displayName, photoAssetId: state.photoAssetId, filename: state.videoFile.name, contentType: state.videoFile.type, bytes: state.videoFile.size,
    }),
  });
  const enrollment = setEnrollment(data.enrollment);
  state.uploadInstruction = data.upload || null;
  return advanceEnrollment(enrollment);
}

async function commitEnrollment() {
  if (!validateStep()) return;
  setWizardBusy(true, 'Saving this exact photo and phone video enrollment.');
  notice('Saving your private enrollment sources. No provider creation starts in this step.');
  try {
    await createOrResumeEnrollment();
  } catch (error) {
    if (isUncertainError(error) && !state.activeEnrollment?.id) {
      state.uncertainCommit = { createIdempotencyKey: ensureResumeMetadata().createIdempotencyKey };
      showCommitUncertain(true);
      if (state.step !== 3) setStep(3);
      wizardStatus('The connection was lost before the saved enrollment state was confirmed.', 'error');
      notice('Enrollment outcome is unknown. Check the saved enrollment before retrying.', 'error', 'wizard');
    } else if (error.code === 'UPLOAD_CANCELLED' || error.code === 'UPLOAD_INTERRUPTED') {
      if (state.step !== 2) setStep(4);
      wizardStatus(error.message, 'error');
      notice(error.message, 'error', 'wizard');
    } else {
      if (state.step !== 2) setStep(4);
      showEnrollmentRecovery(plainMediaError(error), true);
      notice(plainMediaError(error), 'error', 'wizard');
    }
  } finally {
    setWizardBusy(false);
  }
}

async function checkEnrollment() {
  $('#check-my-identities').disabled = true;
  try {
    await loadEnrollments();
    const found = activeResumeEnrollment();
    if (!found) {
      wizardStatus('No saved enrollment was found yet. Retry the same request only with these unchanged inputs.', 'error');
      return;
    }
    state.uncertainCommit = null;
    showCommitUncertain(false);
    setEnrollment(found);
    notice('Found the saved enrollment. Continuing from its current state.', 'success', 'wizard');
    await advanceEnrollment(found);
  } catch (error) {
    wizardStatus(error.message, 'error');
  } finally {
    $('#check-my-identities').disabled = false;
  }
}

function retryCommitSameRequest() {
  state.uncertainCommit = null;
  showCommitUncertain(false);
  void commitEnrollment();
}

async function next() {
  if (!validateStep()) return;
  if (state.step === 1) return setStep(2);
  if (state.step === 2) {
    state.consentSourceSignature = videoSignature();
    return setStep(3);
  }
  if (state.providerReconsentMode) return submitProviderReconsent();
  return commitEnrollment();
}

function progressCard(label, value) {
  const card = document.createElement('div');
  card.className = 'progress-card';
  const title = document.createElement('strong'); title.textContent = label;
  const status = document.createElement('span'); status.textContent = value;
  card.append(title, status);
  return card;
}

function enrollmentProgressCards(enrollment) {
  const sourceState = enrollment?.sourceVideo?.state || (enrollment?.status === 'AWAITING_UPLOAD' ? 'Awaiting upload' : 'Stored');
  const audioState = enrollment?.derivedAudio?.state || ({
    AWAITING_UPLOAD: 'Waiting for video', SOURCE_HASHING: 'Waiting for verification', AWAITING_EXTRACTION_CONSENT: 'Waiting for permission',
    EXTRACTION_QUEUED: 'Queued', EXTRACTING: 'Extracting', IDENTITY_READY: 'Prepared',
  }[enrollment?.status] || 'Not started');
  return [
    progressCard('Photo', 'Saved'),
    progressCard('Phone video', statusLabel(sourceState)),
    progressCard('Reusable voice', statusLabel(audioState)),
    progressCard('Presenter creation', enrollment?.identity ? statusLabel(enrollment.identity.avatarStatus || 'DRAFT') : 'Not started'),
    progressCard('Voice creation', enrollment?.identity ? statusLabel(enrollment.identity.voiceStatus || 'DRAFT') : 'Not started'),
  ];
}

function providerProgressCards(identity) {
  return [progressCard('Photo avatar', statusLabel(identity?.avatarStatus || 'DRAFT')), progressCard('Reusable voice', statusLabel(identity?.voiceStatus || 'DRAFT'))];
}

function updateReadyProviderAction(identity = null, linkedEnrollment = null) {
  identity ||= state.identities.find(item => item.id === state.activeIdentityId) || state.activeEnrollment?.identity || null;
  linkedEnrollment ||= state.activeEnrollment?.identity?.id === identity?.id
    ? state.activeEnrollment
    : linkedEnrollmentForIdentity(identity?.id);
  const createPresenter = $('#ready-create-provider');
  const providerCreationNotStarted = identity?.avatarStatus === 'DRAFT' && identity?.voiceStatus === 'DRAFT';
  const providerConsentReady = providerBridgeConsentActive(linkedEnrollment);
  createPresenter.hidden = !providerCreationNotStarted;
  createPresenter.disabled = state.submitting || !state.providerSubmissionEnabled || !providerConsentReady || !identity?.id;
  const heldMessage = !providerConsentReady
    ? 'Review the updated provider exposure permission before provider creation.'
    : !state.providerSubmissionEnabled
      ? 'Provider creation is held until privacy, entitlement, and cost checks pass.'
      : !identity?.id
        ? 'Reload this identity before starting provider creation.'
        : '';
  createPresenter.title = heldMessage;
  const hold = $('#ready-provider-hold');
  hold.textContent = heldMessage;
  hold.hidden = !providerCreationNotStarted || !heldMessage;
}

function updateProgress() {
  const identity = state.identities.find(item => item.id === state.activeIdentityId) || state.activeEnrollment?.identity || null;
  const linkedEnrollment = state.activeEnrollment?.identity?.id === identity?.id
    ? state.activeEnrollment
    : linkedEnrollmentForIdentity(identity?.id);
  const showingEnrollment = Boolean(state.activeEnrollment && state.activeEnrollment.status !== 'IDENTITY_READY');
  const progress = showingEnrollment ? null : presenterProgress(identity);
  const container = $('#component-progress');
  container.closest('fieldset').toggleAttribute('data-provider-progress', Boolean(progress));
  const cards = showingEnrollment ? enrollmentProgressCards(state.activeEnrollment) : providerProgressCards(identity);
  if (progress) cards.unshift(progress);
  container.replaceChildren(...cards);
  const readyUseLink = $('#ready-use-link');
  readyUseLink.href = identity?.ready && identity.id ? `/?identityId=${encodeURIComponent(identity.id)}` : '/';
  readyUseLink.setAttribute('aria-disabled', String(!(identity?.ready && identity.id)));
  readyUseLink.textContent = identity?.ready ? 'Use in Video OS' : 'Available after final creation';
  $('#ready-copy').textContent = identity?.ready
    ? 'Your authorized presenter and reusable voice are ready for Standard and Premium scripts.'
    : progress
      ? 'Check the presenter and voice status in My identities.'
      : 'Your photo and voice sample are prepared. Final presenter creation has not started.';
  updateReadyProviderAction(identity, linkedEnrollment);
  syncReadyMediaReview(linkedEnrollment);
  const lifecycleStatus = $('#ready-provider-status');
  const lifecycle = providerLifecyclePresentation(linkedEnrollment?.providerLifecycle);
  lifecycleStatus.hidden = !lifecycle;
  lifecycleStatus.textContent = lifecycle ? `${lifecycle.label}. ${lifecycle.detail}` : '';
  if (lifecycle) lifecycleStatus.dataset.state = lifecycle.state; else lifecycleStatus.removeAttribute('data-state');
  if ($('#wizard').open && state.step === 4 && !showingEnrollment && identity?.ready) setStep(5);
}

function clearCreatingTerminal() {
  const panel = document.querySelector('[data-panel="4"]');
  if (panel) {
    delete panel.dataset.terminal;
    panel.removeAttribute('data-provider-progress');
  }
  const creatingHeading = $('#creating-heading');
  if (creatingHeading) creatingHeading.hidden = false;
  const creatingDetail = $('#creating-detail');
  if (creatingDetail) creatingDetail.hidden = false;
  const failureHeading = $('#enrollment-failure-heading');
  if (failureHeading) {
    failureHeading.hidden = true;
    failureHeading.textContent = '';
  }
  const cancel = $('#cancel-enrollment-setup');
  const restart = $('#restart-enrollment');
  const check = $('#check-enrollment');
  if (cancel) cancel.hidden = true;
  if (restart) restart.hidden = true;
  if (check) check.hidden = false;
}

function showEnrollmentRecovery(message, retryAllowed) {
  clearCreatingTerminal();
  $('#enrollment-recovery').hidden = false;
  $('#enrollment-recovery-message').textContent = message;
  $('#retry-enrollment').hidden = !retryAllowed;
  $('#check-enrollment').hidden = false;
  $('#cancel-enrollment-setup').hidden = true;
  $('#restart-enrollment').hidden = true;
}

function showTerminalEnrollment(enrollment) {
  stopEnrollmentPolling();
  setStep(4);
  const copy = terminalEnrollmentCopy(enrollment);
  const retryAllowed = enrollment?.status === 'FAILED' && enrollment.retry?.allowed === true;
  const panel = document.querySelector('[data-panel="4"]');
  panel.dataset.terminal = 'true';
  $('#creating-heading').hidden = true;
  $('#creating-detail').hidden = true;
  $('#enrollment-failure-heading').hidden = false;
  $('#enrollment-failure-heading').textContent = copy.heading;
  $('#enrollment-recovery').hidden = false;
  $('#enrollment-recovery-message').textContent = copy.message;
  $('#retry-enrollment').hidden = !retryAllowed;
  $('#check-enrollment').hidden = true;
  $('#cancel-enrollment-setup').hidden = retryAllowed;
  $('#restart-enrollment').hidden = retryAllowed;
  wizardStatus(copy.message, 'error');
}

function hideEnrollmentRecovery() {
  $('#enrollment-recovery').hidden = true;
  $('#enrollment-recovery-message').textContent = '';
}

function stopEnrollmentPolling() {
  clearTimeout(state.enrollmentPollTimer);
  state.enrollmentPollTimer = null;
  state.enrollmentPollCount = 0;
}

function scheduleEnrollmentPolling() {
  if (state.enrollmentPollTimer || state.enrollmentPollCount >= ENROLLMENT_POLL_LIMIT || !state.activeEnrollment?.id) return;
  if (ENROLLMENT_TERMINAL_STATES.has(state.activeEnrollment.status)) return;
  clearCreatingTerminal();
  state.enrollmentPollTimer = setTimeout(pollEnrollment, ENROLLMENT_POLL_MS);
}

async function pollEnrollment() {
  state.enrollmentPollTimer = null;
  state.enrollmentPollCount += 1;
  try {
    const data = await api(`/api/video-os-lite/enrollments?enrollmentId=${encodeURIComponent(state.activeEnrollment.id)}`);
    hideEnrollmentRecovery();
    await advanceEnrollment(data.enrollment);
  } catch (error) {
    showEnrollmentRecovery(`Status check paused: ${error.message}`, true);
  }
  if (state.activeEnrollment && ENROLLMENT_ACTIVE_STATES.has(state.activeEnrollment.status) && state.enrollmentPollCount < ENROLLMENT_POLL_LIMIT) scheduleEnrollmentPolling();
  else if (state.enrollmentPollCount >= ENROLLMENT_POLL_LIMIT) showEnrollmentRecovery('Automatic checks paused. Your durable enrollment remains saved.', true);
}

async function retryEnrollment() {
  if (!state.activeEnrollment) return;
  $('#retry-enrollment').disabled = true;
  hideEnrollmentRecovery();
  clearCreatingTerminal();
  try {
    updateResumeMetadata({ retryIdempotencyKey: createIdempotencyKey() });
    const data = await requestEnrollmentRetry(state.activeEnrollment);
    await advanceEnrollment(data.enrollment || state.activeEnrollment);
  } catch (error) {
    showEnrollmentRecovery(error.message, true);
  } finally {
    $('#retry-enrollment').disabled = false;
  }
}

async function checkActiveEnrollment() {
  if (!state.activeEnrollment?.id) return;
  $('#check-enrollment').disabled = true;
  try {
    const data = await api(`/api/video-os-lite/enrollments?enrollmentId=${encodeURIComponent(state.activeEnrollment.id)}`);
    await advanceEnrollment(data.enrollment);
  } catch (error) {
    showEnrollmentRecovery(error.message, true);
  } finally {
    $('#check-enrollment').disabled = false;
  }
}

async function revokeActiveEnrollment() {
  const enrollment = activeResumeEnrollment() || state.activeEnrollment;
  if (!enrollment || !window.confirm('Cancel this enrollment? Its saved consent and processing state will be revoked.')) return false;
  try {
    const key = state.resume?.revokeIdempotencyKey || createIdempotencyKey();
    updateResumeMetadata({ revokeIdempotencyKey: key, enrollmentId: enrollment.id });
    await api('/api/video-os-lite/enrollments', { method: 'POST', body: JSON.stringify(enrollmentBody('revoke', enrollment, key)) });
    clearResumeMetadata();
    state.activeEnrollment = null;
    await loadEnrollments();
    notice('Enrollment cancelled.', 'success');
    return true;
  } catch (error) {
    notice(error.message, 'error');
    return false;
  }
}

async function cancelEnrollmentSetup() {
  const cancelled = await revokeActiveEnrollment();
  if (cancelled) closeWizard(true);
}

async function restartEnrollment() {
  const enrollment = state.activeEnrollment;
  if (!enrollment?.id) {
    beginNewEnrollment();
    hideEnrollmentRecovery();
    setStep(1);
    return;
  }
  $('#restart-enrollment').disabled = true;
  try {
    const key = state.resume?.revokeIdempotencyKey || createIdempotencyKey();
    updateResumeMetadata({ revokeIdempotencyKey: key, enrollmentId: enrollment.id });
    await api('/api/video-os-lite/enrollments', { method: 'POST', body: JSON.stringify(enrollmentBody('revoke', enrollment, key)) });
    clearResumeMetadata();
    state.activeEnrollment = null;
    await loadEnrollments();
    beginNewEnrollment();
    hideEnrollmentRecovery();
    setStep(1);
    wizardStatus('Starting a new identity setup.');
  } catch (error) {
    showTerminalEnrollment(state.activeEnrollment || enrollment);
    $('#enrollment-recovery-message').textContent = error.message;
    wizardStatus(error.message, 'error');
  } finally {
    $('#restart-enrollment').disabled = false;
  }
}

async function openEnrollmentResume() {
  const enrollment = activeResumeEnrollment();
  if (!enrollment) return;
  setProviderReconsentMode(false);
  state.activeEnrollment = enrollment;
  state.activeIdentityId = enrollment.identity?.id || null;
  state.wizardOpener = document.activeElement;
  $('#wizard').showModal();
  $('#identity-name').value = enrollment.displayName || enrollment.identity?.displayName || '';
  if (enrollment.status === 'AWAITING_UPLOAD') {
    setStep(2);
    wizardStatus('Choose the original video again to resume. Browser storage never retains the file.');
  } else if (enrollment.status === 'AWAITING_EXTRACTION_CONSENT') {
    state.consentSourceHash = enrollment.sourceVideo?.sha256 || null;
    setStep(3);
    wizardStatus('Review every permission for the server-verified video.');
  } else if (enrollment.status === 'IDENTITY_READY') {
    updateProgress();
    setStep(5);
  } else if (ENROLLMENT_TERMINAL_STATES.has(enrollment.status)) {
    setStep(4);
    updateProgress();
    showTerminalEnrollment(enrollment);
  } else {
    setStep(4);
    updateProgress();
    scheduleEnrollmentPolling();
  }
}

function openProviderReconsent(enrollment) {
  if ($('#wizard').open) return;
  const requestKey = createIdempotencyKey();
  try {
    buildProviderReconsentRequest(enrollment, requestKey);
  } catch (error) {
    notice(error.message, 'error');
    return;
  }
  state.activeEnrollment = enrollment;
  state.activeIdentityId = enrollment.identity.id;
  state.providerReconsentIdempotencyKey = requestKey;
  state.wizardOpener = document.activeElement;
  clearConsentChecks();
  state.consentSourceHash = enrollment.sourceVideo.sha256;
  setProviderReconsentMode(true);
  $('#identity-name').value = enrollment.displayName || 'Existing identity';
  $('#wizard').showModal();
  setStep(3);
  wizardStatus('Review and confirm all six permissions. Saving consent does not start a provider upload.');
}

async function submitIdentity(identityId, openProgress = true) {
  if (state.submitting) return;
  if (!state.providerSubmissionEnabled) return notice('Provider creation is held until privacy, entitlement, and cost checks pass.', 'error');
  if (!providerBridgeConsentActive(linkedEnrollmentForIdentity(identityId))) {
    return notice('Review the updated provider exposure permission before provider creation.', 'error');
  }
  if (openProgress) {
    state.activeEnrollment = null;
    state.activeIdentityId = identityId;
    state.wizardOpener = document.activeElement;
    if (!$('#wizard').open) $('#wizard').showModal();
    setStep(4);
  }
  setWizardBusy(true, 'Starting provider presenter creation.');
  try {
    const result = await api('/api/video-os-lite/identities', { method: 'POST', body: JSON.stringify({ action: 'submit', identityId }) });
    if (result.state === 'reconciliation_required') {
      if (result.identity?.id) {
        const index = state.identities.findIndex(identity => identity.id === result.identity.id);
        if (index >= 0) state.identities[index] = result.identity; else state.identities.push(result.identity);
        renderIdentities();
      }
      await loadEnrollments().catch(() => {});
      updateProgress();
      const message = result.message || 'Provider submission could not be confirmed. Creation is held for reconciliation; do not start it again.';
      notice(message, 'error');
      wizardStatus(message, 'error');
      return;
    }
    await Promise.all([loadIdentities(), loadEnrollments()]);
    updateProgress();
    scheduleIdentityPolling();
  } catch (error) {
    await Promise.all([loadIdentities(), loadEnrollments()]).catch(() => {});
    updateProgress();
    if (error.code === 'PROVIDER_SUBMISSION_HELD') {
      closeWizard(true);
      notice(error.message, 'error');
      return;
    }
    notice(error.message, 'error');
    wizardStatus(error.message, 'error');
  } finally { setWizardBusy(false); }
}

function showPollingExhausted(show) {
  $('#polling-exhausted').hidden = !show;
}

function stopIdentityPolling() {
  clearTimeout(state.pollTimer);
  state.pollTimer = null;
  state.pollCount = 0;
  showPollingExhausted(false);
}

function scheduleIdentityPolling() {
  if (state.pollTimer || state.pollCount >= 45) return;
  state.pollTimer = setTimeout(pollIdentities, 8_000);
}

function resumeIdentityPolling() {
  state.pollCount = 0;
  showPollingExhausted(false);
  scheduleIdentityPolling();
}

async function pollIdentities() {
  state.pollTimer = null;
  state.pollCount += 1;
  const active = state.identities.filter(identity => ['CREATING_AVATAR', 'CLONING_VOICE', 'PROCESSING'].includes(identity.overallStatus));
  try {
    await Promise.all(active.map(identity => api('/api/video-os-lite/identities', { method: 'POST', body: JSON.stringify({ action: 'refresh', identityId: identity.id }) })));
    await Promise.all([loadIdentities(), loadEnrollments()]);
    updateProgress();
  } catch {
    notice('Status check paused. Your durable processing state is safe; refresh to resume.', 'error');
  }
  const stillProcessing = state.identities.some(identity => ['CREATING_AVATAR', 'CLONING_VOICE', 'PROCESSING'].includes(identity.overallStatus));
  if (!stillProcessing) return;
  if (state.pollCount < 45) scheduleIdentityPolling(); else showPollingExhausted(true);
}

async function retryIdentityComponent(identityId, component) {
  try {
    await api('/api/video-os-lite/identities', { method: 'POST', body: JSON.stringify({ action: 'retry', identityId, component }) });
    notice(`${component === 'avatar' ? 'Avatar' : 'Voice'} retry started.`, 'success');
    await Promise.all([loadIdentities(), loadEnrollments()]);
    scheduleIdentityPolling();
  } catch (error) { notice(error.message, 'error'); }
}

async function archiveIdentity(identityId, name) {
  if (!window.confirm(`Archive “${name}”? It will leave My Cast and its active consent will be revoked.`)) return;
  try {
    await api('/api/video-os-lite/identities', { method: 'POST', body: JSON.stringify({ action: 'archive', identityId }) });
    notice('Identity archived and removed from My Cast.', 'success');
    await loadIdentities();
  } catch (error) { notice(error.message, 'error'); }
}

function resetVideoPresentation() {
  const live = $('#video-live');
  live.pause?.();
  live.srcObject = null;
  live.hidden = true;
  const preview = $('#video-preview');
  preview.pause?.();
  preview.removeAttribute('src');
  preview.hidden = true;
  $('#video-placeholder').hidden = false;
  $('#video-recording-state').hidden = true;
  $('#video-review-actions').hidden = true;
  $('#video-actions').hidden = false;
  $('#video-metadata').textContent = '';
  $('#countdown').hidden = true;
  $('#countdown').textContent = '';
  $('#teleprompter').hidden = true;
  $('#face-guide').hidden = true;
  $('#stop-hint').hidden = true;
  setVideoChecking(false);
  const panel = document.querySelector('[data-panel="2"]');
  if (panel) delete panel.dataset.capturing;
  document.querySelector('#wizard')?.removeAttribute('data-capturing');
  syncNativeCaptureOffer();
}

function syncNativeCaptureOffer() {
  const label = $('#native-capture-label');
  if (!label) return;
  const missing = !navigator.mediaDevices?.getUserMedia || typeof MediaRecorder !== 'function';
  if (missing) label.hidden = false;
}

function syncCaptureFrame(video = $('#video-live')) {
  const stage = $('#video-stage');
  if (!stage || !video) return;
  const width = Number(video.videoWidth);
  const height = Number(video.videoHeight);
  if (width >= 2 && height >= 2) {
    stage.style.setProperty('--capture-aspect', `${width} / ${height}`);
    stage.style.setProperty('--capture-ratio', String(width / height));
  }
  fitCaptureStage();
}

function captureViewport(stage) {
  const scroller = stage?.closest('fieldset');
  if (!scroller) return null;
  const legend = scroller.querySelector('legend');
  const chromeBottom = ['.wizard-header', '.steps', '.compact-step-status'].reduce((max, selector) => {
    const el = document.querySelector(selector);
    if (!el || getComputedStyle(el).display === 'none') return max;
    return Math.max(max, el.getBoundingClientRect().bottom);
  }, 0);
  const actions = document.querySelector('#wizard-actions');
  const actionsTop = actions && !actions.hidden ? actions.getBoundingClientRect().top : window.innerHeight;
  const scrollerRect = scroller.getBoundingClientRect();
  const legendMargin = legend ? parseFloat(getComputedStyle(legend).marginBottom) || 0 : 0;
  const legendBottom = legend ? legend.getBoundingClientRect().bottom + legendMargin : scrollerRect.top;
  const visibleTop = Math.max(scrollerRect.top, chromeBottom, legendBottom);
  const dialog = document.querySelector('#wizard');
  const dialogBox = dialog?.getBoundingClientRect();
  const specifiedMax = dialog ? getComputedStyle(dialog).maxHeight : 'none';
  const dialogMax = specifiedMax.endsWith('px') ? parseFloat(specifiedMax) : (dialogBox?.height || window.innerHeight);
  const footerHeight = actions && !actions.hidden ? actions.getBoundingClientRect().height : 0;
  const stretched = Boolean(dialogBox && dialogBox.height >= dialogMax - 2);
  const growthBottom = dialogBox
    ? Math.min(window.innerHeight - 8, dialogBox.top + dialogMax - footerHeight)
    : window.innerHeight - footerHeight;
  const visibleBottom = stretched
    ? Math.min(scrollerRect.bottom, window.innerHeight, actionsTop)
    : Math.min(growthBottom, window.innerHeight - 8);
  return { scroller, scrollerRect, visibleTop, visibleBottom, chromeBottom };
}

function recordingVisibleRect() {
  const dialog = document.querySelector('#wizard');
  const fieldset = document.querySelector('[data-panel="2"]');
  const actions = document.querySelector('#wizard-actions');
  if (!dialog || !fieldset) return null;
  const dialogBox = dialog.getBoundingClientRect();
  const fieldBox = fieldset.getBoundingClientRect();
  const actionsTop = actions && !actions.hidden ? actions.getBoundingClientRect().top : window.innerHeight;
  return {
    top: Math.max(0, fieldBox.top),
    right: Math.min(window.innerWidth, dialogBox.right, fieldBox.right),
    bottom: Math.min(window.innerHeight, dialogBox.bottom, fieldBox.top + fieldset.clientHeight, actionsTop),
    left: Math.max(0, dialogBox.left, fieldBox.left),
  };
}

function fitCaptureStage() {
  const stage = $('#video-stage');
  const panel = document.querySelector('[data-panel="2"]');
  const capture = stage?.parentElement;
  if (!stage || !panel || !capture || panel.dataset.capturing !== 'true') return;
  panel.scrollTop = 0;
  if (document.scrollingElement) document.scrollingElement.scrollTop = 0;
  const controls = $('#video-recording-state');
  const controlsVisible = Boolean(controls && !controls.hidden);
  const sideways = window.innerWidth > window.innerHeight && window.innerHeight <= 540;
  if (sideways) capture.dataset.scriptLayout = 'beside';
  else delete capture.dataset.scriptLayout;
  delete capture.dataset.captureLayout;
  capture.style.removeProperty('--capture-controls-max');
  const visible = recordingVisibleRect();
  if (!visible) return;
  const scriptReserve = sideways ? 0 : Math.max(visibleScriptHeight(), 76);
  const controlsReserve = sideways || !controlsVisible ? 0 : Math.ceil(controls.getBoundingClientRect().height) + 8;
  const stageTop = stage.getBoundingClientRect().top;
  const fromDialog = visible.bottom - stageTop - scriptReserve - controlsReserve - 6;
  const fromField = panel.clientHeight - (stageTop - panel.getBoundingClientRect().top) - scriptReserve - controlsReserve - 6;
  const raw = Math.min(640, fromDialog, fromField);
  const scriptColumn = sideways ? 320 : 0;
  const parentWidth = Math.max(48, capture.clientWidth - scriptColumn - (sideways ? 8 : 0));
  const ratio = Number(getComputedStyle(stage).getPropertyValue('--capture-ratio')) || 0.75;
  const width = Math.min(parentWidth, Math.max(32, raw > 0 ? raw * ratio : 32));
  const controlBlock = controlsVisible ? Math.ceil(controls.getBoundingClientRect().height) + 8 : 48;
  let height = Math.min(Math.max(raw, 32), width / ratio);
  if (sideways && raw > 0) height = Math.max(height, Math.min(raw, controlBlock + 80));
  stage.style.width = `${Math.round(width)}px`;
  stage.style.height = `${Math.round(height)}px`;
  stage.style.maxHeight = `${Math.round(height)}px`;
  if (sideways) capture.style.gridTemplateRows = `${Math.round(height)}px`;
  else capture.style.removeProperty('grid-template-rows');
  const band = $('#teleprompter');
  if (band) {
    if (sideways) band.style.maxHeight = `${Math.max(80, Math.round(height - controlBlock))}px`;
    else band.style.removeProperty('max-height');
  }
  const script = $('#teleprompter-script');
  const current = script?.querySelector('.script-line-current');
  if (script && current) revealCurrentScriptLine(script, current);
}

function revealCaptureStage() {
  const stage = $('#video-stage');
  const view = captureViewport(stage);
  if (!stage || !view) return;
  const lead = Math.max(12, Math.ceil(view.visibleTop - view.scrollerRect.top) + 8);
  stage.style.setProperty('--capture-scroll-clear', `${lead}px`);
  stage.scrollIntoView({ block: 'start', inline: 'nearest' });
  const scrolling = document.scrollingElement;
  if (scrolling && scrolling.scrollTop > 0) scrolling.scrollTop = 0;
  const fresh = captureViewport(stage);
  if (!fresh) return;
  const target = Math.max(fresh.visibleTop, fresh.scrollerRect.top) + 8;
  const overshoot = stage.getBoundingClientRect().top - target;
  if (overshoot > 1) fresh.scroller.scrollTop += overshoot;
}

function visibleScriptHeight() {
  const band = $('#teleprompter');
  if (!band || band.hidden || band.parentElement?.dataset.scriptLayout === 'beside') return 0;
  const height = Math.ceil(band.getBoundingClientRect().height);
  return (height > 8 ? height : 80) + 8;
}

function recordingOverflow() {
  const panel = document.querySelector('[data-panel="2"]');
  if (panel) panel.scrollTop = 0;
  const visible = recordingVisibleRect();
  const line = document.querySelector('.script-line-current');
  const stop = $('#stop-recording');
  if (!visible || !line || !stop || stop.closest('[hidden]')) return 0;
  const lineBox = line.getBoundingClientRect();
  const stopBox = stop.getBoundingClientRect();
  return Math.max(0, lineBox.bottom - (visible.bottom - 2), stopBox.bottom - (visible.bottom - 2), visible.top - lineBox.top, visible.top - stopBox.top);
}

function shrinkStage(overflow) {
  const stage = $('#video-stage');
  if (!stage || overflow <= 1) return;
  const ratio = Number(getComputedStyle(stage).getPropertyValue('--capture-ratio')) || 0.75;
  const capture = stage.parentElement;
  const scriptColumn = capture?.dataset.scriptLayout === 'beside' ? 320 : 0;
  const parentWidth = Math.max(88, (capture?.clientWidth || 0) - scriptColumn);
  const height = Math.max(32, stage.getBoundingClientRect().height - overflow);
  const width = Math.min(parentWidth, Math.max(32, height * ratio));
  const nextHeight = Math.min(height, width / ratio);
  stage.style.width = `${Math.round(width)}px`;
  stage.style.height = `${Math.round(nextHeight)}px`;
  stage.style.maxHeight = `${Math.round(nextHeight)}px`;
  if (capture?.dataset.scriptLayout === 'beside') capture.style.gridTemplateRows = `${Math.round(nextHeight)}px`;
  const band = $('#teleprompter');
  if (band && capture?.dataset.scriptLayout === 'beside') band.style.maxHeight = `${Math.max(80, Math.round(nextHeight - 56))}px`;
  const script = $('#teleprompter-script');
  const current = script?.querySelector('.script-line-current');
  if (script && current) revealCurrentScriptLine(script, current);
}

function layoutCaptureStage() {
  const panel = document.querySelector('[data-panel="2"]');
  if (panel) panel.scrollTop = 0;
  fitCaptureStage();
  for (let pass = 0; pass < 4; pass += 1) {
    const overflow = recordingOverflow();
    if (overflow <= 1) break;
    shrinkStage(overflow);
  }
}

function unbindCaptureResize() {
  if (!state.captureResize) return;
  window.removeEventListener('resize', state.captureResize);
  state.captureResize = null;
}

function bindCaptureResize() {
  unbindCaptureResize();
  state.captureResize = () => layoutCaptureStage();
  window.addEventListener('resize', state.captureResize);
}

function clearCaptureFrame() {
  const stage = $('#video-stage');
  const live = $('#video-live');
  unbindCaptureResize();
  stage?.parentElement?.removeAttribute('data-capture-layout');
  stage?.parentElement?.removeAttribute('data-script-layout');
  stage?.parentElement?.style.removeProperty('--capture-controls-max');
  if (stage) {
    stage.style.removeProperty('--capture-aspect');
    stage.style.removeProperty('--capture-ratio');
    stage.style.removeProperty('--capture-scroll-clear');
    stage.style.removeProperty('width');
    stage.style.removeProperty('height');
    stage.style.removeProperty('max-height');
  }
  stage?.parentElement?.style.removeProperty('grid-template-rows');
  $('#teleprompter')?.style.removeProperty('max-height');
  if (live) {
    live.onloadedmetadata = null;
    live.onresize = null;
  }
}

function setCapturing(active) {
  const panel = document.querySelector('[data-panel="2"]');
  const wizard = document.querySelector('#wizard');
  if (!panel) return;
  if (active) {
    panel.dataset.capturing = 'true';
    if (wizard) wizard.dataset.capturing = 'true';
  } else {
    delete panel.dataset.capturing;
    wizard?.removeAttribute('data-capturing');
    clearCaptureFrame();
  }
}

function setVideoChecking(checking) {
  const status = $('#video-check-status');
  if (!status) return;
  status.hidden = !checking;
  status.textContent = checking ? 'Checking your recording…' : '';
  for (const id of ['#use-video', '#retake-video', '#record-button', '#video-input', '#video-capture-input']) {
    const control = $(id);
    if (control) control.disabled = checking;
  }
  const choose = $('#choose-video');
  if (choose) choose.setAttribute('aria-disabled', String(checking));
}

function stopStreamTracks(stream) {
  for (const track of stream?.getTracks?.() || []) {
    try { track.stop(); } catch { /* the track already ended */ }
  }
}

function releaseLiveStream() {
  const live = $('#video-live');
  const attached = live?.srcObject;
  stopStreamTracks(state.liveStream);
  if (attached && attached !== state.liveStream) stopStreamTracks(attached);
  stopStreamTracks(state.recorder?.stream);
  state.liveStream = null;
  if (live) {
    live.srcObject = null;
    live.hidden = true;
  }
}

function settleCountdownWait() {
  const pending = state.countdownWait;
  state.countdownWait = null;
  if (!pending) return;
  clearTimeout(pending.timer);
  pending.settle();
}

function releaseCaptureMedia() {
  settleCountdownWait();
  clearInterval(state.recordingTimer);
  state.recordingTimer = null;
  const countdown = $('#countdown');
  if (countdown) {
    countdown.hidden = true;
    countdown.textContent = '';
  }
  const active = state.recorder;
  if (active?.mediaRecorder && active.mediaRecorder.state !== 'inactive') {
    active.mediaRecorder.ondataavailable = null;
    active.mediaRecorder.onstop = null;
    try { active.mediaRecorder.stop(); } catch { /* already stopping */ }
  }
  releaseLiveStream();
  state.recorder = null;
  const recording = $('#video-recording-state');
  if (recording) recording.hidden = true;
  const hint = $('#stop-hint');
  if (hint) hint.hidden = true;
  const script = $('#teleprompter');
  const guide = $('#face-guide');
  if (script) script.hidden = true;
  if (guide) guide.hidden = true;
  resetTeleprompter();
  setCapturing(false);
  restoreIdleVideoControls();
}

function restoreIdleVideoControls() {
  const timer = $('#recording-time');
  if (timer) timer.textContent = 'Recording 0:00';
  if (state.videoFile) return;
  const actions = $('#video-actions');
  if (actions) actions.hidden = false;
  const placeholder = $('#video-placeholder');
  if (placeholder) placeholder.hidden = false;
  const review = $('#video-review-actions');
  if (review) review.hidden = true;
  const preview = $('#video-preview');
  if (preview) preview.hidden = true;
  const record = $('#record-button');
  if (record) record.disabled = false;
}

function cancelActiveCapture() {
  state.captureRequestToken += 1;
  releaseCaptureMedia();
  const record = $('#record-button');
  if (record && !state.videoFile) record.disabled = false;
}

function cleanupCapture({ invalidate = false } = {}) {
  stopPhotoCamera();
  if (invalidate) state.captureRequestToken += 1;
  releaseCaptureMedia();
  const record = $('#record-button');
  if (record) record.disabled = false;
  const countdown = $('#countdown');
  if (countdown) countdown.hidden = true;
}

function waitForCapture(ms) {
  settleCountdownWait();
  return new Promise(resolve => {
    const pending = {
      settle: () => {
        if (state.countdownWait === pending) state.countdownWait = null;
        resolve();
      },
    };
    pending.timer = setTimeout(pending.settle, ms);
    state.countdownWait = pending;
  });
}

function chooseRecorderMimeType() {
  return preferredRecorderMimeType(type => Boolean(MediaRecorder.isTypeSupported?.(type)));
}

const SCRIPT_LINES = ENROLLMENT_SCRIPT_LINES;

function resetTeleprompter() {
  state.scriptPaused = false;
  state.scriptElapsed = 0;
  state.scriptCursor = { line: 0, elapsed: 0 };
  const button = $('#pause-script');
  if (button) {
    button.textContent = 'Pause script';
    button.setAttribute('aria-pressed', 'false');
  }
  const band = $('#teleprompter');
  const script = $('#teleprompter-script');
  const bandHidden = band?.hidden;
  if (band) band.hidden = false;
  if (script) {
    script.dataset.line = '';
    script.replaceChildren();
    script.scrollTop = 0;
  }
  const live = $('#teleprompter-live');
  if (live) live.textContent = '';
  if (band) {
    band.scrollTop = 0;
    band.hidden = Boolean(bandHidden);
  }
  renderTeleprompter(0);
}

function revealCurrentScriptLine(script, line) {
  const lineBox = line.getBoundingClientRect();
  const panelBox = script.getBoundingClientRect();
  if (panelBox.height <= 0) return;
  const topGap = lineBox.top - panelBox.top;
  const bottomGap = lineBox.bottom - panelBox.bottom;
  if (topGap < 0 || bottomGap > 0) script.scrollTop += topGap;
  if (line.getBoundingClientRect().top < panelBox.top) script.scrollTop -= 1;
}

function scriptLineAtElapsed(elapsedSeconds) {
  const cursor = state.scriptCursor || { line: 0, elapsed: 0 };
  const into = Math.max(0, Number(elapsedSeconds) - Number(cursor.elapsed || 0));
  const local = scriptLineIndexAt(into, SCRIPT_LINES.slice(cursor.line || 0));
  return Math.min(SCRIPT_LINES.length - 1, (cursor.line || 0) + local);
}

function paintScriptLine(index) {
  const script = $('#teleprompter-script');
  if (!script) return;
  const start = Math.min(SCRIPT_LINES.length - 1, Math.max(0, index));
  const reduced = getComputedStyle(script).transitionDuration === '0s';
  script.dataset.motion = reduced ? 'instant' : 'step';
  script.setAttribute('aria-disabled', String(start >= SCRIPT_LINES.length - 1));
  if (script.dataset.line !== String(start) || script.childElementCount !== SCRIPT_LINES.length) {
    script.dataset.line = String(start);
    if (script.childElementCount !== SCRIPT_LINES.length) {
      script.replaceChildren(...SCRIPT_LINES.map((text, lineIndex) => {
        const row = document.createElement('span');
        row.className = 'script-line';
        row.dataset.index = String(lineIndex);
        row.textContent = text;
        return row;
      }));
    }
    for (const row of script.querySelectorAll('.script-line')) {
      const current = row.dataset.index === String(start);
      row.classList.toggle('script-line-current', current);
      if (current) row.setAttribute('aria-current', 'true');
      else row.removeAttribute('aria-current');
    }
    const live = $('#teleprompter-live');
    if (live) live.textContent = SCRIPT_LINES[start];
  }
  const current = script.querySelector('.script-line-current');
  if (current) revealCurrentScriptLine(script, current);
}

function renderTeleprompter(elapsedSeconds = state.scriptElapsed || 0) {
  const script = $('#teleprompter-script');
  if (!script || state.scriptPaused) return;
  state.scriptElapsed = Number(elapsedSeconds) || 0;
  paintScriptLine(scriptLineAtElapsed(state.scriptElapsed));
}

function jumpScriptLine(event) {
  if (event?.type === 'keydown' && event.key !== 'Enter' && event.key !== ' ') return;
  if (event?.type === 'keydown') event.preventDefault();
  if (event?.target?.closest?.('#pause-script')) return;
  const band = $('#teleprompter');
  if (!band || band.hidden) return;
  const recording = state.recorder;
  if (!recording || recording.mediaRecorder?.state === 'inactive') return;
  const elapsed = recordingElapsedSeconds(recording);
  const shown = Number($('#teleprompter-script')?.dataset.line);
  const current = Number.isInteger(shown) && shown >= 0 ? shown : scriptLineAtElapsed(elapsed);
  const next = nextScriptLineIndex(current, SCRIPT_LINES.length);
  if (next === current) return;
  state.scriptCursor = { line: next, elapsed };
  const paused = state.scriptPaused;
  state.scriptPaused = false;
  renderTeleprompter(elapsed);
  state.scriptPaused = paused;
}

function toggleScriptPause() {
  state.scriptPaused = !state.scriptPaused;
  const button = $('#pause-script');
  if (!button) return;
  button.textContent = state.scriptPaused ? 'Resume script' : 'Pause script';
  button.setAttribute('aria-pressed', String(state.scriptPaused));
}

function recordingElapsedSeconds(active, now = Date.now()) {
  let pausedMs = active?.pausedMs || 0;
  if (active?.pauseStartedAt != null) pausedMs += Math.max(0, now - active.pauseStartedAt);
  return recordingWallClockSeconds({ startedAt: active?.startedAt, stoppedAt: now, pausedMs }) || 0;
}

function paintRecordingTimer() {
  const active = state.recorder;
  if (!active) return;
  const elapsed = recordingElapsedSeconds(active);
  const whole = Math.max(0, Math.floor(elapsed));
  $('#recording-time').textContent = `Recording ${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, '0')}`;
  const minimum = Number(state.videoLimits.minimumDurationSeconds) || 5;
  const maximum = Number(state.videoLimits.maximumDurationSeconds) || 60;
  $('#stop-recording').disabled = elapsed < minimum;
  const hint = $('#stop-hint');
  if (hint) hint.hidden = elapsed >= minimum;
  renderTeleprompter(elapsed);
  if (elapsed >= maximum && active.stoppedAt == null && active.mediaRecorder?.state !== 'inactive') {
    let pausedMs = active.pausedMs || 0;
    if (active.pauseStartedAt != null) pausedMs += Math.max(0, Date.now() - active.pauseStartedAt);
    active.pauseStartedAt = null;
    active.stoppedAt = active.startedAt + pausedMs + (maximum * 1_000);
    $('#video-recording-status').textContent = 'Stopping recording.';
    active.mediaRecorder.stop();
  }
}

async function handleVideoFile(file, control = $('#video-input'), options = {}) {
  const { wallClockDurationSeconds = null } = options;
  clearFieldError(control, $('#video-error'));
  if (!file) return;
  setVideoChecking(true);
  await new Promise(resolve => setTimeout(resolve, 40));
  try {
    const metadata = await validateVideoFile(file, state.videoLimits, {
      wallClockDurationSeconds,
      capturedWidth: options.capturedWidth,
      capturedHeight: options.capturedHeight,
      absoluteMaximumSizeInBytes: DEFAULT_VIDEO_LIMITS.maximumSizeInBytes,
    });
    revokeObjectUrl('videoUrl');
    state.videoFile = file;
    state.videoMetadata = metadata;
    state.videoAccepted = false;
    state.videoUrl = URL.createObjectURL(file);
    const preview = $('#video-preview');
    setLocalPreviewSource(preview, state.videoUrl);
    preview.hidden = false;
    $('#video-live').hidden = true;
    $('#teleprompter').hidden = true;
    $('#face-guide').hidden = true;
    $('#video-placeholder').hidden = true;
    $('#video-actions').hidden = true;
    $('#video-review-actions').hidden = false;
    $('#video-metadata').textContent = `${metadata.duration.toFixed(metadata.duration < 10 ? 1 : 0)} seconds · ${metadata.width} × ${metadata.height} · ${(file.size / 1024 / 1024).toFixed(1)} MiB`;
    clearConsentChecks('Preview the video, then choose Use this video.');
    notice('');
    setVideoChecking(false);
    $('#use-video').focus();
  } catch (error) {
    setVideoChecking(false);
    if ('value' in control) control.value = '';
    const kept = Boolean(state.videoFile);
    if (!kept) restoreIdleVideoControls();
    const suffix = kept ? ' Your previous valid video was kept.' : '';
    showFieldError(control, $('#video-error'), `${plainMediaError(error)}${suffix}`);
  }
}

function liveTrackSize(stream, axis) {
  const track = stream?.getVideoTracks?.()[0];
  const settings = track?.getSettings?.() || {};
  const fromTrack = Number(settings[axis]);
  if (fromTrack >= 2) return fromTrack;
  const live = $('#video-live');
  const fromElement = Number(axis === 'width' ? live?.videoWidth : live?.videoHeight);
  return fromElement >= 2 ? fromElement : 0;
}

function liveCaptureWidth(stream) {
  return liveTrackSize(stream, 'width');
}

function liveCaptureHeight(stream) {
  return liveTrackSize(stream, 'height');
}

function showLivePreview(stream) {
  const live = $('#video-live');
  state.liveStream = stream;
  live.onloadedmetadata = () => syncCaptureFrame(live);
  live.onresize = () => syncCaptureFrame(live);
  live.srcObject = stream;
  live.hidden = false;
  $('#video-preview').hidden = true;
  $('#video-placeholder').hidden = true;
  resetTeleprompter();
  $('#teleprompter').hidden = false;
  $('#face-guide').hidden = false;
  renderTeleprompter(0);
  syncCaptureFrame(live);
  setCapturing(true);
  bindCaptureResize();
  layoutCaptureStage();
  live.play?.().catch(() => {});
}

async function startRecording() {
  clearFieldError($('#record-button'), $('#video-error'));
  if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder !== 'function') {
    syncNativeCaptureOffer();
    showFieldError($('#record-button'), $('#video-error'), 'In-browser recording is unavailable. Use your phone camera or choose an existing video.');
    return;
  }
  const requestToken = ++state.captureRequestToken;
  $('#record-button').disabled = true;
  $('#video-recording-status').textContent = 'Requesting camera and microphone access.';
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'user', width: { ideal: 1080 }, height: { ideal: 1920 } }, audio: { echoCancellation: true, noiseSuppression: true } });
    state.liveStream = stream;
    if (requestToken !== state.captureRequestToken || !$('#wizard').open || state.step !== 2) {
      releaseLiveStream();
      return;
    }
    showLivePreview(stream);
    const countdown = $('#countdown');
    countdown.hidden = false;
    countdown.focus({ preventScroll: true });
    layoutCaptureStage();
    for (const step of [3, 2, 1]) {
      if (requestToken !== state.captureRequestToken || !$('#wizard').open || state.step !== 2) {
        releaseLiveStream();
        countdown.hidden = true;
        setCapturing(false);
        $('#record-button').disabled = false;
        return;
      }
      countdown.textContent = String(step);
      $('#video-recording-status').textContent = `Recording starts in ${step}.`;
      await waitForCapture(1_000);
    }
    countdown.hidden = true;
    countdown.textContent = '';
    if (requestToken !== state.captureRequestToken || !$('#wizard').open || state.step !== 2) {
      releaseLiveStream();
      setCapturing(false);
      $('#record-button').disabled = false;
      return;
    }
    const mimeType = chooseRecorderMimeType();
    const recorder = mimeType ? new MediaRecorder(stream, { mimeType }) : new MediaRecorder(stream);
    const chunks = [];
    const recorderState = {
      stream,
      mediaRecorder: recorder,
      chunks,
      startedAt: Date.now(),
      stoppedAt: null,
      pausedMs: 0,
      pauseStartedAt: null,
      mimeType: recorder.mimeType || mimeType || 'video/webm',
      capturedWidth: liveCaptureWidth(stream),
      capturedHeight: liveCaptureHeight(stream),
    };
    state.recorder = recorderState;
    $('#video-actions').hidden = true;
    $('#video-recording-state').hidden = false;
    $('#stop-recording').disabled = true;
    $('#stop-hint').hidden = false;
    $('#video-recording-status').textContent = 'Recording started.';
    $('#recording-time').textContent = 'Recording 0:00';
    layoutCaptureStage();
    $('#recording-time').focus({ preventScroll: true });
    recorder.ondataavailable = event => { if (event.data?.size) chunks.push(event.data); };
    recorder.onpause = () => {
      if (state.recorder === recorderState && recorderState.pauseStartedAt == null) recorderState.pauseStartedAt = Date.now();
    };
    recorder.onresume = () => {
      if (state.recorder !== recorderState || recorderState.pauseStartedAt == null) return;
      recorderState.pausedMs += Math.max(0, Date.now() - recorderState.pauseStartedAt);
      recorderState.pauseStartedAt = null;
    };
    recorder.onstop = async () => {
      const snapshot = state.recorder === recorderState ? state.recorder : recorderState;
      releaseLiveStream();
      stopStreamTracks(stream);
      clearInterval(state.recordingTimer);
      state.recordingTimer = null;
      if (state.recorder === recorderState) state.recorder = null;
      $('#video-recording-state').hidden = true;
      $('#record-button').disabled = false;
      $('#video-live').srcObject = null;
      $('#video-live').hidden = true;
      $('#teleprompter').hidden = true;
      $('#face-guide').hidden = true;
      $('#stop-hint').hidden = true;
      setCapturing(false);
      if (requestToken !== state.captureRequestToken) return;
      const extension = recorderFileExtension(snapshot?.mimeType);
      const type = snapshot?.mimeType?.split(';')[0] || `video/${extension}`;
      const file = new File(chunks, `identity-video.${extension}`, { type, lastModified: Date.now() });
      const stoppedAt = snapshot?.stoppedAt || Date.now();
      let pausedMs = snapshot?.pausedMs || 0;
      if (snapshot?.pauseStartedAt != null) pausedMs += Math.max(0, stoppedAt - snapshot.pauseStartedAt);
      const wallClockDurationSeconds = recordingWallClockSeconds({
        startedAt: snapshot?.startedAt,
        stoppedAt,
        pausedMs,
      });
      $('#video-recording-status').textContent = 'Recording stopped. Checking your recording.';
      await handleVideoFile(file, $('#record-button'), {
        wallClockDurationSeconds,
        capturedWidth: snapshot?.capturedWidth,
        capturedHeight: snapshot?.capturedHeight,
      });
    };
    recorderState.startedAt = Date.now();
    const recordedType = String(recorder.mimeType || mimeType || '').split(';', 1)[0];
    if (recordedType === 'video/mp4') recorder.start();
    else recorder.start(1_000);
    paintRecordingTimer();
    state.recordingTimer = setInterval(paintRecordingTimer, 200);
  } catch (error) {
    if (requestToken !== state.captureRequestToken) return;
    $('#record-button').disabled = false;
    $('#countdown').hidden = true;
    setCapturing(false);
    $('#native-capture-label').hidden = false;
    showFieldError($('#record-button'), $('#video-error'), cameraAccessMessage(error, 'video', navigator.userAgent));
  }
}

function stopRecording() {
  const active = state.recorder;
  const recorder = active?.mediaRecorder;
  if (!recorder || recorder.state === 'inactive' || active.stoppedAt != null) return;
  if ($('#stop-recording').disabled) return;
  active.stoppedAt = Date.now();
  if (active.pauseStartedAt != null) {
    active.pausedMs += Math.max(0, active.stoppedAt - active.pauseStartedAt);
    active.pauseStartedAt = null;
  }
  $('#video-recording-status').textContent = 'Stopping recording.';
  recorder.stop();
}

function acceptVideo() {
  if (!state.videoFile || !state.videoMetadata || $('#use-video').disabled) return;
  state.videoAccepted = true;
  clearFieldError($('#video-input'), $('#video-error'));
  wizardStatus('Video accepted. Review the six permissions before anything is uploaded.');
  setStep(3);
}

function retakeVideo() {
  if (state.videoFile && !window.confirm('Discard this unsaved video and record or choose another one?')) return;
  cleanupCapture({ invalidate: true });
  revokeObjectUrl('videoUrl');
  state.videoFile = null;
  state.videoMetadata = null;
  state.videoAccepted = false;
  $('#video-input').value = '';
  $('#video-capture-input').value = '';
  resetVideoPresentation();
  clearConsentChecks('Record or choose the replacement video.');
  $('#record-button').focus();
}

function resetPhotoCameraUi() {
  const live = $('#photo-live');
  if (live) {
    live.pause?.();
    live.srcObject = null;
    live.hidden = true;
    live.onloadedmetadata = null;
  }
  const canvas = $('#photo-canvas');
  if (canvas) canvas.hidden = true;
  const panel = $('#photo-camera');
  if (panel) panel.hidden = true;
  for (const id of ['#photo-shutter', '#photo-retake', '#photo-use']) {
    const button = $(id);
    if (!button) continue;
    button.hidden = id !== '#photo-shutter';
    button.disabled = false;
  }
  const shutter = $('#photo-shutter');
  if (shutter) shutter.disabled = true;
  const drop = $('#photo-drop');
  const row = $('#photo-capture-row');
  if (drop) drop.hidden = false;
  if (row) row.hidden = false;
  const status = $('#photo-camera-status');
  if (status) status.textContent = '';
}

function releasePhotoStream() {
  const stream = state.photoCamera?.stream;
  state.photoCamera = null;
  for (const track of stream?.getTracks?.() || []) {
    try { track.stop(); } catch { /* the track may already be ended */ }
  }
}

function stopPhotoCamera() {
  state.photoCaptureToken += 1;
  state.photoFrozenFrame = null;
  releasePhotoStream();
  resetPhotoCameraUi();
}

function showPhotoCameraError(error) {
  const button = $('#photo-capture-button');
  if (button) button.disabled = false;
  showFieldError($('#photo-input'), $('#photo-error'), cameraAccessMessage(error, 'photo'));
}

function canvasToJpegBlob(canvas, quality) {
  return new Promise((resolve, reject) => {
    if (typeof canvas.toBlob !== 'function') {
      reject(new Error('This browser could not save the photo. Choose a portrait instead.'));
      return;
    }
    canvas.toBlob(blob => {
      if (!blob) reject(new Error('The photo could not be saved. Try again.'));
      else resolve(blob);
    }, 'image/jpeg', quality);
  });
}

function renderSnapshot(source, layout) {
  const canvas = document.createElement('canvas');
  canvas.width = layout.canvasWidth;
  canvas.height = layout.canvasHeight;
  const context = canvas.getContext('2d', { alpha: false });
  context.fillStyle = '#111111';
  context.fillRect(0, 0, canvas.width, canvas.height);
  context.drawImage(source, layout.offsetX, layout.offsetY, layout.drawWidth, layout.drawHeight);
  return canvas;
}

function paintPhotoPreview(frozen) {
  const canvas = $('#photo-canvas');
  if (!canvas) return;
  canvas.width = frozen.width;
  canvas.height = frozen.height;
  canvas.getContext('2d', { alpha: false }).drawImage(frozen, 0, 0);
  canvas.hidden = false;
}

function photoEncodeError(reason) {
  if (reason === 'too-small') return PHOTO_TOO_SMALL_MESSAGE;
  if (reason === 'unreadable-frame') return 'The selected photo could not be read.';
  return 'The photo must be 3 MB or smaller.';
}

async function fileFromFrozenFrame(frozen) {
  let chosenBlob = null;
  const encoded = await selectSnapshotEncoding({
    sourceWidth: frozen.width,
    sourceHeight: frozen.height,
    measure: async candidate => {
      const blob = await canvasToJpegBlob(renderSnapshot(frozen, candidate), candidate.quality);
      if (blob.size > 0 && blob.size <= PHOTO_CAPTURE_LIMITS.maxBytes && !chosenBlob) chosenBlob = blob;
      return blob.size;
    },
  });
  if (!encoded.ok || !chosenBlob) throw new Error(photoEncodeError(encoded.reason));
  return new File([chosenBlob], 'portrait.jpg', { type: 'image/jpeg', lastModified: Date.now() });
}

function setPhotoCameraActions(mode) {
  $('#photo-shutter').hidden = mode !== 'live';
  $('#photo-retake').hidden = mode !== 'review';
  $('#photo-use').hidden = mode !== 'review';
}

function nativePhotoCapturePreferred() {
  let coarsePointer = null;
  if (typeof window.matchMedia === 'function') coarsePointer = window.matchMedia('(pointer: coarse)').matches;
  const data = navigator.userAgentData;
  const mobileUserAgentData = data && typeof data.mobile === 'boolean' ? data.mobile : null;
  return prefersNativePhotoCapture({ coarsePointer, mobileUserAgentData, userAgent: navigator.userAgent || '' });
}

async function startPhotoCapture() {
  clearFieldError($('#photo-input'), $('#photo-error'));
  clearFieldError($('#photo-capture-button'), $('#photo-error'));
  if (nativePhotoCapturePreferred() || !navigator.mediaDevices?.getUserMedia) {
    $('#photo-capture-input').click();
    return;
  }
  releasePhotoStream();
  const requestToken = ++state.photoCaptureToken;
  state.photoFrozenFrame = null;
  const button = $('#photo-capture-button');
  button.disabled = true;
  $('#photo-camera-status').textContent = 'Requesting camera access.';
  const attempts = portraitCameraConstraintAttempts();
  let stream = null;
  let lastError = null;
  for (const constraints of attempts) {
    try {
      stream = await navigator.mediaDevices.getUserMedia(constraints);
      break;
    } catch (error) {
      lastError = error;
      const name = String(error?.name || '');
      if (name !== 'OverconstrainedError') break;
    }
  }
  if (requestToken !== state.photoCaptureToken || !$('#wizard').open || state.step !== 1) {
    stream?.getTracks?.().forEach(track => { try { track.stop(); } catch { /* already ended */ } });
    button.disabled = false;
    return;
  }
  if (!stream) {
    button.disabled = false;
    showPhotoCameraError(lastError);
    return;
  }
  state.photoCamera = { stream, token: requestToken };
  const live = $('#photo-live');
  live.muted = true;
  live.srcObject = stream;
  live.hidden = false;
  $('#photo-canvas').hidden = true;
  $('#photo-camera').hidden = false;
  $('#photo-drop').hidden = true;
  $('#photo-capture-row').hidden = true;
  setPhotoCameraActions('live');
  $('#photo-shutter').disabled = true;
  const enableShutter = () => {
    if (requestToken !== state.photoCaptureToken) return;
    $('#photo-shutter').disabled = !(live.videoWidth >= 2 && live.videoHeight >= 2);
  };
  live.onloadedmetadata = enableShutter;
  $('#photo-camera-status').textContent = 'Camera preview started.';
  await live.play().catch(() => {});
  enableShutter();
  button.disabled = false;
  $('#photo-shutter').focus();
}

function capturePhotoFrame() {
  const live = $('#photo-live');
  const crop = portraitCropLayout(live?.videoWidth, live?.videoHeight);
  if (!crop.ok) {
    showFieldError($('#photo-shutter'), $('#photo-error'), crop.reason === 'too-small' ? PHOTO_TOO_SMALL_MESSAGE : 'The camera frame could not be read. Try again.');
    return;
  }
  const frozen = document.createElement('canvas');
  frozen.width = crop.canvasWidth;
  frozen.height = crop.canvasHeight;
  frozen.getContext('2d', { alpha: false }).drawImage(
    live,
    crop.sourceX,
    crop.sourceY,
    crop.sourceSize,
    crop.sourceSize,
    0,
    0,
    crop.canvasWidth,
    crop.canvasHeight,
  );
  state.photoFrozenFrame = frozen;
  paintPhotoPreview(frozen);
  live.hidden = true;
  setPhotoCameraActions('review');
  $('#photo-camera-status').textContent = 'Photo captured. Use this photo or retake it.';
  $('#photo-use').focus();
}

function retakePhotoFrame() {
  state.photoFrozenFrame = null;
  $('#photo-canvas').hidden = true;
  const live = $('#photo-live');
  live.hidden = false;
  setPhotoCameraActions('live');
  $('#photo-shutter').disabled = !(live.videoWidth >= 2 && live.videoHeight >= 2);
  $('#photo-camera-status').textContent = 'Camera preview started.';
  $('#photo-shutter').focus();
}

async function useCapturedPhoto() {
  const frozen = state.photoFrozenFrame;
  if (!frozen) return;
  const button = $('#photo-use');
  button.disabled = true;
  try {
    const file = await fileFromFrozenFrame(frozen);
    const saved = await handlePhotoFile(file, button);
    if (saved) stopPhotoCamera();
  } catch (error) {
    showFieldError(button, $('#photo-error'), `${error.message} Your previous valid photo was kept.`);
  } finally {
    if (button.isConnected) button.disabled = false;
  }
}

async function orientedPhotoSource(file) {
  if (typeof createImageBitmap === 'function') {
    try { return { source: await createImageBitmap(file, { imageOrientation: 'from-image' }), release() {} }; }
    catch {
      try { return { source: await createImageBitmap(file), release() {} }; }
      catch { /* use the image element fallback */ }
    }
  }
  const url = URL.createObjectURL(file);
  const image = new Image();
  try {
    await new Promise((resolve, reject) => {
      image.onload = () => resolve();
      image.onerror = () => reject(new Error('The selected photo could not be read.'));
      image.src = url;
    });
  } catch (error) {
    URL.revokeObjectURL(url);
    throw error;
  }
  return { source: image, release() { URL.revokeObjectURL(url); } };
}

function sourcePixelSize(source) {
  return {
    width: source.videoWidth || source.width || source.naturalWidth || 0,
    height: source.videoHeight || source.height || source.naturalHeight || 0,
  };
}

async function downscalePortraitFile(file) {
  if (!['image/jpeg', 'image/png'].includes(file?.type)) throw new Error('Choose a supported photo file.');
  if (!file.size) throw new Error('The photo file is empty.');
  const oriented = await orientedPhotoSource(file);
  try {
    const { width, height } = sourcePixelSize(oriented.source);
    let chosenBlob = null;
    const encoded = await planPhotoDownscale({
      sourceWidth: width,
      sourceHeight: height,
      measure: async candidate => {
        const blob = await canvasToJpegBlob(renderSnapshot(oriented.source, candidate), candidate.quality);
        if (blob.size > 0 && blob.size <= PHOTO_CAPTURE_LIMITS.maxBytes && !chosenBlob) chosenBlob = blob;
        return blob.size;
      },
    });
    if (!encoded.ok || !chosenBlob) throw new Error(photoEncodeError(encoded.reason));
    const base = String(file.name || 'portrait').replace(/\.[^.]+$/, '') || 'portrait';
    return new File([chosenBlob], `${base}.jpg`, { type: 'image/jpeg', lastModified: Date.now() });
  } finally {
    oriented.source.close?.();
    oriented.release();
  }
}

async function handlePhotoFile(file, control = $('#photo-input')) {
  clearFieldError(control, $('#photo-error'));
  if (!file) return null;
  const requestToken = ++state.photoPrepareToken;
  const nextButton = $('#next-button');
  nextButton.disabled = true;
  try {
    wizardStatus('Preparing your photo.');
    const prepared = await downscalePortraitFile(file);
    if (requestToken !== state.photoPrepareToken) return null;
    validPhotoFile(prepared);
    state.photoFile = prepared;
    state.photoAssetId = null;
    revokeObjectUrl('photoUrl');
    state.photoUrl = URL.createObjectURL(prepared);
    setLocalPreviewSource($('#photo-preview'), state.photoUrl);
    $('#photo-preview').hidden = false;
    $('#photo-prompt').hidden = true;
    clearConsentChecks();
    notice('');
    wizardStatus(`${prepared.name} selected.`);
    return prepared;
  } catch (error) {
    if (requestToken !== state.photoPrepareToken) return null;
    if ('value' in control) control.value = '';
    showFieldError(control, $('#photo-error'), `${error.message} Your previous valid photo was kept.`);
    return null;
  } finally {
    if (requestToken === state.photoPrepareToken) nextButton.disabled = state.submitting || Boolean(state.uncertainCommit);
  }
}

async function init() {
  $('#loading-state').hidden = false;
  $('#signed-out').hidden = true;
  $('#load-error').hidden = true;
  $('#studio').hidden = true;
  updateSessionLabels('Checking session...');
  try {
    const session = await api('/api/video-os-lite/session');
    const signedOutReason = signedOutNotice(session);
    if (session.signedIn === false) {
      updateSessionLabels('Signed out');
      $('#signed-out').hidden = false;
      const reason = $('#signed-out-reason');
      reason.textContent = signedOutReason;
      reason.hidden = !signedOutReason;
      return;
    }
    state.accountId = session.account?.accountId || session.accountId || null;
    updateSessionLabels(session.email || session.account?.name || 'Private account');
    await Promise.all([loadIdentities(), loadEnrollments()]);
    $('#studio').hidden = false;
  } catch (error) {
    if (error.status === 401) {
      updateSessionLabels('Signed out');
      $('#signed-out').hidden = false;
    } else {
      updateSessionLabels('Unavailable');
      $('#load-error').hidden = false;
      notice(error.message, 'error');
    }
  } finally { $('#loading-state').hidden = true; }
}

$('#create-button').addEventListener('click', openWizard);
$('#empty-create-button').addEventListener('click', openWizard);
$('#resume-enrollment').addEventListener('click', openEnrollmentResume);
$('#revoke-enrollment').addEventListener('click', revokeActiveEnrollment);
$('#close-wizard').addEventListener('click', () => closeWizard());
$('#next-button').addEventListener('click', next);
$('#back-button').addEventListener('click', () => setStep(Math.max(1, state.step - 1)));
$('#check-my-identities').addEventListener('click', checkEnrollment);
$('#commit-retry-anyway').addEventListener('click', retryCommitSameRequest);
$('#resume-polling').addEventListener('click', resumeIdentityPolling);
async function retryUpload() {
  const pending = state.pendingUpload;
  if (!pending?.enrollment || !pending.instruction || !state.videoFile) return;
  $('#retry-upload').disabled = true;
  try {
    await uploadAndReconcile(pending.enrollment, pending.instruction);
    await advanceEnrollment(state.activeEnrollment || pending.enrollment);
  } catch (error) {
    wizardStatus(error.message, 'error');
    notice(error.message, 'error', 'wizard');
  } finally {
    $('#retry-upload').disabled = false;
  }
}

$('#retry-enrollment').addEventListener('click', retryEnrollment);
$('#cancel-upload').addEventListener('click', () => state.uploadController?.abort());
$('#retry-upload').addEventListener('click', () => { void retryUpload(); });
$('#check-enrollment').addEventListener('click', checkActiveEnrollment);
$('#cancel-enrollment-setup').addEventListener('click', cancelEnrollmentSetup);
$('#restart-enrollment').addEventListener('click', () => { void restartEnrollment(); });
$('#ready-create-provider').addEventListener('click', () => {
  if (!state.activeIdentityId) return notice('Reload this identity before starting provider creation.', 'error');
  void submitIdentity(state.activeIdentityId);
});
$('#ready-done').addEventListener('click', () => closeWizard(true));
$('#photo-input').addEventListener('change', event => { void handlePhotoFile(event.target.files[0] || null, event.target); });
$('#photo-capture-input').addEventListener('change', event => { void handlePhotoFile(event.target.files[0] || null, event.target); });
$('#photo-capture-button').addEventListener('click', () => { void startPhotoCapture(); });
$('#photo-shutter').addEventListener('click', capturePhotoFrame);
$('#photo-retake').addEventListener('click', retakePhotoFrame);
$('#photo-use').addEventListener('click', () => { void useCapturedPhoto(); });
$('#photo-camera-cancel').addEventListener('click', () => {
  stopPhotoCamera();
  $('#photo-capture-button').focus();
});
$('#video-input').addEventListener('change', event => handleVideoFile(event.target.files[0] || null, event.target));
$('#video-capture-input').addEventListener('change', event => handleVideoFile(event.target.files[0] || null, event.target));
$('#use-video').addEventListener('click', acceptVideo);
$('#retake-video').addEventListener('click', retakeVideo);
$('#identity-name').addEventListener('input', () => { if ($('#identity-name').value.trim()) clearFieldError($('#identity-name'), $('#identity-name-error')); });
for (const input of consentInputs()) input.addEventListener('change', () => {
  input.removeAttribute('aria-invalid');
  const currentHash = state.activeEnrollment?.sourceVideo?.sha256 || null;
  if (currentHash) state.consentSourceHash = state.consentSourceHash || currentHash;
  else state.consentSourceSignature = state.consentSourceSignature || videoSignature();
  if (consentInputs().every(item => item.checked)) clearConsentError();
});
$('#record-button').addEventListener('click', startRecording);
$('#pause-script').addEventListener('click', toggleScriptPause);
$('#teleprompter').addEventListener('click', jumpScriptLine);
$('#teleprompter-script').addEventListener('keydown', jumpScriptLine);
window.matchMedia?.('(prefers-reduced-motion: reduce)').addEventListener?.('change', () => renderTeleprompter());
$('#stop-recording').addEventListener('click', stopRecording);
$('#retry-load').addEventListener('click', () => { notice(''); void init(); });

const wizard = $('#wizard');
wizard.addEventListener('keydown', event => trapFocus(event, wizard));
wizard.addEventListener('cancel', event => { event.preventDefault(); closeWizard(); });
wizard.addEventListener('close', () => {
  resetWizard();
  const opener = state.wizardOpener;
  state.wizardOpener = null;
  if (opener?.isConnected) opener.focus();
});

const menu = $('#mobile-menu');
$('#open-menu').addEventListener('click', () => {
  state.menuOpener = document.activeElement;
  $('#open-menu').setAttribute('aria-expanded', 'true');
  menu.showModal();
  requestAnimationFrame(() => menu.querySelector('a')?.focus());
});
$('#close-menu').addEventListener('click', () => menu.close());
menu.addEventListener('keydown', event => trapFocus(event, menu));
menu.addEventListener('cancel', event => { event.preventDefault(); menu.close(); });
menu.addEventListener('close', () => {
  $('#open-menu').setAttribute('aria-expanded', 'false');
  const opener = state.menuOpener;
  state.menuOpener = null;
  if (opener?.isConnected) opener.focus();
});
menu.querySelectorAll('a').forEach(link => link.addEventListener('click', () => menu.close()));

for (const [selector, label] of [
  ['#ready-photo-preview', 'The saved appearance photo'],
  ['#ready-video-preview', 'The saved phone video'],
  ['#ready-extracted-voice-preview', 'The extracted voice sample'],
]) {
  $(selector).addEventListener('error', () => {
    const status = $('#ready-media-preview-status');
    status.textContent = label + ' could not be loaded. Try again or reload this page.';
    status.hidden = false;
  });
}

$('#ready-use-link').addEventListener('click', event => { if ($('#ready-use-link').getAttribute('aria-disabled') === 'true') event.preventDefault(); });
document.addEventListener('visibilitychange', () => { if (document.hidden) cleanupCapture({ invalidate: true }); });
window.addEventListener('beforeunload', () => {
  cleanupCapture({ invalidate: true });
  state.uploadController?.abort();
  stopEnrollmentPolling();
  stopIdentityPolling();
});
window.addEventListener('pagehide', () => cleanupCapture({ invalidate: true }));

void init();
