import { describe, expect, it, vi } from 'vitest';
import { ShareSaveCoordinator, type ShareSaveDeps, type ShareSource } from './coordinator';
import type { ShareSnapshot } from '../../shared/messaging/share-save';

const source: ShareSource = { tabId: 7, documentId: 'browser-document',
  url: 'https://stage.palladin.io/share/11111111-1111-4111-8111-111111111111',
  webOrigin: 'https://stage.palladin.io', apiUrl: 'https://api.stage.palladin.io' };
const snapshot: ShareSnapshot = { schema: 'palladin.entry-share.v1', title: 'Synthetic login',
  entryType: 'credential', fields: [
    { id: 'credential.username', label: '', type: 'text', value: '' },
    { id: 'credential.password', label: '', type: 'concealed', value: 'synthetic' },
  ] };
const vaultId = '22222222-2222-4222-8222-222222222222';

function setup(vaults: readonly { id: string; name: string }[] = [{ id: vaultId, name: 'Personal' }]) {
  const keys = {};
  const state = { now: 1_000, keys: keys as object | null, current: true, userId: 'member',
    apiUrl: source.apiUrl };
  const save = vi.fn(async (_snapshot: ShareSnapshot, _vaultId: string, assertCurrent: () => Promise<void>, _onRequest: () => void) => {
    await assertCurrent(); return true;
  });
  const onExpired = vi.fn();
  const deps: ShareSaveDeps = { now: () => state.now, keys: () => state.keys,
    userId: async () => state.userId, apiUrl: () => state.apiUrl,
    currentSource: async () => state.current, onExpired, vaults: async () => vaults,
    canManage: async () => true, save };
  return { coordinator: new ShareSaveCoordinator(deps), state, save, onExpired };
}

const requestId = '33333333-3333-4333-8333-333333333333';
const target = { tabId: source.tabId, documentId: source.documentId, url: source.url };

