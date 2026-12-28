import { z } from 'zod';
import { AGENT_INJECT_PROTOCOL } from './agent-inject';

/**
 * Agent passkey sign-in on the native Inject channel (`../../../tests/fixtures/protocol/agent-passkey-v1.json`).
 * The runtime arms one prepared tab for its Grant's rpId; the worker hands it the first explicit
 * request of that document with the browser-authored origin and the client data it built, and
 * delivers the runtime's assertion to the page. No key reaches the browser.
 */
const transactionId = z.string().regex(/^[a-f0-9]{32}$/);
const requestId = z.string().regex(/^[a-f0-9]{32}$/);
const base64Url = (maxBytes: number) => z.string().min(2).max(Math.ceil(maxBytes * 4 / 3)).regex(/^[A-Za-z0-9_-]+$/);

export const agentPasskeyArm = z.strictObject({
  protocol: z.literal(AGENT_INJECT_PROTOCOL),
  type: z.literal('passkey.arm'),
  transactionId,
  rpId: z.string().min(1).max(253).regex(/^[a-z0-9.-]+$/),
});
export type AgentPasskeyArm = z.infer<typeof agentPasskeyArm>;

export const agentPasskeyAnswer = z.strictObject({
  protocol: z.literal(AGENT_INJECT_PROTOCOL),
  type: z.literal('passkey.answer'),
  transactionId,
  requestId,
  /** `null` refuses the page's request without a credential. */
  assertion: z.strictObject({
    credentialId: base64Url(1023),
    authenticatorData: base64Url(8192),
    signature: base64Url(8192),
    userHandle: base64Url(64).nullable(),
  }).nullable(),
});
export type AgentPasskeyAnswer = z.infer<typeof agentPasskeyAnswer>;

export type AgentPasskeyRequestResult = {
  readonly protocol: typeof AGENT_INJECT_PROTOCOL;
  readonly type: 'passkey.request';
  readonly transactionId: string | null;
} & (
  | { readonly outcome: 'request'; readonly request: { readonly requestId: string; readonly origin: string; readonly rpId: string;
    readonly clientDataJSON: string; readonly allowCredentials: readonly string[] } }
  | { readonly outcome: 'timeout' | 'navigated' | 'rejected' | 'provider-unavailable' }
);

export interface AgentPasskeyAnsweredResult {
  readonly protocol: typeof AGENT_INJECT_PROTOCOL;
  readonly type: 'passkey.answered';
  readonly transactionId: string | null;
  readonly outcome: 'delivered' | 'rejected';
}
