// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { GrantsPanel } from './GrantsPanel';
import { createWorkspaceClient } from './client';
import type { WorkspaceCommand, WorkspaceReply } from '../../shared/workspace/commands';

afterEach(cleanup);
// Grant scenarios: the Inbox has no agent submissions.
function grantsClient(send: (command: WorkspaceCommand) => Promise<WorkspaceReply | undefined>) {
  return createWorkspaceClient(command => command.type === 'workspace/submissions'
    ? Promise.resolve({ ok: true, data: { items: [] } }) : send(command));
}
it.each([true, false])('shows Entry/Vault, the granting Member and an honest authorization date (recorded=%s)', async recorded => {
  const send = vi.fn().mockImplementation(async command => ({ ok: true, data: command.type === 'workspace/grant-reason'
    ? { reason: 'Run the requested report' }
    : { items: [{ id: 'grant', vaultId: 'vault', entryId: 'entry', agentName: 'Synthetic agent', status: 'active', type: 'granular',
      createdAt: '2026-10-01T10:00:00Z', createdBy: 'member', createdByName: 'Synthetic owner',
      grantedAt: recorded ? '2026-10-05T12:00:00Z' : null, encryptedReason: {}, canRevoke: false }], nextCursor: null } }));
  render(<GrantsPanel client={grantsClient(send)} revision={0} entries={[{ id: 'entry', vaultId: 'vault', name: 'Reports', vaultName: 'Work', type: 1, updatedAt: '' }]} />);
  fireEvent.click(await screen.findByRole('button', { name: /Synthetic agent/ }));
  await screen.findByText('Run the requested report');
  expect(screen.getByRole('heading', { name: 'Reports' })).toBeTruthy();
  expect(screen.getByText('Work')).toBeTruthy();
  expect(screen.getByText('Synthetic owner')).toBeTruthy();
  expect(screen.getByRole('region', { name: 'Encrypted request reason' })).toBeTruthy();
  expect(screen.queryByText('Not recorded for this grant') !== null).toBe(!recorded);
  expect(screen.getByRole('button', { name: 'Refresh' }).textContent).toBe('');
});

it('keeps expiry visible for a pending grant before approval', async () => {
  const grant = { id: 'pending', vaultId: 'vault', entryId: 'entry', agentName: 'Pending agent', status: 'pending', type: 'granular', createdAt: '2026-10-01T10:00:00Z' };
  const send = vi.fn().mockImplementation(async command => ({ ok: true, data: command.type === 'workspace/review-grant'
    ? { grant, methods: 1, fields: [] }
    : { items: [grant], nextCursor: null } }));
  render(<GrantsPanel client={grantsClient(send)} revision={0} entries={[]} />);
  fireEvent.click(await screen.findByRole('button', { name: /Pending agent/ }));
  expect(await screen.findByText('Set when approving')).toBeInTheDocument();
  expect(screen.getByText('Expires')).toBeInTheDocument();
});

it('does not show Agent key protection in grant details', async () => {
  const grant = { id: 'pending', vaultId: 'vault', entryId: 'entry', agentName: 'Pending agent', agentKeyProtection: 'hardened', status: 'pending', type: 'granular', createdAt: '2026-10-01T10:00:00Z' };
  const send = vi.fn().mockImplementation(async command => ({ ok: true, data: command.type === 'workspace/review-grant'
    ? { grant, methods: 1, fields: [] }
    : { items: [grant], nextCursor: null } }));
  render(<GrantsPanel client={grantsClient(send)} revision={0} entries={[]} />);
  fireEvent.click(await screen.findByRole('button', { name: /Pending agent/ }));
  await screen.findByText('Expires');
  expect(screen.queryByText('Key protection')).toBeNull();
});

it.each([true, false])('exposes active grant revocation only when the API permits it (%s)', async canRevoke => {
  const grant = { id: 'grant', vaultId: 'vault', agentName: 'Active agent', status: 'active', type: 'full', createdAt: '2026-10-01T10:00:00Z', canRevoke };
  const send = vi.fn().mockImplementation(async command => ({ ok: true, data: command.type === 'workspace/revoke-grant' ? null : { items: [grant], nextCursor: null } }));
  render(<GrantsPanel client={grantsClient(send)} revision={0} entries={[]} />);
  fireEvent.click(await screen.findByRole('button', { name: /Active agent/ }));
  const revoke = screen.queryByRole('button', { name: 'Revoke access' });
  expect(Boolean(revoke)).toBe(canRevoke);
  if (revoke) {
    fireEvent.click(revoke);
    await screen.findByText('Select a request to review access.');
    expect(send).toHaveBeenCalledWith({ type: 'workspace/revoke-grant', vaultId: 'vault', grantId: 'grant' });
  }
});