describe('extension-owned share confirmation', () => {
  it('saves only after an extension-owned confirmation to an existing destination Vault', async () => {
    const { coordinator, save } = setup();
    expect(await coordinator.prepare(source, snapshot, requestId)).toBe('pending');
    expect(await coordinator.view(requestId, target)).toEqual({ title: 'Synthetic login', entryType: 'credential',
      vaults: [{ id: vaultId, name: 'Personal' }] });
    expect(save).not.toHaveBeenCalled();
    expect(await coordinator.confirm(requestId, target, vaultId)).toBe('saved');
    expect(save).toHaveBeenCalledOnce();
    expect(await coordinator.view(requestId, target)).toBeNull();
  });

  it('shows the account of a login or passkey and nothing of a key', async () => {
    const { coordinator } = setup();
    const login = { ...snapshot, fields: snapshot.fields.map(field => field.id === 'credential.username' ? { ...field, value: ' alice ' } : field) };
    await coordinator.prepare(source, login, requestId);
    expect(await coordinator.view(requestId, target)).toMatchObject({ account: 'alice' });
    const keyRequest = '44444444-4444-4444-8444-444444444444';
    await coordinator.prepare(source, { ...snapshot, entryType: 'key', fields: [{ id: 'key.value', label: '', type: 'concealed', value: 'synthetic' }] }, keyRequest);
    expect(await coordinator.view(keyRequest, target)).not.toHaveProperty('account');
  });

  it('answers only the browser document and page request that prepared the handoff', async () => {
    const { coordinator, save } = setup();
    await coordinator.prepare(source, snapshot, requestId);
    const others = [{ ...target, tabId: 8 }, { ...target, documentId: 'other-document' }, { ...target, url: `${source.url}?x` }];
    for (const other of others) {
      expect(coordinator.matches(requestId, other)).toBe(false);
      expect(await coordinator.view(requestId, other)).toBeNull();
      expect(await coordinator.confirm(requestId, other, vaultId)).toBe('failed');
      coordinator.cancel(requestId, other);
    }
    expect(coordinator.matches('44444444-4444-4444-8444-444444444444', target)).toBe(false);
    expect(coordinator.matches(requestId, target)).toBe(true);
    expect(save).not.toHaveBeenCalled();
  });

  it('rejects a changed browser document, session, API, review authorization or expired handoff', async () => {
    const scenarios = [
      (state: ReturnType<typeof setup>['state']) => { state.current = false; },
      (state: ReturnType<typeof setup>['state']) => { state.keys = {}; },
      (state: ReturnType<typeof setup>['state']) => { state.apiUrl = 'https://api.palladin.io'; },
      (state: ReturnType<typeof setup>['state']) => { state.now += 120_001; },
    ];
    for (const change of scenarios) {
      const { coordinator, state, save } = setup();
      expect(await coordinator.prepare(source, snapshot, requestId)).toBe('pending');
      change(state);
      expect(await coordinator.confirm(requestId, target, vaultId)).toBe('failed');
      expect(save).not.toHaveBeenCalled();
    }
    const { coordinator, save } = setup();
    await coordinator.prepare(source, snapshot, requestId);
    expect(await coordinator.confirm(requestId, target, vaultId, async () => false)).toBe('failed');
    expect(save).toHaveBeenCalledOnce();
  });

  it('refuses to replace the Entry of an open review under the same page request', async () => {
    const { coordinator } = setup();
    await coordinator.prepare(source, snapshot, requestId);
    const swapped = { ...snapshot, title: 'Swapped' };
    expect(await coordinator.prepare(source, swapped, requestId)).toBe('unavailable');
    expect(await coordinator.view(requestId, target)).toMatchObject({ title: 'Synthetic login' });
  });

  it('refuses an overlapping prepare that reuses a request ID still being prepared', async () => {
    const { coordinator } = setup();
    const first = coordinator.prepare(source, snapshot, requestId);
    expect(await coordinator.prepare(source, { ...snapshot, title: 'Swapped' }, requestId)).toBe('unavailable');
    expect(await first).toBe('pending');
    expect(await coordinator.view(requestId, target)).toMatchObject({ title: 'Synthetic login' });
  });

  it('keeps the handoff for a retry when a local check refuses the save after authorization', async () => {
    const { coordinator, save } = setup();
    await coordinator.prepare(source, snapshot, requestId);
    save.mockImplementationOnce(async (_snapshot, _vaultId, assertCurrent) => { await assertCurrent(); throw new Error('key epoch changed'); });
    expect(await coordinator.confirm(requestId, target, vaultId)).toBe('failed');
    expect(await coordinator.reconcile(source, requestId)).toBe('pending');
    expect(await coordinator.confirm(requestId, target, vaultId)).toBe('saved');
  });

  it('leaves an interrupted create unresolved so neither a retry nor the page creates a second copy', async () => {
    const { coordinator, save } = setup();
    await coordinator.prepare(source, snapshot, requestId);
    save.mockImplementationOnce(async (_snapshot, _vaultId, assertCurrent, onRequest) => { await assertCurrent(); onRequest(); throw new Error('response lost'); });
    expect(await coordinator.confirm(requestId, target, vaultId)).toBe('failed');
    expect(await coordinator.reconcile(source, requestId)).toBe('unknown');
    expect(await coordinator.confirm(requestId, target, vaultId)).toBe('failed');
    expect(save).toHaveBeenCalledOnce();
  });

  it('ends a handoff as cancelled when its window closed during a save that then failed', async () => {
    const { coordinator, save } = setup();
    await coordinator.prepare(source, snapshot, requestId);
    let fail: ((error: Error) => void) | undefined;
    save.mockImplementationOnce(() => new Promise<boolean>((_resolve, reject) => { fail = reject; }));
    const confirming = coordinator.confirm(requestId, target, vaultId);
    await vi.waitFor(() => expect(save).toHaveBeenCalledOnce());
    coordinator.cancel(requestId, target);
    expect(await coordinator.reconcile(source, requestId)).toBe('pending');
    fail?.(new Error('frame gone'));
    expect(await confirming).toBe('failed');
    expect(await coordinator.reconcile(source, requestId)).toBe('cancelled');
    expect(await coordinator.view(requestId, target)).toBeNull();
  });

  it('still saves when the window closed during a save that succeeded', async () => {
    const { coordinator, save } = setup();
    await coordinator.prepare(source, snapshot, requestId);
    let finish: ((value: boolean) => void) | undefined;
    save.mockImplementationOnce(() => new Promise<boolean>(resolve => { finish = resolve; }));
    const confirming = coordinator.confirm(requestId, target, vaultId);
    await vi.waitFor(() => expect(save).toHaveBeenCalledOnce());
    coordinator.cancel(requestId, target);
    finish?.(true);
    expect(await confirming).toBe('saved');
    expect(await coordinator.reconcile(source, requestId)).toBe('saved');
  });

  it('keeps the handoff for a retry after a save refused before its create request', async () => {
    const { coordinator, save } = setup();
    await coordinator.prepare(source, snapshot, requestId);
    save.mockResolvedValueOnce(false);
    expect(await coordinator.confirm(requestId, target, vaultId)).toBe('failed');
    expect(await coordinator.reconcile(source, requestId)).toBe('pending');
    expect(await coordinator.confirm(requestId, target, vaultId)).toBe('saved');
    expect(save).toHaveBeenCalledTimes(2);
  });

  it('clears pending plaintext on cancel and tab navigation', async () => {
    const { coordinator } = setup();
    await coordinator.prepare(source, snapshot, requestId);
    coordinator.cancel(requestId, target);
    expect(await coordinator.view(requestId, target)).toBeNull();
    await coordinator.prepare(source, snapshot, requestId);
    expect(coordinator.clearTab(source.tabId)).toBe(true);
    expect(await coordinator.view(requestId, target)).toBeNull();
  });
  it('reconciles only the same browser document and handoff after cancellation or save', async () => {
    const { coordinator } = setup();
    const cancelledId = '11111111-1111-4111-8111-111111111112';
    await coordinator.prepare(source, snapshot, cancelledId);
    expect(await coordinator.reconcile(source, cancelledId)).toBe('pending');
    coordinator.cancel(cancelledId, target);
    expect(await coordinator.reconcile(source, cancelledId)).toBe('cancelled');
    expect(await coordinator.reconcile(source, 'other-request')).toBe('unknown');
    expect(await coordinator.reconcile({ ...source, documentId: 'other-document' }, cancelledId)).toBe('unknown');
    const savedId = '11111111-1111-4111-8111-111111111113';
    await coordinator.prepare(source, snapshot, savedId);
    expect(await coordinator.confirm(savedId, target, vaultId)).toBe('saved');
    expect(await coordinator.reconcile(source, savedId)).toBe('saved');
    expect(await coordinator.reconcile(source, cancelledId)).toBe('unknown');
  });

  it('clears only the replaced document and reports the source of an expired handoff', async () => {
    vi.useFakeTimers();
    try {
      const { coordinator, onExpired } = setup();
      await coordinator.prepare(source, snapshot, requestId);
      expect(coordinator.clearDocument(source.tabId, 'different-document')).toBe(false);
      expect(coordinator.clearReplacedDocument(source.tabId, 'new-document')).toBe(true);
      expect(await coordinator.view(requestId, target)).toBeNull();
      await coordinator.prepare(source, snapshot, requestId);
      await vi.advanceTimersByTimeAsync(120_000);
      expect(await coordinator.view(requestId, target)).toBeNull();
      expect(onExpired).toHaveBeenCalledExactlyOnceWith(source);
    } finally { vi.useRealTimers(); }
  });

  it('keeps the old confirmation when a replacement is rejected', async () => {
    const { coordinator } = setup();
    await coordinator.prepare(source, snapshot, requestId);
    const original = await coordinator.view(requestId, target);
    const rejected = { ...snapshot, entryType: 'key' as const, fields: [
      { id: 'key.value', label: '', type: 'concealed' as const, value: 'synthetic' },
      { id: 'key.url', label: '', type: 'concealed' as const, value: 'https://example.test' },
    ] };
    expect(await coordinator.prepare(source, rejected, '44444444-4444-4444-8444-444444444444')).toBe('unavailable');
    expect(await coordinator.view(requestId, target)).toEqual(original);
  });

  it('reports expiry if view observes it before its timer fires', async () => {
    const { coordinator, state, onExpired } = setup();
    await coordinator.prepare(source, snapshot, requestId);
    state.now += 120_001;
    expect(await coordinator.view(requestId, target)).toBeNull();
    expect(onExpired).toHaveBeenCalledExactlyOnceWith(source);
  });

  it('does not retain a snapshot when no destination Vault is available', async () => {
    const { coordinator, save } = setup([]);
    expect(await coordinator.prepare(source, snapshot, requestId)).toBe('unavailable');
    expect(await coordinator.view(requestId, target)).toBeNull();
    expect(save).not.toHaveBeenCalled();
  });
});
