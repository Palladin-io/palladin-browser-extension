import type { ShareSaveFrameCommand, ShareSaveFrameResult } from '../../shared/messaging/share-save';
import type { SecretCaptureSource } from '../capture/secret-coordinator';
import type { ShareSaveCoordinator, ShareTarget } from './coordinator';

type Handoff = Pick<ShareSaveCoordinator, 'matches' | 'view' | 'cancel' | 'confirm'>;

/** Only the browser-authenticated top document that prepared the handoff may review it. */
export function shareTarget(source: SecretCaptureSource): ShareTarget | null {
  return source.frameId === 0 && source.browserDocumentId && source.topDocumentId === source.browserDocumentId
    ? { tabId: source.tabId, documentId: source.browserDocumentId, url: source.url } : null;
}

export function matchesShareFrame(handoff: Handoff, requestId: string, source: SecretCaptureSource): boolean {
  const target = shareTarget(source);
  return !!target && handoff.matches(requestId, target);
}

export async function dispatchShareFrame(handoff: Handoff, command: ShareSaveFrameCommand, source: SecretCaptureSource,
  requestId: string, authorized: () => Promise<boolean>): Promise<ShareSaveFrameResult> {
  const target = shareTarget(source);
  if (!target || !await authorized() || !handoff.matches(requestId, target)) return { status: 'stale' };
  if (command.type === 'get') {
    const review = await handoff.view(requestId, target);
    return review && await authorized() ? { status: 'share', review } : { status: 'stale' };
  }
  if (command.type === 'cancel') {
    handoff.cancel(requestId, target);
    return { status: 'dismissed' };
  }
  return { status: await handoff.confirm(requestId, target, command.vaultId, authorized) };
}
