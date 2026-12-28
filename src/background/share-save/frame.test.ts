import { describe, expect, it, vi } from 'vitest';
import { SHARE_SAVE_FRAME_CHANNEL } from '../../shared/messaging/share-save';
import type { SecretCaptureSource } from '../capture/secret-coordinator';
import { dispatchShareFrame, matchesShareFrame } from './frame';

const requestId = '33333333-3333-4333-8333-333333333333';
const vaultId = '22222222-2222-4222-8222-222222222222';
const source: SecretCaptureSource = { tabId: 7, frameId: 0, browserDocumentId: 'top', topDocumentId: 'top',
  documentId: 'isolated', url: 'https://stage.palladin.io/share/11111111-1111-4111-8111-111111111111' };
const target = { tabId: 7, documentId: 'top', url: source.url };
const review = { title: 'Nordlys Bank', entryType: 'passkey' as const, account: 'alice', vaults: [{ id: vaultId, name: 'Personal' }] };

function handoff() {
  return { matches: vi.fn(() => true), view: vi.fn(async () => review), cancel: vi.fn(),
    confirm: vi.fn(async (): Promise<'saved' | 'failed'> => 'saved') };
}
const command = <T extends object>(value: T) => ({ channel: SHARE_SAVE_FRAME_CHANNEL, ...value });

describe('share-save frame dispatch', () => {
  it('shows, saves and cancels only the handoff of the reviewing top document', async () => {
    const value = handoff();
    const authorized = vi.fn(async () => true);
    expect(await dispatchShareFrame(value, command({ type: 'get' as const }), source, requestId, authorized)).toEqual({ status: 'share', review });
    expect(await dispatchShareFrame(value, command({ type: 'save' as const, vaultId }), source, requestId, authorized)).toEqual({ status: 'saved' });
    expect(value.confirm).toHaveBeenCalledWith(requestId, target, vaultId, authorized);
    expect(await dispatchShareFrame(value, command({ type: 'cancel' as const }), source, requestId, authorized)).toEqual({ status: 'dismissed' });
    expect(value.cancel).toHaveBeenCalledWith(requestId, target);
  });

  it('refuses a child frame, a replaced top document, a lost authorization or another handoff', async () => {
    for (const [changed, allowed, matches] of [
      [{ ...source, frameId: 3 }, true, true], [{ ...source, topDocumentId: 'next' }, true, true],
      [source, false, true], [source, true, false],
    ] as const) {
      const value = handoff();
      value.matches.mockReturnValue(matches);
      expect(matchesShareFrame(value, requestId, changed)).toBe(matches && changed === source);
      expect(await dispatchShareFrame(value, command({ type: 'save' as const, vaultId }), changed, requestId, async () => allowed)).toEqual({ status: 'stale' });
      expect(await dispatchShareFrame(value, command({ type: 'cancel' as const }), changed, requestId, async () => allowed)).toEqual({ status: 'stale' });
      expect(value.confirm).not.toHaveBeenCalled();
      expect(value.cancel).not.toHaveBeenCalled();
    }
  });
});
