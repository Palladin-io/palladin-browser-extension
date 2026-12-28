import { describe, expect, it, vi } from 'vitest';
import { PASSKEY_CHANNEL, type PasskeyContentCommand, type PasskeyPageRequest } from '@shared/messaging/passkey';
import { PasskeyController, type PasskeySurfaceEvents } from './passkey';

const requestId = 'a'.repeat(32);
const get: PasskeyPageRequest = { kind: 'get', challenge: 'AQID', allowCredentials: [], conditional: false };
const create: PasskeyPageRequest = { kind: 'create', rp: { name: 'Example' }, user: { id: 'AQ', name: 'ada', displayName: '' }, challenge: 'AQID', algorithms: [], excludeCredentials: [] };
const choice = { vaultId: 'v', entryId: 'e', name: 'Example', account: 'ada', vaultName: 'Personal' };
const assertion = { status: 'credential', credential: { kind: 'get', id: 'AAEC', clientDataJSON: 'e30', authenticatorData: 'AAAA', signature: 'AAAA', userHandle: null } } as const;

function setup(answer: (command: PasskeyContentCommand) => unknown) {
  let events!: PasskeySurfaceEvents;
  const surface = { showSignIn: vi.fn(), showLocked: vi.fn(), hide: vi.fn() };
  const send = vi.fn(async (command: PasskeyContentCommand) => answer(command));
  const reply = vi.fn();
  let closeReview: (() => void) | undefined;
  const deps = { documentId: 'd'.repeat(32), send, reply, refreshSuggestions: vi.fn(),
    surface: (value: PasskeySurfaceEvents) => { events = value; return surface; },
    openSaveReview: vi.fn(async (_id: string, onClosed: () => void) => { closeReview = onClosed; return true; }), closeSaveReview: vi.fn() };
  const controller = new PasskeyController(deps);
  return { controller, surface, send, reply, deps, events: () => events, closeReview: () => closeReview?.() };
}