it('pins grant decisions below the request reason, pending settings and grant dates', async () => {
  const active = { id: 'active', vaultId: 'vault', agentName: 'Active agent', status: 'active', type: 'full', createdAt: '2026-10-01T10:00:00Z', encryptedReason: {}, canRevoke: true };
  const pending = { id: 'pending', vaultId: 'vault', entryId: 'entry', agentName: 'Pending agent', status: 'pending', type: 'granular', createdAt: '2026-10-01T10:00:00Z' };
  const send = vi.fn().mockImplementation(async command => ({ ok: true, data: command.type === 'workspace/grant-reason'
    ? { reason: 'Run the requested report' }
    : command.type === 'workspace/review-grant' ? { grant: pending, entryId: 'entry', revision: 4, methods: 4, fields: [] }
    : { items: [active, pending], nextCursor: null } }));
  render(<GrantsPanel client={grantsClient(send)} revision={0} entries={[]} />);
  const follows = (first: Node, second: Node) => Boolean(first.compareDocumentPosition(second) & Node.DOCUMENT_POSITION_FOLLOWING);

  fireEvent.click(await screen.findByRole('button', { name: /Active agent/ }));
  await screen.findByText('Run the requested report');
  expect(follows(screen.getByRole('region', { name: 'Encrypted request reason' }), screen.getByRole('button', { name: 'Revoke access' }))).toBe(true);

  fireEvent.click(screen.getByRole('button', { name: /Pending agent/ }));
  const approve = await screen.findByRole('button', { name: 'Approve access' });
  expect(follows(screen.getByRole('button', { name: '2 h' }), approve)).toBe(true);
  expect(follows(screen.getByText('Created'), approve)).toBe(true);
  expect(approve.closest('.pinned-actions')).not.toBeNull();
});

it.each([true, false])('clears inherited loading after a quiet refresh supersedes a pending manual refresh (success=%s)', async success => {
  const page = { ok: true, data: { items: [{ id: 'grant', vaultId: 'vault', agentName: 'Active agent', status: 'active', type: 'full', createdAt: '2026-10-01T10:00:00Z' }], nextCursor: null } };
  let finishManual!: (value: typeof page) => void;
  let finishQuiet!: (value: unknown) => void;
  const send = vi.fn().mockResolvedValueOnce(page)
    .mockImplementationOnce(() => new Promise(resolve => { finishManual = resolve; }))
    .mockImplementationOnce(() => new Promise(resolve => { finishQuiet = resolve; }));
  const client = grantsClient(send);
  const { rerender } = render(<GrantsPanel client={client} revision={0} entries={[]} />);
  await screen.findByRole('button', { name: /Active agent/ });
  fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
  expect(screen.getByRole('button', { name: /Active agent/ })).toBeDisabled();
  client.invalidate!(['workspace/grants'], false);
  rerender(<GrantsPanel client={client} revision={1} entries={[]} />);
  await act(async () => { finishQuiet(success ? page : { ok: false, code: 'network' }); });
  expect(screen.getByRole('button', { name: 'Refresh' })).toBeEnabled();
  expect(screen.getByRole('button', { name: /Active agent/ })).toBeEnabled();
  await act(async () => { finishManual({ ok: true, data: { items: [], nextCursor: null } }); });
  expect(screen.getByRole('button', { name: /Active agent/ })).toBeEnabled();
});

