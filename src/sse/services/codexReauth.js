export const CODEX_REAUTH_MESSAGE = "Codex connection requires sign-in again.";

export function isCodexAccessBlocked(credentials, now = Date.now()) {
  return credentials.codexReauthRequired === true && (
    credentials.codexAccessRejected === true ||
    !credentials.accessToken ||
    !(Date.parse(credentials.expiresAt || credentials.tokenExpiresAt) > now)
  );
}
