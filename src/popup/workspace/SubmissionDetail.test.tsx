// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { StrictMode } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import type { EntryMetadata } from '../../background/vault/entry-metadata';
import type { SubmissionListItem, SubmissionReview, WorkspaceCommand, WorkspaceReply } from '../../shared/workspace/commands';
import { createWorkspaceClient } from './client';
import { SubmissionDetail } from './SubmissionDetail';

afterEach(cleanup);
const VAULT = '11111111-1111-4111-8111-111111111111';
const ENTRY = '22222222-2222-4222-8222-222222222222';
const entries = [{ id: ENTRY, vaultId: VAULT, name: 'Weekly reports', vaultName: 'Work', type: 1 as const, updatedAt: '' }];
const item = (overrides: Partial<SubmissionListItem> = {}): SubmissionListItem => ({ submissionId: '33333333-3333-4333-8333-333333333333',
  agentId: 'agent', agentName: 'Code assistant', submissionKind: 1, entryType: 1, target: { kind: 'new', suggestedVaultId: VAULT },
  state: 'pending', createdAt: '2026-12-01T00:00:00Z', ...overrides });
const review = (overrides: Partial<SubmissionReview> = {}): SubmissionReview => ({ kind: 'new', entryType: 'credential', label: 'GitHub',
  description: null, icon: null, content: { username: 'bot', url: 'https://github.com', urlDomain: 'github.com', notes: null,
    hasPassword: true, hasValue: false, customFields: [] },
  target: { vaultId: null, entryId: null, suggestedVaultId: VAULT }, vaults: [{ id: VAULT, name: 'Work' }],
  canCreate: true, replacesSecret: false, ...overrides });

// The popup and side panel mount under StrictMode, so every scenario does too.
function setup(answer: (command: WorkspaceCommand) => WorkspaceReply, submission = item(), available: readonly EntryMetadata[] = entries) {
  const send = vi.fn(async (command: WorkspaceCommand) => answer(command));
  const onDecided = vi.fn();
  render(<StrictMode><SubmissionDetail client={createWorkspaceClient(send)} vaultClient={{ armClipboardClear: vi.fn() } as never}
    item={submission} entries={available} onDecided={onDecided} /></StrictMode>);
  return { send, onDecided };
}

it('keeps the proposed password hidden until revealed and approves into the suggested Vault', async () => {
  const { send, onDecided } = setup(command => command.type === 'workspace/review-submission' ? { ok: true, data: review() }
    : command.type === 'workspace/submission-field' ? { ok: true, data: { value: 'proposed-secret' } } : { ok: true, data: null });
  expect(await screen.findByDisplayValue('GitHub')).toBeTruthy();
  expect(screen.queryByText('proposed-secret')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Show' }));
  expect(await screen.findByText('proposed-secret')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Approve' }));
  await waitFor(() => expect(onDecided).toHaveBeenCalled());
  expect(send).toHaveBeenCalledWith({ type: 'workspace/approve-submission', mode: 'new', submissionId: item().submissionId, vaultId: VAULT, label: 'GitHub' });
});

it('offers saving a stale update as a new Entry', async () => {
  const update = item({ submissionKind: 2, target: { kind: 'update', vaultId: VAULT, entryId: ENTRY } });
  const { send } = setup(command => command.type === 'workspace/review-submission'
    ? { ok: true, data: review({ kind: 'update', label: null, replacesSecret: true, target: { vaultId: VAULT, entryId: ENTRY, suggestedVaultId: null } }) }
    : command.type === 'workspace/approve-submission' && command.mode === 'update' ? { ok: false, code: 'stale-target', httpStatus: 409 }
      : { ok: true, data: null }, update);
  fireEvent.click(await screen.findByRole('button', { name: 'Approve' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Save as new entry' }));
  fireEvent.click(screen.getByRole('button', { name: 'Approve' }));
  await waitFor(() => expect(send).toHaveBeenCalledWith({ type: 'workspace/approve-submission', mode: 'new',
    submissionId: update.submissionId, vaultId: VAULT, label: 'Weekly reports' }));
});

it('restores a denied submission without opening it', async () => {
  const { send, onDecided } = setup(() => ({ ok: true, data: null }), item({ state: 'trashed' }));
  const restore = screen.getByRole('button', { name: 'Restore' });
  expect(restore.className).toContain('btn--secondary');
  fireEvent.click(restore);
  await waitFor(() => expect(onDecided).toHaveBeenCalled());
  expect(send.mock.calls.map(([command]) => command.type)).toEqual(['workspace/restore-submission']);
});

it.each([
  ['approved', 'Approved', { decisionVaultId: VAULT, decisionEntryId: ENTRY }],
  ['trashed', 'Denied', {}],
] as const)('shows who decided an %s submission and when, without opening it', async (state, status, decision) => {
  const send = vi.fn(async (): Promise<WorkspaceReply> => ({ ok: true, data: null }));
  const agent = { agentId: 'agent', name: 'Code assistant' };
  const onOpenAgent = vi.fn();
  const onOpenEntry = vi.fn();
  const decidedAt = new Date(Date.now() - 2 * 86_400_000).toISOString();
  render(<StrictMode><SubmissionDetail client={createWorkspaceClient(send)} vaultClient={{ armClipboardClear: vi.fn() } as never} entries={entries}
    item={item({ state, decidedAt, decidedBy: 'member-id', ...decision })} agent={agent} decidedByName="Synthetic owner"
    onDecided={vi.fn()} onOpenAgent={onOpenAgent} onOpenEntry={onOpenEntry} /></StrictMode>);
  for (const text of [status, 'Synthetic owner', '2 days ago']) expect(screen.getByText(text)).toBeInTheDocument();
  expect(send).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'Code assistant' }));
  expect(onOpenAgent).toHaveBeenCalledWith(agent);
  if (state === 'trashed') return;
  fireEvent.click(screen.getByRole('button', { name: 'Weekly reports' }));
  expect(onOpenEntry).toHaveBeenCalledWith(entries[0]);
  for (const name of ['Approve', 'Deny', 'Restore']) expect(screen.queryByRole('button', { name })).toBeNull();
});

it('names nothing it cannot resolve and never shows an ID', () => {
  setup(() => ({ ok: true, data: null }), item({ state: 'approved', decidedAt: '2026-12-02T00:00:00Z', decidedBy: 'member-id',
    decisionVaultId: VAULT, decisionEntryId: ENTRY }), []);
  expect(screen.getByText('Unknown user')).toBeInTheDocument();
  expect(screen.getAllByText('—')).toHaveLength(2);
  expect(screen.queryByRole('button')).toBeNull();
  expect(document.body.textContent).not.toMatch(/member-id|1111|2222|3333/);
});

it.each([['unsupported type', -1], ['MCP server', 5]] as const)('lets an update of an Entry without generic fields be denied but not approved (%s)', async (_name, type) => {
  const { send } = setup(command => ({ ok: true, data: command.type === 'workspace/review-submission'
    ? review({ kind: 'update', label: null, target: { vaultId: VAULT, entryId: ENTRY, suggestedVaultId: null } }) : null }),
  item({ submissionKind: 2, target: { kind: 'update', vaultId: VAULT, entryId: ENTRY } }), [{ ...entries[0]!, type }]);
  await screen.findByText('github.com', { exact: false });
  expect(screen.getByText('Update the extension to open this Entry.')).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Approve' })).toBeDisabled();
  fireEvent.click(screen.getByRole('button', { name: 'Deny' }));
  await waitFor(() => expect(send).toHaveBeenCalledWith({ type: 'workspace/deny-submission', submissionId: item().submissionId }));
});
