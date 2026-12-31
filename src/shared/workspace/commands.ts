import { z } from 'zod';
import { isSignInMethodId } from '@palladin/crypto';
import { isCredentialDeliveryMask } from './grant-methods';
import { SIGN_IN_PROVIDERS, type SignInProvider } from '../signin/providers';
import type {
  AgentIdentity,
  AuditLogItem,
  EntrySharesPage,
  MemberIdentity,
  OrgGrant,
  Page,
} from './contracts';
import type { ManualEntrySaveInput } from '../../background/vault/protocol2/service';
import type { McpAddView } from './mcp-add';
import { isMcpHeaderName } from './mcp-source';
import {
  MAX_MCP_SCOPE_TOOLS, MCP_EXTRA_HEADER_CHOICES, MCP_RECONNECT_ACTIONS, MCP_SETTINGS, MCP_TOOL_CLASSIFICATIONS, type McpReconnectView, type McpScope, type McpServerView,
} from './mcp';

const id = z.string().uuid();
const cursor = z.string().max(4096).optional();
const scope = { vaultId: id, entryId: id };
const policy = z.discriminatedUnion('kind', [
  z
    .object({ kind: z.literal('time'), expiresAt: z.string().datetime() })
    .strict(),
  z
    .object({
      kind: z.literal('uses'),
      queryLimit: z.number().int().min(1).max(2147483647),
    })
    .strict(),
  z.object({ kind: z.literal('lifetime') }).strict(),
]);
const protection = {
  protection: z.enum(['none', 'password', 'pin']),
  protectionSecret: z.string().max(128).nullable(),
};

export const MAX_MCP_SOURCE = 65_536;
const presentation = { icon: z.string().min(1).max(2048).optional(), color: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional() };
const revision = z.string().regex(/^[1-9][0-9]{0,19}$/);
const mcpEdit = {
  revision, name: z.string().trim().min(1).max(256), description: z.string().max(500),
  /** Left out when the member did not touch it; null returns to the icon of the service. */
  icon: presentation.icon.nullable(), color: presentation.color.nullable(),
  /** Left out when nobody was asked; the worker then refuses to take extra headers to another origin. */
  extraHeaders: z.enum(MCP_EXTRA_HEADER_CHOICES).optional(),
};

