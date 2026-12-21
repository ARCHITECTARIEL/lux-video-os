import { parseAccountIdList } from './identity-account-allowlist.js';

export const LUXIFY_ACCOUNT_PIN_ENV = 'VIDEO_OS_LUXIFY_ACCOUNT_ID';
export const LUXIFY_ADDITIONAL_ACCOUNTS_ENV = 'VIDEO_OS_LUXIFY_ADDITIONAL_ACCOUNT_IDS';

export function isLuxifyAccountAllowed(accountId, env = process.env) {
  const ownerAccountId = String(env[LUXIFY_ACCOUNT_PIN_ENV] || '').trim();
  if (!ownerAccountId || typeof accountId !== 'string' || !accountId) return false;
  return accountId === ownerAccountId || parseAccountIdList(env[LUXIFY_ADDITIONAL_ACCOUNTS_ENV]).includes(accountId);
}
