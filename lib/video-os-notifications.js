// Best-effort "your video is ready" email, sent once per job from the shared
// finalizeReadyJob completion point (db/repositories.js). Reuses the same
// Resend HTTP call shape as sendMagicEmail (lib/video-os-account.js) so both
// email paths share one provider-configuration story.

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
}

export function assertProviderConsentInvitationEmailConfigured(env = process.env) {
  if (!String(env.RESEND_API_KEY || '').trim() || !String(env.AUTH_FROM_EMAIL || '').trim()) {
    throw Object.assign(new Error('Presenter invitation email is not configured.'), { statusCode: 503, failureCategory: 'CONFIG_MISSING' });
  }
}

export async function sendProviderConsentInvitationEmail({ email, url }, { env = process.env, fetchImpl = fetch } = {}) {
  assertProviderConsentInvitationEmailConfigured(env);
  let invitation;
  try { invitation = new URL(url); } catch { throw Object.assign(new Error('Presenter invitation link is invalid.'), { statusCode: 400 }); }
  if (invitation.protocol !== 'https:' || invitation.username || invitation.password || invitation.pathname !== '/provider-consent' || invitation.search || !new URLSearchParams(invitation.hash.slice(1)).has('invite')) {
    throw Object.assign(new Error('Presenter invitation link is invalid.'), { statusCode: 400 });
  }
  const target = String(email || '').trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(target)) throw Object.assign(new Error('Presenter email is invalid.'), { statusCode: 400 });
  try {
    const response = await fetchImpl('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${String(env.RESEND_API_KEY).trim()}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        from: String(env.AUTH_FROM_EMAIL).trim(),
        to: [target],
        subject: 'Your LUX Video OS presenter consent invitation',
        html: `<p>You were invited to review presenter consent for LUX Video OS.</p><p><a href="${escapeHtml(invitation.href)}">Review your private invitation</a></p><p>Sign in with this email. The link expires in 15 minutes. You can decline; no presenter is enabled by opening this message.</p>`,
        text: `You were invited to review presenter consent for LUX Video OS. Sign in with this email, then open your private link: ${invitation.href}\n\nThe link expires in 15 minutes. You can decline; no presenter is enabled by opening this message.`,
      }),
      signal: AbortSignal.timeout(10_000),
    });
    await response.text();
    if (!response.ok) throw new Error('Email provider rejected invitation.');
  } catch {
    throw Object.assign(new Error('Presenter invitation email was not confirmed.'), { statusCode: 502, failureCategory: 'EMAIL_DELIVERY_UNVERIFIED' });
  }
  return { sent: true };
}

export async function sendRenderReadyEmail({ email, jobTitle, appUrl }) {
  const key = String(process.env.RESEND_API_KEY || '').trim();
  const from = String(process.env.AUTH_FROM_EMAIL || '').trim();
  if (!key || !from) throw Object.assign(new Error('Render-ready email is not configured. Add RESEND_API_KEY and AUTH_FROM_EMAIL.'), { statusCode: 501 });
  const title = String(jobTitle || 'Your video').trim().slice(0, 200) || 'Your video';
  const response = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      from,
      to: [email],
      subject: `${title} is ready to watch`,
      html: `<p>"${escapeHtml(title)}" has finished rendering.</p><p><a href="${appUrl}">Sign in to Video OS Lite</a> to watch or download it.</p>`,
      text: `"${title}" has finished rendering.\n\nSign in to watch or download it: ${appUrl}`,
    }),
  });
  const text = await response.text();
  if (!response.ok) {
    let providerCode = 'resend_rejected';
    try { providerCode = JSON.parse(text)?.name || JSON.parse(text)?.code || providerCode; } catch {}
    throw Object.assign(new Error('The email provider rejected the render-ready message.'), {
      statusCode: 502,
      providerStatus: response.status,
      providerCode: String(providerCode).slice(0, 80),
    });
  }
  return text ? JSON.parse(text) : { ok: true };
}