// This is a browser-message boundary, not validation of first-party API state.
export const workspaceCommandSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('workspace/my-shares'), cursor }).strict(),
  z.object({ type: z.literal('workspace/grant-summary') }).strict(),
  z.object({ type: z.literal('workspace/submissions'), state: z.enum(['pending', 'approved', 'trashed']) }).strict(),
  z.object({ type: z.literal('workspace/review-submission'), submissionId: id }).strict(),
  z
    .object({
      type: z.literal('workspace/submission-field'),
      submissionId: id,
      fieldId: z.string().min(1).max(160),
    })
    .strict(),
  z.discriminatedUnion('mode', [
    z
      .object({
        type: z.literal('workspace/approve-submission'),
        mode: z.literal('new'),
        submissionId: id,
        vaultId: id,
        label: z.string().trim().min(1).max(256),
      })
      .strict(),
    z
      .object({
        type: z.literal('workspace/approve-submission'),
        mode: z.literal('update'),
        submissionId: id,
      })
      .strict(),
  ]),
  z.object({ type: z.literal('workspace/deny-submission'), submissionId: id }).strict(),
  z.object({ type: z.literal('workspace/restore-submission'), submissionId: id }).strict(),
  z.object({ type: z.literal('workspace/grant-reason'), vaultId: id, grantId: id }).strict(),
  z
    .object({
      type: z.literal('workspace/review-grant'),
      vaultId: id,
      grantId: id,
    })
    .strict(),
  z
    .object({
      type: z.literal('workspace/approve-grant'),
      vaultId: id,
      grantId: id,
      entryId: id,
      revision: z.string().regex(/^[1-9][0-9]{0,19}$/),
      methods: z.number().int().refine(isCredentialDeliveryMask),
      fields: z.array(z.string().min(1).max(160)).max(256),
      selection: z.enum(['all', 'selected']),
      policy,
    })
    .strict(),
  z.object({ type: z.literal('workspace/detail'), ...scope }).strict(),
  z.object({ type: z.literal('workspace/entry-edit-load'), ...scope }).strict(),
  z.object({
    type: z.literal('workspace/entry-edit-save'), ...scope, revision,
    /** The worker checks the fields with the same rules as for a new Entry. */
    entry: z.custom<ManualEntrySaveInput>(value => typeof value === 'object' && value !== null),
  }).strict(),
  z
    .object({
      type: z.literal('workspace/sign-in'),
      fieldId: z.string().refine(isSignInMethodId).nullable(),
      agentVisible: z.boolean(),
      ...scope,
      binding: z
        .object({
          provider: z.enum(SIGN_IN_PROVIDERS),
          account: z.string().max(256).nullable(),
        })
        .strict()
        .nullable(),
      locale: z.enum(['en', 'pl']),
    })
    .strict(),
  z
    .object({
      type: z.literal('workspace/field'),
      ...scope,
      fieldId: z.string().min(1).max(160),
    })
    .strict(),
  z
    .object({
      type: z.literal('workspace/passkey-cxf'),
      ...scope,
    })
    .strict(),
  z
    .object({
      type: z.literal('workspace/create-share'),
      ...scope,
      operationId: id,
      hours: z.union([
        z.literal(1),
        z.literal(24),
        z.literal(72),
        z.literal(168),
      ]),
      maximumReceipts: z.number().int().min(1).max(100).nullable(),
      recipientEmail: z.string().email().max(320).nullable(),
      notifyOnFirstReceipt: z.boolean(),
      ...protection,
    })
    .strict(),
  z
    .object({ type: z.literal('workspace/discard-share'), operationId: id })
    .strict(),
  z
    .object({
      type: z.literal('workspace/grants'),
      cursor,
      status: z.string().max(32).optional(),
      agentId: id.optional(),
      entryId: id.optional(),
      vaultId: id.optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal('workspace/audit'),
      cursor,
      entryId: id.optional(),
      vaultId: id.optional(),
      eventType: z.string().max(120).optional(),
    })
    .strict(),
  z.object({ type: z.literal('workspace/members') }).strict(),
  z.object({ type: z.literal('workspace/agents') }).strict(),
  z
    .object({
      type: z.literal('workspace/deny'),
      vaultId: id,
      grantId: id,
      reason: z.string().trim().max(500).optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal('workspace/revoke-grant'),
      vaultId: id,
      grantId: id,
      /** The MCP server of an MCP access: this device then reseals nothing for the grant until it rotates the keys. */
      mcpEntryId: id.optional(),
    })
    .strict(),
  z.object({ type: z.literal('workspace/shares'), ...scope, cursor }).strict(),
  z.object({ type: z.literal('workspace/mcp-server'), ...scope }).strict(),
  z.object({ type: z.literal('workspace/mcp-servers') }).strict(),
  z.object({ type: z.literal('workspace/mcp-grant-scope-view'), ...scope, grantId: id }).strict(),
  z.object({
    type: z.literal('workspace/mcp-grant-scope'), ...scope, grantId: id,
    scope: z.union([
      z.object({ kind: z.enum(['all', 'readWrite', 'readOnly']) }).strict(),
      z.object({ kind: z.literal('selected'), tools: z.array(z.string().min(1).max(128)).min(1).max(MAX_MCP_SCOPE_TOOLS) }).strict(),
    ]),
  }).strict(),
  z.object({ type: z.literal('workspace/mcp-reconnect'), ...scope, action: z.enum(MCP_RECONNECT_ACTIONS), revision: revision.optional() }).strict(),
  z.object({
    type: z.literal('workspace/mcp-edit'), ...scope, ...mcpEdit,
    /** The connection of a server with an API key. `confirmedHost` is the member's answer about the same key on a new host. */
    header: z.object({ url: z.string().min(1).max(2048), name: z.string().min(1).max(128), keyEntryId: id, confirmedHost: z.string().max(253).optional() }).strict().optional(),
  }).strict(),
  z.object({ type: z.literal('workspace/mcp-edit-connect'), ...scope, ...mcpEdit, url: z.string().min(1).max(2048), authKind: z.enum(['oauth', 'header']) }).strict(),
  z.object({ type: z.literal('workspace/mcp-handover') }).strict(),
  z.object({ type: z.literal('workspace/mcp-add-state') }).strict(),
  z.object({ type: z.literal('workspace/mcp-add-start'), source: z.string().min(1).max(MAX_MCP_SOURCE) }).strict(),
  z.object({ type: z.literal('workspace/mcp-add-step'), flowId: id, action: z.enum(['accept-offer', 'sign-in', 'cancel-sign-in', 'use-key', 'tools', 'discard']) }).strict(),
  z.object({
    type: z.literal('workspace/mcp-add-test'), flowId: id, headerName: z.string().refine(isMcpHeaderName),
    value: z.string().min(1).max(8192).optional(), keyEntryId: id.optional(),
  }).strict(),
  z.object({
    type: z.literal('workspace/mcp-add-save'), flowId: id, name: z.string().trim().min(1).max(256), keyLabel: z.string().trim().min(1).max(256), ...presentation,
  }).strict(),
  z.object({ type: z.literal('workspace/mcp-host-icon'), host: z.string().min(1).max(253) }).strict(),
  z.object({ type: z.literal('workspace/mcp-setting'), ...scope, viewId: id, setting: z.enum(MCP_SETTINGS), enabled: z.boolean() }).strict(),
  z
    .object({
      type: z.literal('workspace/mcp-classify-tool'),
      ...scope,
      viewId: id,
      tool: z.string().min(1).max(128),
      /** Null returns the tool to the server's own label. */
      access: z.enum(MCP_TOOL_CLASSIFICATIONS).nullable(),
    })
    .strict(),
  z
    .object({
      type: z.literal('workspace/revoke-share'),
      ...scope,
      shareId: id,
    })
    .strict(),
  z
    .object({
      type: z.literal('workspace/protect-share'),
      ...scope,
      shareId: id,
      ...protection,
    })
    .strict(),
]);
export type WorkspaceCommand = z.infer<typeof workspaceCommandSchema>;
export interface EntryFieldView {
  id: string;
  label: string;
  type: 'text' | 'multiline' | 'concealed' | 'totp';
  value: string | null;
}
export type EntrySignInView =
  | { status: 'unsupported' }
  | { status: 'methods'; methods: { id: string; provider: SignInProvider; account: string | null; agentVisible: boolean }[] };