it('keeps grant actions disabled while a mutation survives a quiet list refresh', async () => {
  const page = { ok: true, data: { items: [{ id: 'grant', vaultId: 'vault', agentName: 'Active agent', status: 'active', type: 'full', createdAt: '2026-10-01T10:00:00Z', canRevoke: true }], nextCursor: null } };
  let finishRevoke!: (value: unknown) => void;
  const send = vi.fn().mockImplementation(command => command.type === 'workspace/revoke-grant'
    ? new Promise(resolve => { finishRevoke = resolve; }) : Promise.resolve(page));
  const client = grantsClient(send);
  const { rerender } = render(<GrantsPanel client={client} revision={0} entries={[]} />);
  fireEvent.click(await screen.findByRole('button', { name: /Active agent/ }));
  fireEvent.click(screen.getByRole('button', { name: 'Revoke access' }));
  await act(async () => { rerender(<GrantsPanel client={client} revision={1} entries={[]} />); });
  expect(screen.getByRole('button', { name: 'Revoke access' })).toBeDisabled();
  await act(async () => { finishRevoke({ ok: true, data: null }); });
  expect(screen.getByRole('button', { name: 'Refresh' })).toBeEnabled();
});

it('approves with the selected quick duration and only the requested methods', async () => {
  const now = Date.now();
  const grant = { id: 'pending', vaultId: 'vault', entryId: 'entry', agentName: 'Pending agent', status: 'pending', type: 'granular', createdAt: '2026-10-01T10:00:00Z' };
  const send = vi.fn().mockImplementation(async command => ({ ok: true, data: command.type === 'workspace/review-grant'
    ? { grant, entryId: 'entry', revision: 4, methods: 4, fields: [] }
    : command.type === 'workspace/approve-grant' ? null : { items: [grant], nextCursor: null } }));
  render(<GrantsPanel client={grantsClient(send)} revision={0} entries={[]} />);
  fireEvent.click(await screen.findByRole('button', { name: /Pending agent/ }));
  fireEvent.click(await screen.findByRole('button', { name: '2 h' }));
  expect(screen.getByRole('button', { name: '2 h' })).toHaveAttribute('aria-pressed', 'true');
  fireEvent.click(screen.getByRole('button', { name: 'Approve access' }));
  await screen.findByText('Select a request to review access.');
  const command = send.mock.calls.find(([command]) => command.type === 'workspace/approve-grant')![0];
  expect(command).toMatchObject({ methods: 4, revision: 4, selection: 'all', fields: [], policy: { kind: 'time' } });
  expect(Date.parse(command.policy.expiresAt) - now).toBeGreaterThanOrEqual(120 * 60_000);
  expect(Date.parse(command.policy.expiresAt) - now).toBeLessThan(120 * 60_000 + 5000);
});

it('denies with the optional reason without submitting the approval form', async () => {
  const grant = { id: 'pending', vaultId: 'vault', entryId: 'entry', agentName: 'Pending agent', status: 'pending', type: 'granular', createdAt: '2026-10-01T10:00:00Z' };
  const send = vi.fn().mockImplementation(async command => ({ ok: true, data: command.type === 'workspace/review-grant'
    ? { grant, entryId: 'entry', revision: 4, methods: 4, fields: [] }
    : command.type === 'workspace/deny' ? null : { items: [grant], nextCursor: null } }));
  render(<GrantsPanel client={grantsClient(send)} revision={0} entries={[]} />);
  fireEvent.click(await screen.findByRole('button', { name: /Pending agent/ }));
  await screen.findByRole('button', { name: '2 h' });
  fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Not needed' } });
  fireEvent.click(screen.getByRole('button', { name: 'Deny' }));
  await screen.findByText('Select a request to review access.');
  expect(send).toHaveBeenCalledWith({ type: 'workspace/deny', vaultId: 'vault', grantId: 'pending', reason: 'Not needed' });
  expect(send.mock.calls.some(([command]) => command.type === 'workspace/approve-grant')).toBe(false);
});

