import { describe, expect, it, vi } from 'vitest';
import wire from '../../../tests/fixtures/protocol/agent-passkey-v1.json';
import { agentPasskeyAnswer, agentPasskeyArm } from '@shared/messaging/agent-passkey';
import type { AgentPasskeyRequest } from '../passkey/requests';
import { handleNativeAgentMessage, type AgentFillDeps, type AgentProviderSession, type AgentTabState } from './native-provider';

const DOC = 'd'.repeat(32);
const PAGE: AgentTabState = { id: 7, page: { url: 'https://login.example.com/start', documentId: DOC } };
const prepare = { protocol: 'palladin.inject-provider.v1', type: 'prepare', nonce: 'n'.repeat(32), targetTabId: 7, targetUrl: PAGE.page!.url };

function setup(request: AgentPasskeyRequest = wire.request as never, page: AgentTabState = PAGE) {
  const disarm = vi.fn();
  const deps: AgentFillDeps = {
    getActivePage: vi.fn(async () => page),
    getPageById: vi.fn(async () => page),
    sendStep: vi.fn(), probeTransition: vi.fn(),
    armPasskey: vi.fn(() => ({ request: Promise.resolve(request.outcome === 'request' ? { ...request, ...(wire.request.request) } : request), disarm })),
    answerPasskey: vi.fn(async () => true),
  };
  const replay = { consume: vi.fn(async () => true) };
  const session: AgentProviderSession = { prepared: null };
  const send = (message: unknown) => handleNativeAgentMessage(deps, replay, session, message);
  return { deps, replay, session, send, disarm };
}

describe('agent passkey wire contract', () => {
  it('accepts the shared fixtures and refuses every invalid message', () => {
    expect(agentPasskeyArm.safeParse(wire.arm).success).toBe(true);
    expect(agentPasskeyAnswer.safeParse(wire.answer).success).toBe(true);
    expect(agentPasskeyAnswer.safeParse(wire.refusal).success).toBe(true);
    for (const { name, message } of wire.invalid) {
      expect(agentPasskeyArm.safeParse(message).success || agentPasskeyAnswer.safeParse(message).success, name).toBe(false);
    }
  });
});

describe('native passkey sign-in', () => {
  it('arms the prepared document and refuses the page call on a mismatched answer', async () => {
    const subject = setup({ outcome: 'request' } as AgentPasskeyRequest);
    await subject.send(prepare);
    expect(await subject.send(wire.arm)).toEqual(wire.request);
    expect(subject.deps.armPasskey).toHaveBeenCalledWith(7, DOC, 'example.com');
    expect(await subject.send({ ...wire.answer, requestId: 'c'.repeat(32) })).toEqual({ ...wire.answered, outcome: 'rejected' });
    expect(subject.deps.answerPasskey).toHaveBeenCalledExactlyOnceWith(7, wire.request.request.requestId, null);
  });

  it('refuses the page call on a malformed answer', async () => {
    const subject = setup({ outcome: 'request' } as AgentPasskeyRequest);
    await subject.send(prepare);
    await subject.send(wire.arm);
    expect(await subject.send({ ...wire.answer, assertion: { privateKey: 'AAAA' } })).toMatchObject({ outcome: 'rejected' });
    expect(subject.deps.answerPasskey).toHaveBeenCalledExactlyOnceWith(7, wire.request.request.requestId, null);
  });

  it('passes the assertion of the armed request to the page', async () => {
    const subject = setup({ outcome: 'request' } as AgentPasskeyRequest);
    await subject.send(prepare);
    await subject.send(wire.arm);
    expect(await subject.send(wire.answer)).toEqual(wire.answered);
    expect(subject.deps.answerPasskey).toHaveBeenCalledWith(7, wire.request.request.requestId, wire.answer.assertion);
  });

  it.each(['timeout', 'navigated'] as const)('reports %s without a request', async (outcome) => {
    const subject = setup({ outcome });
    await subject.send(prepare);
    expect(await subject.send(wire.arm)).toEqual({ protocol: wire.arm.protocol, type: 'passkey.request', transactionId: wire.arm.transactionId, outcome });
  });

  it('refuses an arm without preparation, a replay or a changed document', async () => {
    const unprepared = setup();
    expect(await unprepared.send(wire.arm)).toMatchObject({ outcome: 'provider-unavailable' });
    const replayed = setup();
    replayed.replay.consume.mockResolvedValue(false);
    await replayed.send(prepare);
    expect(await replayed.send(wire.arm)).toMatchObject({ outcome: 'rejected' });
    const changed = setup();
    await changed.send(prepare);
    vi.mocked(changed.deps.getPageById).mockResolvedValue({ id: 7, page: { ...PAGE.page!, documentId: 'e'.repeat(32) } });
    expect(await changed.send(wire.arm)).toMatchObject({ outcome: 'navigated' });
    for (const subject of [unprepared, replayed, changed]) expect(subject.deps.armPasskey).not.toHaveBeenCalled();
  });
});