export interface GrantReview {
  reason: string;
  grant: OrgGrant;
  entryId: string;
  revision: string;
  fields: { id: string; label: string }[];
  methods: number;
  /** Whether this Entry can take Hermes and Playwright (a key or credential with a URL). */
  browserChannels: boolean;
}
export interface SubmissionListItem {
  submissionId: string;
  agentId: string;
  agentName: string;
  submissionKind: number;
  entryType: number;
  target: { kind: string; vaultId?: string; entryId?: string; suggestedVaultId?: string; expectedEntryRevision?: string };
  state: string;
  createdAt: string;
  /** Who decided and when, and the Entry an approval wrote; absent until decided. */
  decidedAt?: string | null;
  decidedBy?: string | null;
  decisionVaultId?: string | null;
  decisionEntryId?: string | null;
}
export interface SubmissionFieldView {
  id: string;
  label: string | null;
  type: 'text' | 'multiline' | 'concealed' | 'totp';
  /** Concealed and TOTP values stay in the worker until revealed. */
  value: string | null;
}
/** Verified and decrypted only inside the worker; never cached by the popup client. */
export interface SubmissionReview {
  kind: 'new' | 'update';
  entryType: 'credential' | 'key';
  label: string | null;
  description: string | null;
  /** Public website icon resolved by the worker from the proposed URL's host. */
  icon: string | null;
  content: {
    username: string | null;
    url: string | null;
    urlDomain: string | null;
    notes: string | null;
    /** Concealed values stay in the worker until revealed. */
    hasPassword: boolean;
    hasValue: boolean;
    customFields: SubmissionFieldView[];
  };
  target: { vaultId: string | null; entryId: string | null; suggestedVaultId: string | null };
  vaults: { id: string; name: string }[];
  canCreate: boolean;
  replacesSecret: boolean;
}
export interface WorkspaceResults {
  'workspace/submissions': { items: SubmissionListItem[] };
  'workspace/review-submission': SubmissionReview;
  'workspace/submission-field': { value: string };
  'workspace/approve-submission': { vaultId: string; entryId: string };
  'workspace/deny-submission': null;
  'workspace/restore-submission': null;
  'workspace/my-shares': Page<{ vaultId: string; entryId: string; share: import('./contracts').EntryShareListItem }>;
  'workspace/grant-summary': {
    pending: number;
    active: number;
    expired: number;
    revoked: number;
    consumed: number;
    denied: number;
  };
  'workspace/grant-reason': { reason: string | null };
  'workspace/review-grant': GrantReview;
  'workspace/approve-grant': null;
  'workspace/detail': { fields: EntryFieldView[]; signIn?: EntrySignInView };
  /** Every value of one Entry, for the form the member opened; `revision` names what the save may replace. */
  'workspace/entry-edit-load': { revision: string; entry: ManualEntrySaveInput };
  'workspace/entry-edit-save': null;
  'workspace/sign-in': null;
  'workspace/field': { value: string; expiresIn?: number };
  'workspace/passkey-cxf': { value: string };
  'workspace/create-share': { url: string; shareId: string };
  'workspace/discard-share': null;
  'workspace/grants': Page<OrgGrant>;
  'workspace/audit': Page<AuditLogItem>;
  'workspace/members': { items: MemberIdentity[] };
  'workspace/agents': { items: AgentIdentity[] };
  'workspace/deny': null;
  'workspace/revoke-grant': null;
  'workspace/shares': EntrySharesPage;
  'workspace/revoke-share': null;
  'workspace/protect-share': null;
  'workspace/mcp-server': McpServerView;
  'workspace/mcp-servers': { reconnectRequired: { vaultId: string; entryId: string }[] };
  'workspace/mcp-grant-scope-view': { scope: McpScope };
  'workspace/mcp-grant-scope': null;
  'workspace/mcp-reconnect': McpReconnectView | null;
  'workspace/mcp-edit': null;
  'workspace/mcp-edit-connect': McpAddView | null;
  /** What the web panel asked to show: a stored server once, or that an offered one waits in the add form. */
  'workspace/mcp-handover': { open: { vaultId: string; entryId: string } | null; offered: boolean };
  'workspace/mcp-add-state': McpAddView | null;
  'workspace/mcp-add-start': McpAddView | null;
  'workspace/mcp-add-step': McpAddView | null;
  'workspace/mcp-add-test': McpAddView | null;
  'workspace/mcp-add-save': McpAddView | null;
  'workspace/mcp-host-icon': { icon: string | null };
  'workspace/mcp-setting': null;
  'workspace/mcp-classify-tool': null;
}
export type WorkspaceErrorCode =
  'reason-contract' | 'reason-key' | 'reason-proof'
  | 'approver-keys' | 'unverified' | 'stale-target' | 'type-mismatch' | 'secret-not-nfc' | 'submission-decided' | 'agent-has-access'
  | 'recipient-changed' | 'older-data' | 'used-by-mcp' | 'access-needed' | 'auth-not-required' | 'account-mismatch' | 'edit-in-panel'
  | 'locked' | 'network' | 'forbidden' | 'conflict' | 'invalid' | 'transport' | 'response' | 'session' | 'refresh' | 'internal';
export type WorkspaceReply =
  | { ok: true; data: WorkspaceResults[keyof WorkspaceResults] }
  | { ok: false; code: WorkspaceErrorCode; httpStatus?: number; agentId?: string };