it('merges selected server status pages and preserves each pagination cursor', async () => {
  const grant = (id: string, status: string, day: number) => ({ id, vaultId: 'vault', agentName: id, status, type: 'full', createdAt: `2026-10-${day}T10:00:00Z` });
  const send = vi.fn().mockImplementation(async command => ({ ok: true, data: command.status === 'active'
    ? { items: [grant(command.cursor ? 'older-active' : 'active-agent', 'active', command.cursor ? 11 : 20)], nextCursor: command.cursor ? null : 'active-next' }
    : command.status === 'expired' ? { items: [grant('expired-agent', 'expired', 15)], nextCursor: null }
    : { items: [], nextCursor: null } }));
  render(<GrantsPanel client={grantsClient(send)} revision={0} entries={[]} />);
  fireEvent.click(screen.getByRole('combobox', { name: 'Grant status' }));
  fireEvent.click(screen.getByRole('option', { name: 'Active' }));
  await screen.findByRole('button', { name: /active-agent/ });
  fireEvent.click(screen.getByRole('option', { name: 'Expired' }));
  await screen.findByRole('button', { name: /expired-agent/ });
  expect(screen.getByRole('listbox')).toBeInTheDocument();
  fireEvent.keyDown(screen.getByRole('option', { name: 'Expired' }), { key: 'Escape' });
  fireEvent.click(screen.getByRole('button', { name: 'Load more' }));
  await screen.findByRole('button', { name: /older-active/ });
  expect(send).toHaveBeenLastCalledWith({ type: 'workspace/grants', status: 'active', cursor: 'active-next' });
  expect(screen.getByRole('button', { name: /expired-agent/ })).toBeInTheDocument();
});

it('discards old pagination while a replacement filter is loading', async () => {
  let resolveFiltered!: (result: unknown) => void;
  const send = vi.fn().mockResolvedValueOnce({ ok: true, data: { items: [{ id: 'old', vaultId: 'vault', agentName: 'Old agent', status: 'expired', type: 'full', createdAt: '2026-10-20' }], nextCursor: 'old-page' } })
    .mockImplementation(() => new Promise(resolve => { resolveFiltered = resolve; }));
  render(<GrantsPanel client={grantsClient(send)} revision={0} entries={[]} />);
  await screen.findByRole('button', { name: 'Load more' });
  fireEvent.click(screen.getByRole('combobox', { name: 'Grant status' }));
  fireEvent.click(screen.getByRole('option', { name: 'Active' }));
  expect(screen.queryByRole('button', { name: 'Load more' })).toBeNull();
  expect(screen.queryByRole('button', { name: /Old agent/ })).toBeNull();
  expect(screen.getByRole('button', { name: 'Refresh' })).toBeDisabled();
  await act(async () => resolveFiltered({ ok: true, data: { items: [], nextCursor: null } }));
  expect(send).toHaveBeenLastCalledWith({ type: 'workspace/grants', status: 'active' });
  expect(send.mock.calls.some(([command]) => command.cursor === 'old-page')).toBe(false);
});

async function reviewWith(methods: number, { browserChannels = true, type = 'granular' } = {}) {
  const grant = { id: 'pending', vaultId: 'vault', entryId: 'entry', agentName: 'Pending agent', status: 'pending', type, createdAt: '2026-10-01T10:00:00Z' };
  const send = vi.fn().mockImplementation(async command => ({ ok: true, data: command.type === 'workspace/review-grant'
    ? { grant, entryId: 'entry', revision: 4, methods, browserChannels, fields: [] }
    : command.type === 'workspace/approve-grant' ? null
      : { items: [grant], nextCursor: null } }));
  render(<GrantsPanel client={grantsClient(send)} revision={0} entries={[]} />);
  fireEvent.click(await screen.findByRole('button', { name: /Pending agent/ }));
  return send;
}
const methodOption = (name: RegExp) => screen.getByRole('option', { name });

it('preselects requested delivery methods and lets the approver add unrequested ones', async () => {
  await reviewWith(4);
  const delivery = await screen.findByRole('combobox', { name: 'Delivery' });
  expect(delivery).toHaveTextContent('Palladin extension');
  fireEvent.click(delivery);
  expect(methodOption(/^Palladin extension/)).toHaveAttribute('aria-selected', 'true');
  for (const name of [/^Script/, /^Hermes/, /^Playwright/, /^Direct/]) {
    expect(methodOption(name)).toBeEnabled();
    expect(methodOption(name)).toHaveAttribute('aria-selected', 'false');
  }
  fireEvent.click(methodOption(/^Script/));
  expect(delivery).toHaveTextContent('Palladin extension, Script');
  expect(screen.queryByText('The agent sees the secret')).toBeNull();
  expect(screen.queryByText('Accessible fields')).toBeNull();
});