describe('PasskeyController', () => {
  it('signs in with one click on a listed passkey', async () => {
    const subject = setup(command => command.type === 'begin' ? { status: 'choices', rpId: 'example.com', choices: [choice] } : assertion);
    subject.controller.request(requestId, get);
    await vi.waitFor(() => expect(subject.surface.showSignIn).toHaveBeenCalledWith('example.com', [choice]));
    await subject.events().signIn(choice);
    expect(subject.send).toHaveBeenLastCalledWith({ channel: PASSKEY_CHANNEL, type: 'sign', documentId: 'd'.repeat(32), requestId, vaultId: 'v', entryId: 'e' });
    expect(subject.reply).toHaveBeenCalledWith(requestId, assertion);
  });

  it('shows nothing and hands the request back when no passkey matches', async () => {
    const subject = setup(() => ({ status: 'fallback' }));
    subject.controller.request(requestId, get);
    await vi.waitFor(() => expect(subject.reply).toHaveBeenCalledWith(requestId, { status: 'fallback' }));
    expect(subject.surface.showSignIn).not.toHaveBeenCalled();
  });

  it('asks to unlock and completes the request after unlocking', async () => {
    let locked = true;
    const subject = setup(command => command.type === 'begin' ? locked ? { status: 'locked' } : { status: 'choices', rpId: 'example.com', choices: [choice] }
      : command.type === 'unlock' ? { status: 'opened' } : null);
    subject.controller.request(requestId, get);
    await vi.waitFor(() => expect(subject.surface.showLocked).toHaveBeenCalledWith('sign-in'));
    expect(await subject.events().unlock()).toBe(true);
    locked = false;
    subject.controller.sessionChanged(true);
    await vi.waitFor(() => expect(subject.surface.showSignIn).toHaveBeenCalled());
  });

  it('resumes a request after the Vault locks and unlocks again', async () => {
    const subject = setup(command => command.type === 'begin' ? { status: 'choices', rpId: 'example.com', choices: [choice] } : null);
    subject.controller.request(requestId, get);
    await vi.waitFor(() => expect(subject.surface.showSignIn).toHaveBeenCalledTimes(1));
    subject.controller.sessionChanged(false);
    expect(subject.surface.showLocked).toHaveBeenCalledWith('sign-in');
    subject.controller.sessionChanged(true);
    await vi.waitFor(() => expect(subject.surface.showSignIn).toHaveBeenCalledTimes(2));
    expect(subject.send.mock.calls.filter(([command]) => command.type === 'begin')).toHaveLength(2);
  });

  it('keeps an Agent-owned request out of the member lock and unlock flow', async () => {
    const subject = setup(command => command.type === 'begin' ? { status: 'agent' } : null);
    subject.controller.request(requestId, get);
    await vi.waitFor(() => expect(subject.surface.hide).toHaveBeenCalled());
    subject.controller.sessionChanged(false);
    subject.controller.sessionChanged(true);
    expect(subject.surface.showLocked).not.toHaveBeenCalled();
    expect(subject.surface.showSignIn).not.toHaveBeenCalled();
    expect(subject.send.mock.calls.filter(([command]) => command.type === 'begin')).toHaveLength(1);
    subject.controller.settled({ channel: PASSKEY_CHANNEL, type: 'settled', requestId, result: assertion });
    expect(subject.reply).toHaveBeenCalledWith(requestId, assertion);
  });

  it('replaces a pending request with an immediate second one from the same document', async () => {
    const subject = setup(command => command.type === 'begin' ? command.request.kind === 'create' ? { status: 'review' }
      : { status: 'choices', rpId: 'example.com', choices: [choice] } : command.type === 'end' ? { status: 'fallback' } : assertion);
    subject.controller.request(requestId, create);
    const second = 'b'.repeat(32);
    subject.controller.request(second, get);
    await vi.waitFor(() => expect(subject.reply).toHaveBeenCalledWith(requestId, { status: 'aborted' }));
    expect(subject.deps.closeSaveReview).toHaveBeenCalled();
    await vi.waitFor(() => expect(subject.surface.showSignIn).toHaveBeenCalled());
    await subject.events().signIn(choice);
    expect(subject.reply).toHaveBeenLastCalledWith(second, assertion);
  });

  it('still delivers a passkey the replaced request already saved', async () => {
    const saved = { status: 'credential', credential: { kind: 'create', id: 'AAEC', clientDataJSON: 'e30', attestationObject: 'oA', authenticatorData: 'AAAA', publicKey: 'MAA', publicKeyAlgorithm: -7 } } as const;
    const subject = setup(command => command.type === 'begin' ? { status: 'review' } : command.type === 'end' ? saved : null);
    subject.controller.request(requestId, create);
    subject.controller.request('b'.repeat(32), create);
    await vi.waitFor(() => expect(subject.reply).toHaveBeenCalledWith(requestId, saved));
  });

  it('hands the request to the browser on "use another device"', async () => {
    const subject = setup(command => command.type === 'begin' ? { status: 'choices', rpId: 'example.com', choices: [choice] } : { status: 'fallback' });
    subject.controller.request(requestId, get);
    await vi.waitFor(() => expect(subject.surface.showSignIn).toHaveBeenCalled());
    subject.events().anotherDevice();
    await vi.waitFor(() => expect(subject.reply).toHaveBeenCalledWith(requestId, { status: 'fallback' }));
    expect(subject.send).toHaveBeenLastCalledWith(expect.objectContaining({ type: 'end', requestId }));
  });

  it('delivers a saved passkey pushed by the worker and ignores foreign pushes', async () => {
    const subject = setup(() => ({ status: 'review' }));
    subject.controller.request(requestId, create);
    await vi.waitFor(() => expect(subject.deps.openSaveReview).toHaveBeenCalled());
    subject.controller.settled({ channel: PASSKEY_CHANNEL, type: 'settled', requestId: 'b'.repeat(32), result: { status: 'fallback' } });
    subject.controller.settled({ channel: PASSKEY_CHANNEL, type: 'settled', requestId, result: { status: 'credential', credential: { kind: 'get', privateKey: 'x' } } });
    expect(subject.reply).not.toHaveBeenCalled();
    const saved = { status: 'credential', credential: { kind: 'create', id: 'AAEC', clientDataJSON: 'e30', attestationObject: 'oA', authenticatorData: 'AAAA', publicKey: 'MAA', publicKeyAlgorithm: -7 } } as const;
    subject.controller.settled({ channel: PASSKEY_CHANNEL, type: 'settled', requestId, result: saved });
    expect(subject.reply).toHaveBeenCalledWith(requestId, saved);
    subject.closeReview();
    expect(subject.reply).toHaveBeenCalledTimes(1);
  });

  it('ends the request with the worker when the save frame closes unanswered', async () => {
    const subject = setup(command => command.type === 'begin' ? { status: 'review' } : { status: 'fallback' });
    subject.controller.request(requestId, create);
    await vi.waitFor(() => expect(subject.deps.openSaveReview).toHaveBeenCalled());
    subject.closeReview();
    await vi.waitFor(() => expect(subject.reply).toHaveBeenCalledWith(requestId, { status: 'fallback' }));
  });

  it('keeps a conditional request in the field suggestions only', async () => {
    const subject = setup(() => ({ status: 'choices', rpId: 'example.com', choices: [choice] }));
    subject.controller.request(requestId, { ...get, conditional: true });
    await vi.waitFor(() => expect(subject.deps.refreshSuggestions).toHaveBeenCalled());
    expect(subject.surface.showSignIn).not.toHaveBeenCalled();
  });
});