// Ops-facing counterpart to sendRenderReadyEmail: a watchdog sweep summary,
// sent to whoever's watching the render pipeline rather than a customer.
// Same Resend call shape, gated by its own recipient env var (WATCHDOG_ALERT_EMAIL)
// on top of the shared RESEND_API_KEY/AUTH_FROM_EMAIL provider config, so
// operators who haven't opted in don't get emails just because Resend happens
// to be configured for customer mail.
export async function sendWatchdogAlertEmail({ subject, html, text: bodyText }) {
  const key = String(process.env.RESEND_API_KEY || '').trim();
  const from = String(process.env.AUTH_FROM_EMAIL || '').trim();
  const to = String(process.env.WATCHDOG_ALERT_EMAIL || '').trim();
  if (!key || !from || !to) throw Object.assign(new Error('Watchdog alert email is not configured. Add RESEND_API_KEY, AUTH_FROM_EMAIL, and WATCHDOG_ALERT_EMAIL.'), { statusCode: 501 });
  const response = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ from, to: [to], subject, html, text: bodyText }),
  });
  const responseText = await response.text();
  if (!response.ok) {
    let providerCode = 'resend_rejected';
    try { providerCode = JSON.parse(responseText)?.name || JSON.parse(responseText)?.code || providerCode; } catch {}
    throw Object.assign(new Error('The email provider rejected the watchdog alert message.'), {
      statusCode: 502,
      providerStatus: response.status,
      providerCode: String(providerCode).slice(0, 80),
    });
  }
  return responseText ? JSON.parse(responseText) : { ok: true };
}

// Customer-initiated "report a problem" notification -- the counterpart to
// sendRenderReadyEmail (app -> customer) in the other direction (customer ->
// team). Same Resend call shape, gated by its own recipient env var
// (VIDEO_OS_SUPPORT_EMAIL) on top of the shared RESEND_API_KEY/AUTH_FROM_EMAIL
// provider config, same as sendWatchdogAlertEmail's WATCHDOG_ALERT_EMAIL --
// the actual guarantee that someone sees a report is the ops_events row this
// is always logged alongside (routes/video-os-lite/support.js); this email is
// a best-effort real-time layer on top, inert until a destination is chosen.
export async function sendSupportReportEmail({ accountId, correlationId, jobId, jobStatus, jobProvider, message }) {
  const key = String(process.env.RESEND_API_KEY || '').trim();
  const from = String(process.env.AUTH_FROM_EMAIL || '').trim();
  const to = String(process.env.VIDEO_OS_SUPPORT_EMAIL || '').trim();
  if (!key || !from || !to) throw Object.assign(new Error('Support report email is not configured. Add RESEND_API_KEY, AUTH_FROM_EMAIL, and VIDEO_OS_SUPPORT_EMAIL.'), { statusCode: 501 });
  const lines = [
    `Account: ${accountId}`,
    `Correlation ID: ${correlationId}`,
    jobId ? `Job: ${jobId} (${jobStatus || 'unknown status'}, ${jobProvider || 'unknown provider'})` : 'Job: not specified',
  ];
  const safeMessage = String(message || '').slice(0, 2000);
  const response = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      from,
      to: [to],
      subject: `LUX Video OS problem report${jobId ? ` (job ${jobId})` : ''}`,
      html: `<p>${lines.map(escapeHtml).join('<br>')}</p><hr><p>${escapeHtml(safeMessage)}</p>`,
      text: `${lines.join('\n')}\n\n${safeMessage}`,
    }),
  });
  const responseText = await response.text();
  if (!response.ok) {
    let providerCode = 'resend_rejected';
    try { providerCode = JSON.parse(responseText)?.name || JSON.parse(responseText)?.code || providerCode; } catch {}
    throw Object.assign(new Error('The email provider rejected the support report message.'), {
      statusCode: 502,
      providerStatus: response.status,
      providerCode: String(providerCode).slice(0, 80),
    });
  }
  return responseText ? JSON.parse(responseText) : { ok: true };
}