it('All selects exactly the requested delivery methods and the summary names them', async () => {
  await reviewWith(4 | 16);
  const delivery = await screen.findByRole('combobox', { name: 'Delivery' });
  fireEvent.click(delivery);
  const all = methodOption(/^All/);
  expect(all).toHaveAttribute('aria-selected', 'true');
  fireEvent.click(methodOption(/^Hermes/));
  expect(all).toHaveAttribute('aria-selected', 'false');
  fireEvent.click(all);
  expect(methodOption(/^Hermes/)).toHaveAttribute('aria-selected', 'true');
  expect(methodOption(/^Script/)).toHaveAttribute('aria-selected', 'false');
  expect(delivery).toHaveTextContent('Palladin extension, Hermes');
});

it('approves a widened request with the exact selected mask', async () => {
  const send = await reviewWith(4);
  const delivery = await screen.findByRole('combobox', { name: 'Delivery' });
  fireEvent.click(delivery);
  fireEvent.click(methodOption(/^Playwright/));
  fireEvent.click(screen.getByRole('button', { name: 'Approve access' }));
  await waitFor(() => expect(send).toHaveBeenCalledWith(expect.objectContaining({ type: 'workspace/approve-grant', methods: 4 | 32 })));
});

it('keeps Hermes and Playwright disabled and unselected when the Entry cannot take them', async () => {
  await reviewWith(4 | 16, { browserChannels: false });
  const delivery = await screen.findByRole('combobox', { name: 'Delivery' });
  expect(delivery).toHaveTextContent(/^Palladin extension$/);
  fireEvent.click(delivery);
  for (const name of [/^Hermes/, /^Playwright/]) {
    expect(methodOption(name)).toBeDisabled();
    expect(methodOption(name)).toHaveAttribute('aria-selected', 'false');
  }
  expect(methodOption(/^All/)).toHaveAttribute('aria-selected', 'true');
});

it('limits a Script request to its requested channel', async () => {
  await reviewWith(2, { type: 'scriptExecution' });
  fireEvent.click(await screen.findByRole('combobox', { name: 'Delivery' }));
  expect(methodOption(/^Script/)).toBeEnabled();
  for (const name of [/^Palladin extension/, /^Hermes/, /^Playwright/, /^Direct/]) expect(methodOption(name)).toBeDisabled();
});

it('All clears every channel when the agent requested all of them and Direct shows the Warning Zone', async () => {
  await reviewWith(55);
  const delivery = await screen.findByRole('combobox', { name: 'Delivery' });
  expect(delivery).toHaveTextContent(/^All$/);
  expect(screen.getByText('The agent sees the secret')).toBeInTheDocument();
  fireEvent.click(delivery);
  fireEvent.click(methodOption(/^All/));
  screen.getAllByRole('option').forEach(option => expect(option).toHaveAttribute('aria-selected', 'false'));
  expect(delivery).toHaveTextContent('Select delivery');
  expect(screen.queryByText('The agent sees the secret')).toBeNull();
  expect(screen.getByRole('button', { name: 'Approve access' })).toBeDisabled();
});

it('reuses the list when returning to Inbox and refreshes visible rows after invalidation', async () => {
  const grant = { id: 'grant', vaultId: 'vault', agentName: 'Cached agent', status: 'active', type: 'full', createdAt: '2026-10-01T10:00:00Z' };
  const send = vi.fn().mockResolvedValue({ ok: true, data: { items: [grant], nextCursor: null } });
  const client = grantsClient(send);
  const first = render(<GrantsPanel client={client} revision={0} entries={[]} />);
  await screen.findByRole('button', { name: /Cached agent/ });
  first.unmount();
  render(<GrantsPanel client={client} revision={0} entries={[]} />);
  await screen.findByRole('button', { name: /Cached agent/ });
  expect(send).toHaveBeenCalledTimes(1);
  send.mockResolvedValue({ ok: true, data: { items: [{ ...grant, agentName: 'Updated agent' }], nextCursor: null } });
  act(() => client.invalidate!(['workspace/grants', 'workspace/audit']));
  await screen.findByRole('button', { name: /Updated agent/ });
  expect(send).toHaveBeenCalledTimes(2);
});

it('narrows the list to the agent opened from the log and returns through Back', async () => {
  const send = vi.fn().mockResolvedValue({ ok: true, data: { items: [], nextCursor: null } });
  const onBack = vi.fn();
  render(<GrantsPanel client={grantsClient(send)} revision={0} entries={[]} agent={{ agentId: 'agent', name: 'Synthetic agent' }} onBack={onBack} />);
  expect(await screen.findByText('Synthetic agent')).toBeTruthy();
  expect(screen.queryByRole('combobox', { name: 'Grant status' })).toBeNull();
  expect(send).toHaveBeenCalledWith({ type: 'workspace/grants', agentId: 'agent' });
  fireEvent.click(screen.getByRole('button', { name: 'Back' }));
  expect(onBack).toHaveBeenCalled();
});

