import { browserOriginAllowed, protectedStagingOrigin } from './vercel-staging-origin.js';

export const LUXIFY_APPLICATION_PROJECT_ID = 'prj_jZYuVgIAk1cwx8MRKE5kGNxn4ItW';
export const LUXIFY_LIVE_FRESH_BINDING_ENV = 'VIDEO_OS_LUXIFY_LIVE_FRESH_BINDING';

function canonicalHttpsOrigin(env) {
  const value = env?.VIDEO_OS_PUBLIC_ORIGIN;
  if (!URL.canParse(value)) return null;
  const origin = new URL(value);
  return origin.protocol === 'https:' && origin.origin === value ? origin : null;
}

export function protectedLuxifyStagingOrigin(env) {
  if (env?.VIDEO_OS_STAGING_LUXIFY_ORIGIN !== 'true') return null;
  const canonical = canonicalHttpsOrigin(env);
  return canonical ? protectedStagingOrigin(canonical.origin, env) : null;
}

export function canonicalLuxifyLiveOrigin(env) {
  if (env?.VERCEL_ENV !== 'production' || env.VERCEL_PROJECT_ID !== LUXIFY_APPLICATION_PROJECT_ID
    || env.VIDEO_OS_STAGING_LUXIFY_ORIGIN === 'true' || env.VIDEO_OS_STAGING_LUXIFY_FRESH_BINDING === 'true') return null;
  return canonicalHttpsOrigin(env);
}

export function luxifyBrowserOriginAllowed(headers = {}, env, { allowMissingOrigin = false } = {}) {
  if (env[LUXIFY_LIVE_FRESH_BINDING_ENV] === 'true') {
    const canonical = canonicalLuxifyLiveOrigin(env);
    if (!canonical || String(headers.host || '').toLowerCase() !== canonical.host) return false;
  }
  return browserOriginAllowed(headers, env, { staged: env.VIDEO_OS_STAGING_LUXIFY_ORIGIN === 'true', allowMissingOrigin });
}
