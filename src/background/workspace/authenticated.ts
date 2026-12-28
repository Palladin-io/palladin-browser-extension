import type { Protocol2SessionAccessor } from '../vault/protocol2/service';
import { VaultClientError } from '../vault/transport';
import { WorkspaceError, type WorkspaceOperation } from './service';

/** One Vault API read or write with the current token, repeated once after a refresh of an expired one. */
export async function authenticated<T>(
  session: Pick<Protocol2SessionAccessor, 'getAccessToken' | 'refreshAccessToken'>, operation: WorkspaceOperation, call: (token: string) => Promise<T>,
): Promise<T> {
  const attempt = async (token: string): Promise<T> => {
    const result = await call(token);
    operation.assertCurrent();
    return result;
  };
  let token = await session.getAccessToken();
  operation.assertCurrent();
  if (!token) throw new WorkspaceError('locked');
  try {
    return await attempt(token);
  } catch (error) {
    operation.assertCurrent();
    if (!(error instanceof VaultClientError) || error.code !== 'unauthorized') throw error;
    token = await session.refreshAccessToken();
    operation.assertCurrent();
    if (!token) throw new WorkspaceError('session');
    return attempt(token);
  }
}