it('keeps an approved submission under the Active filter', async () => {
  const send = vi.fn(async (command: WorkspaceCommand): Promise<WorkspaceReply> => ({ ok: true, data: {
    items: command.type === 'workspace/submissions' && command.state === 'approved'
      ? [{ submissionId: 'approved', agentId: 'agent', agentName: 'Weekly reports', submissionKind: 1, entryType: 1,
        target: { kind: 'new' }, state: 'approved', createdAt: '2026-10-02T10:00:00Z' }] : [], nextCursor: null } }) as WorkspaceReply);
  render(<GrantsPanel client={createWorkspaceClient(send)} revision={0} entries={[]} />);
  await screen.findByRole('button', { name: /Weekly reports/ });
  fireEvent.click(screen.getByRole('combobox', { name: 'Grant status' }));
  fireEvent.click(screen.getByRole('option', { name: 'Active' }));
  expect(screen.getByRole('button', { name: /Weekly reports/ })).toBeInTheDocument();
  fireEvent.click(screen.getByRole('option', { name: 'Active' }));
  fireEvent.click(screen.getByRole('option', { name: 'Denied' }));
  expect(screen.queryByRole('button', { name: /Weekly reports/ })).toBeNull();
});

it('shows every status of an Agent opened from a filtered Inbox and restores the filter on return', async () => {
  const send = vi.fn(async (command: WorkspaceCommand): Promise<WorkspaceReply> => ({ ok: true, data: {
    items: command.type === 'workspace/submissions' && command.state === 'pending'
      ? [{ submissionId: 'pending', agentId: 'agent', agentName: 'Weekly reports', submissionKind: 1, entryType: 1,
        target: { kind: 'new' }, state: 'pending', createdAt: '2026-10-02T10:00:00Z' }] : [], nextCursor: null } }) as WorkspaceReply);
  const client = createWorkspaceClient(send);
  const { rerender } = render(<GrantsPanel client={client} revision={0} entries={[]} />);
  await screen.findByRole('button', { name: /Weekly reports/ });
  fireEvent.click(screen.getByRole('combobox', { name: 'Grant status' }));
  fireEvent.click(screen.getByRole('option', { name: 'Active' }));
  const grantQueries = () => send.mock.calls.map(([command]) => command).filter(command => command.type === 'workspace/grants');
  await waitFor(() => expect(grantQueries().at(-1)).toEqual({ type: 'workspace/grants', status: 'active' }));
  rerender(<GrantsPanel client={client} revision={0} entries={[]} agent={{ agentId: 'agent', name: 'Weekly reports' } as never} />);
  await waitFor(() => expect(grantQueries().at(-1)).toEqual({ type: 'workspace/grants', agentId: 'agent' }));
  rerender(<GrantsPanel client={client} revision={0} entries={[]} />);
  expect(await screen.findByRole('combobox', { name: 'Grant status' })).toHaveTextContent('Active');
});

it('lists pending submissions above history and filters them with the same status', async () => {
  const submission = (submissionId: string, agentName: string, state: string) => ({ submissionId, agentId: 'agent', agentName,
    submissionKind: 1, entryType: 1, target: { kind: 'new' }, state, createdAt: '2026-10-02T10:00:00Z' });
  const send = vi.fn(async (command: WorkspaceCommand): Promise<WorkspaceReply> => command.type === 'workspace/submissions'
    ? { ok: true, data: { items: command.state === 'pending' ? [submission('pending', 'Code assistant', 'pending')] : command.state === 'trashed' ? [submission('trashed', 'Test runner', 'trashed')] : [] } }
    : command.type === 'workspace/agents' ? { ok: true, data: { items: [] } }
      : { ok: true, data: { items: [{ id: 'grant', vaultId: 'vault', agentName: 'Grant agent', status: 'pending', type: 'full', createdAt: '2026-10-03T10:00:00Z' }], nextCursor: null } } as WorkspaceReply);
  render(<GrantsPanel client={createWorkspaceClient(send)} revision={0} entries={[]} />);
  const grant = await screen.findByRole('button', { name: /Grant agent/ });
  const rows = screen.getAllByRole('button', { name: /Code assistant|Test runner|Grant agent/ });
  expect(rows.map(row => row.querySelector('strong')!.textContent)).toEqual(['Code assistant', 'Grant agent', 'Test runner']);
  expect(rows).toContain(grant);
  fireEvent.click(screen.getByRole('combobox', { name: 'Grant status' }));
  fireEvent.click(screen.getByRole('option', { name: 'Denied' }));
  expect(screen.queryByRole('button', { name: /Code assistant/ })).toBeNull();
  expect(screen.getByRole('button', { name: /Test runner/ })).toBeInTheDocument();
});