// Optional second channel for the same watchdog summary. Inactive (throws a
// 501, same shape as the email/Google-sign-in "not configured" gates above)
// until WATCHDOG_SLACK_WEBHOOK_URL is set to a real Slack incoming-webhook URL.
export async function postWatchdogAlertSlack({ text: bodyText }) {
  const webhookUrl = String(process.env.WATCHDOG_SLACK_WEBHOOK_URL || '').trim();
  if (!webhookUrl) throw Object.assign(new Error('Watchdog Slack alert is not configured. Add WATCHDOG_SLACK_WEBHOOK_URL.'), { statusCode: 501 });
  const response = await fetch(webhookUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text: bodyText }),
  });
  const responseText = await response.text();
  if (!response.ok) {
    throw Object.assign(new Error('Slack rejected the watchdog alert message.'), { statusCode: 502, providerStatus: response.status });
  }
  return { ok: true, response: responseText };
}

// CORE-CONSENT-OBO-FIX (H1b): the subject's single-use confirmation link for
// an operator-recorded LUXIFY consent. Same Resend call shape and config as
// the presenter invitation; tests inject a stub so no email is sent.
export const LUXIFY_CONSENT_CONFIRMATION_PATH = '/luxify-consent';

export function assertLuxifyConsentConfirmationEmailConfigured(env = process.env) {
  if (!String(env.RESEND_API_KEY || '').trim() || !String(env.AUTH_FROM_EMAIL || '').trim()) {
    throw Object.assign(new Error('Consent confirmation email is not configured.'), { statusCode: 503, failureCategory: 'CONFIG_MISSING', code: 'luxify_confirmation_email_unavailable' });
  }
}

export async function sendLuxifyConsentConfirmationEmail({ email, url, expiresAt }, { env = process.env, fetchImpl = fetch } = {}) {
  assertLuxifyConsentConfirmationEmailConfigured(env);
  let link;
  try { link = new URL(url); } catch { throw Object.assign(new Error('Consent confirmation link is invalid.'), { statusCode: 400 }); }
  if (link.protocol !== 'https:' || link.username || link.password || link.pathname !== LUXIFY_CONSENT_CONFIRMATION_PATH || link.search
    || !new URLSearchParams(link.hash.slice(1)).has('confirm')) {
    throw Object.assign(new Error('Consent confirmation link is invalid.'), { statusCode: 400 });
  }
  const target = String(email || '').trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(target)) throw Object.assign(new Error('Subject email is invalid.'), { statusCode: 400 });
  const until = Number.isFinite(new Date(expiresAt).getTime()) ? new Date(expiresAt).toUTCString() : 'in 7 days';
  try {
    const response = await fetchImpl('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${String(env.RESEND_API_KEY).trim()}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        from: String(env.AUTH_FROM_EMAIL).trim(),
        to: [target],
        subject: 'Confirm your LUXIFY cinematic consent',
        html: `<p>A Lux team member recorded that you consented to LUXIFY cinematic generation of your likeness.</p><p>Nothing is enabled until you confirm. Sign in with this email, then open your private link:</p><p><a href="${escapeHtml(link.href)}">Review and confirm</a></p><p>The link can be used once and expires ${escapeHtml(until)}. If you did not consent, ignore this email or withdraw the consent from your account.</p>`,
        text: `A Lux team member recorded that you consented to LUXIFY cinematic generation of your likeness. Nothing is enabled until you confirm. Sign in with this email, then open your private link: ${link.href}\n\nThe link can be used once and expires ${until}. If you did not consent, ignore this email or withdraw the consent from your account.`,
      }),
      signal: AbortSignal.timeout(10_000),
    });
    await response.text();
    if (!response.ok) throw new Error('Email provider rejected confirmation.');
  } catch {
    throw Object.assign(new Error('Consent confirmation email was not confirmed.'), { statusCode: 502, failureCategory: 'EMAIL_DELIVERY_UNVERIFIED' });
  }
  return { sent: true };
}
