const VAULT_MANAGE = 8n;
const GRANT_MANAGE = 32n;

export const hasVaultManagePermission = (accessToken: string | null): boolean => hasPermission(accessToken, VAULT_MANAGE);
export const hasGrantManagePermission = (accessToken: string | null): boolean => hasPermission(accessToken, GRANT_MANAGE);

// Presentation filter only: the backend authorizes permissions and membership on every write.
function hasPermission(accessToken: string | null, permission: bigint): boolean {
  if (!accessToken) return false;
  try {
    const payload = accessToken.split('.')[1];
    if (!payload) return false;
    const decoded: unknown = JSON.parse(atob(payload.replace(/-/g, '+').replace(/_/g, '/')));
    if (decoded === null || typeof decoded !== 'object') return false;
    const permissions = (decoded as Record<string, unknown>).permissions;
    if (typeof permissions === 'number' && Number.isSafeInteger(permissions) && permissions >= 0) {
      return (BigInt(permissions) & permission) !== 0n;
    }
    return typeof permissions === 'string' && /^[0-9]{1,20}$/.test(permissions)
      && (BigInt(permissions) & permission) !== 0n;
  } catch { return false; }
}