it.each([['unsupported type', -1], ['MCP server', 5]] as const)('lets an Agent request for an Entry without a per-field grant be denied but not approved (%s)', async (_name, type) => {
  const grant = { id: 'pending', vaultId: 'vault', entryId: 'entry', agentName: 'Pending agent', status: 'pending', type: 'granular', createdAt: '2026-10-01T10:00:00Z' };
  const send = vi.fn().mockImplementation(async command => ({ ok: true, data: command.type === 'workspace/deny' ? null : { items: [grant], nextCursor: null } }));
  render(<GrantsPanel client={grantsClient(send)} revision={0} entries={[{ id: 'entry', vaultId: 'vault', name: 'Company VPN', vaultName: 'Work', type, updatedAt: '' }]} />);
  fireEvent.click(await screen.findByRole('button', { name: /Pending agent/ }));
  expect(await screen.findByText('Update the extension to open this Entry.')).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Approve access' })).toBeDisabled();
  fireEvent.click(screen.getByRole('button', { name: 'Deny' }));
  await screen.findByText('Select a request to review access.');
  expect(send.mock.calls.map(([command]) => command.type)).not.toContain('workspace/review-grant');
  expect(send).toHaveBeenCalledWith(expect.objectContaining({ type: 'workspace/deny', grantId: 'pending' }));
});

it.each([['passkey', 4], ['bank account', 7]] as const)('lets an Agent request for a %s only be denied', async (_name, type) => {
  const grant = { id: 'pending', vaultId: 'vault', entryId: 'entry', agentName: 'Pending agent', status: 'pending', type: 'granular', createdAt: '2026-12-10T10:00:00Z' };
  const send = vi.fn().mockImplementation(async command => ({ ok: true, data: command.type === 'workspace/deny' ? null : { items: [grant], nextCursor: null } }));
  render(<GrantsPanel client={grantsClient(send)} revision={0} entries={[{ id: 'entry', vaultId: 'vault', name: 'GitHub', vaultName: 'Work', type, username: 'alice-dev', updatedAt: '' }]} />);
  fireEvent.click(await screen.findByRole('button', { name: /Pending agent/ }));
  const deny = await screen.findByRole('button', { name: 'Deny' });
  for (const name of ['Approve access', 'Review again']) expect(screen.queryByRole('button', { name })).not.toBeInTheDocument();
  fireEvent.click(deny);
  await screen.findByText('Select a request to review access.');
  expect(send.mock.calls.map(([command]) => command.type)).not.toContain('workspace/review-grant');
  expect(send).toHaveBeenCalledWith(expect.objectContaining({ type: 'workspace/deny', grantId: 'pending' }));
});

const decidedSubmission = (submissionId: string, state: string, decidedAt: string, extra = {}) => ({ submissionId, agentId: 'agent', agentName: 'Code assistant',
  submissionKind: 1, entryType: 1, target: { kind: 'new' }, state, createdAt: '2026-10-01T10:00:00Z', decidedAt, decidedBy: 'member-id', ...extra });

it('keeps approved and denied submissions in the history with the name of who decided', async () => {
  const send = vi.fn(async (command: WorkspaceCommand): Promise<WorkspaceReply> => {
    if (command.type === 'workspace/submissions') return { ok: true, data: { items: command.state === 'approved'
      ? [decidedSubmission('one', 'approved', '2026-10-05T10:00:00Z', { decisionVaultId: 'vault', decisionEntryId: 'entry' })]
      : command.state === 'trashed' ? [decidedSubmission('two', 'trashed', '2026-10-06T10:00:00Z')] : [] } };
    if (command.type === 'workspace/members') return { ok: true, data: { items: [{ userId: 'member-id', displayName: 'Synthetic owner' }] } };
    if (command.type === 'workspace/agents') return { ok: true, data: { items: [{ agentId: 'agent', name: 'Code assistant' }] } };
    return { ok: true, data: { items: [], nextCursor: null } } as WorkspaceReply;
  });
  const onOpenAgent = vi.fn();
  render(<GrantsPanel client={createWorkspaceClient(send)} revision={0} onOpenAgent={onOpenAgent}
    entries={[{ id: 'entry', vaultId: 'vault', name: 'GitHub', vaultName: 'Work', type: 1, updatedAt: '' }]} />);
  const rows = await screen.findAllByRole('button', { name: /Code assistant/ });
  expect(rows.map(row => row.textContent)).toEqual([expect.stringContaining('Denied'), expect.stringContaining('GitHubApproved')]);
  fireEvent.click(rows[1]!);
  expect(await screen.findByText('Synthetic owner')).toBeInTheDocument();
  fireEvent.click(rows[0]!);
  expect(await screen.findByText('Synthetic owner')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Code assistant' }));
  expect(onOpenAgent).toHaveBeenCalledWith(expect.objectContaining({ agentId: 'agent' }));
  const sent = send.mock.calls.map(([command]) => command.type);
  expect(sent.filter(type => type === 'workspace/members')).toHaveLength(1);
  expect(sent).not.toContain('workspace/review-submission');
});

it('still lists the other submissions while the backend rejects the approved state', async () => {
  const send = vi.fn(async (command: WorkspaceCommand): Promise<WorkspaceReply> => command.type !== 'workspace/submissions'
    ? { ok: true, data: { items: [], nextCursor: null } } as WorkspaceReply
    : command.state === 'approved' ? { ok: false, code: 'network', httpStatus: 400 }
      : { ok: true, data: { items: [{ ...decidedSubmission(command.state, command.state, ''), decidedAt: undefined, decidedBy: undefined }] } } as unknown as WorkspaceReply);
  render(<GrantsPanel client={createWorkspaceClient(send)} revision={0} entries={[]} />);
  expect(await screen.findAllByRole('button', { name: /Code assistant/ })).toHaveLength(2);
  expect(screen.queryByRole('alert')).toBeNull();
});

it('links a grant only to a known Agent and Entry and never shows an ID', async () => {
  const base = { vaultId: 'vault-id', entryId: 'entry-id', status: 'active', type: 'granular', createdAt: '2026-10-01T10:00:00Z', createdBy: 'creator-id' };
  const send = vi.fn(async (command: WorkspaceCommand): Promise<WorkspaceReply> => ({ ok: true, data: command.type === 'workspace/agents'
    ? { items: [{ agentId: 'known-id', name: 'Known agent' }] }
    : { items: [{ ...base, id: 'one', agentId: 'known-id', agentName: 'Known agent' }, { ...base, id: 'two', vaultId: 'other-id', agentId: 'deleted-id' }], nextCursor: null } } as WorkspaceReply));
  const onOpenAgent = vi.fn();
  const onOpenEntry = vi.fn();
  render(<GrantsPanel client={grantsClient(send)} revision={0} onOpenAgent={onOpenAgent} onOpenEntry={onOpenEntry}
    entries={[{ id: 'entry-id', vaultId: 'vault-id', name: 'Reports', vaultName: 'Work', type: 1, updatedAt: '' }]} />);
  fireEvent.click(await screen.findByRole('button', { name: /Known agent/ }));
  fireEvent.click(await screen.findByRole('button', { name: 'Known agent' }));
  expect(onOpenAgent).toHaveBeenCalledWith(expect.objectContaining({ agentId: 'known-id' }));
  fireEvent.click(screen.getByRole('button', { name: 'Reports' }));
  expect(onOpenEntry).toHaveBeenCalledWith(expect.objectContaining({ id: 'entry-id' }));
  fireEvent.click(screen.getByRole('button', { name: /Unknown agent/ }));
  expect(screen.getByText('Unknown user')).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Unknown agent' })).toBeNull();
  expect(document.body.textContent).not.toMatch(/(vault|other|entry|known|deleted|creator)-id/);
});
