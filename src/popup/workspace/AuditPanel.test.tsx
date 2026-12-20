// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { I18nProvider } from '../i18n';
import { AuditPanel, middleEllipsis } from './AuditPanel';
import { createWorkspaceClient } from './client';
import type { WorkspaceCommand } from '../../shared/workspace/commands';
import type { AuditLogItem } from '../../shared/workspace/contracts';
import type { EntryMetadata } from '../../background/vault/entry-metadata';
beforeEach(() => {
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

const syntheticEntry: EntryMetadata = { id: 'entry', vaultId: 'vault', vaultName: 'Personal', name: 'Example', type: 1, username: 'synthetic_user', updatedAt: '2026-01-01T00:00:00Z' };
const accessRow = (overrides: Partial<AuditLogItem> = {}): AuditLogItem => ({
  id: 'access', eventType: 'credential.accessed', actorType: 'agent', agentId: 'agent', agentName: 'Synthetic agent',
  vaultId: 'vault', entryId: 'entry', metadata: { method: 'inject', grantId: 'grant' }, createdAt: '2026-11-20T10:00:00Z',
  reason: 'Synthetic deployment check', ...overrides,
});
function renderRows(rows: AuditLogItem[], props: Partial<Parameters<typeof AuditPanel>[0]> = {}) {
  const send = vi.fn(async (command: WorkspaceCommand) => command.type === 'workspace/members' || command.type === 'workspace/agents'
    ? { ok: true as const, data: { items: [] } }
    : { ok: true as const, data: { items: rows, nextCursor: null } });
  const view = render(<I18nProvider locale="en"><AuditPanel client={createWorkspaceClient(send)} entries={[syntheticEntry]} {...props} /></I18nProvider>);
  return { send, ...view };
}
const chipTexts = (container: HTMLElement) =>
  [...container.querySelector('.audit-chips')!.children].map(chip => chip.querySelector('.sr-only')?.textContent ?? chip.textContent);
it('renders translated lifecycle events and compact context chips with resolved actor names', async () => {
  const client = createWorkspaceClient(vi.fn(async (command: WorkspaceCommand) => command.type === 'workspace/members'
    ? { ok: true as const, data: { items: [{ userId: 'user', displayName: 'Synthetic member' }] } }
    : { ok: true as const, data: { items: [{ id: 'event', eventType: 'vault.created', actorType: 'user', userId: 'user', vaultId: 'vault', entryId: null, metadata: {}, createdAt: '2026-10-05T10:00:00Z' }], nextCursor: null } }));
  const { container } = render(<AuditPanel client={client} entries={[{ id: 'entry', vaultId: 'vault', vaultName: 'Personal', name: 'Example', type: 1, updatedAt: '' }]} />);
  await screen.findAllByText('Synthetic member');
  expect(container.querySelector('.audit-primary p')?.textContent).toBe('Synthetic member created vault Personal');
  expect(container.querySelector('.audit-chips')?.textContent).toContain('Personal');
  expect(container.querySelector('.audit-event')?.textContent).not.toContain('vault.created');
});

it('loads the next cursor at the scroll sentinel without duplicate requests or a Load more button', async () => {
  let intersect!: () => void;
  vi.stubGlobal('IntersectionObserver', class {
    constructor(callback: (records: { isIntersecting: boolean }[]) => void) { intersect = () => callback([{ isIntersecting: true }]); }
    observe() {} disconnect() {}
  });
  let page = 0;
  const send = vi.fn(async (command: WorkspaceCommand) => command.type === 'workspace/members'
    ? { ok: true as const, data: { items: [] } }
    : { ok: true as const, data: { items: [], nextCursor: ++page === 1 ? 'next' : null } });
  render(<AuditPanel client={createWorkspaceClient(send)} entries={[]} />);
  await waitFor(() => expect(intersect).toBeDefined());
  expect(screen.queryByRole('button', { name: 'Load more' })).toBeNull();
  act(() => { intersect(); intersect(); });
  await waitFor(() => expect(send.mock.calls.filter(([command]) => command.type === 'workspace/audit')).toHaveLength(2));
  expect(send).toHaveBeenCalledWith({ type: 'workspace/audit', cursor: 'next' });
});

it('uses server-resolved agent names instead of displaying their IDs', async () => {
  const client = createWorkspaceClient(vi.fn(async (command: WorkspaceCommand) => command.type === 'workspace/members'
    ? { ok: true as const, data: { items: [] } }
    : { ok: true as const, data: { items: [{ id: 'event', eventType: 'grant.requested', actorType: 'agent', agentId: 'opaque-agent-id', agentName: 'Synthetic agent', metadata: {}, createdAt: '2026-10-05T10:00:00Z' }], nextCursor: null } }));
  render(<AuditPanel client={client} entries={[]} />);
  await screen.findAllByText('Synthetic agent');
  expect(screen.queryByText('opaque-agent-id')).toBeNull();
});

it('resolves a system grant.expired row for an Agent enrolled after the directory was read', async () => {
  let agents: { agentId: string; name: string }[] = [];
  const send = vi.fn(async (command: WorkspaceCommand) => command.type === 'workspace/members'
    ? { ok: true as const, data: { items: [] } }
    : command.type === 'workspace/agents'
      ? { ok: true as const, data: { items: agents } }
      : { ok: true as const, data: { items: [{ id: 'event', eventType: 'grant.expired', actorType: 'system', agentId: 'new-agent-identifier', agentName: null, metadata: {}, createdAt: '2026-11-26T10:00:00Z' }], nextCursor: null } });
  const client = createWorkspaceClient(send);
  await client.agents([]);
  agents = [{ agentId: 'new-agent-identifier', name: 'Synthetic new agent' }];
  render(<AuditPanel client={client} entries={[]} />);
  await screen.findAllByText('Synthetic new agent');
  expect(screen.queryByText('new-agen…tifier')).toBeNull();
});

it.each(['en', 'pl'] as const)('keeps unknown audit event identifiers visible in %s', async locale => {
  const client = createWorkspaceClient(vi.fn(async (command: WorkspaceCommand) => command.type === 'workspace/members'
    ? { ok: true as const, data: { items: [] } }
    : { ok: true as const, data: { items: [{ id: 'event', eventType: 'vault.future-action', actorType: 'system', metadata: {}, createdAt: '2026-10-05T10:00:00Z' }], nextCursor: null } }));
  render(<I18nProvider locale={locale}><AuditPanel client={client} entries={[]} /></I18nProvider>);
  expect((await screen.findAllByText(`${locale === 'en' ? 'Other event' : 'Inne zdarzenie'}: vault.future-action`)).length).toBeGreaterThan(0);
});

it('previews only the selected link and opens its dedicated activity view', async () => {
  const event = { eventType: 'entry-share.created', actorType: 'system', vaultId: 'vault', entryId: 'entry', createdAt: '2026-11-03T12:00:00Z' };
  const send = vi.fn(async (command: WorkspaceCommand) => ({ ok: true as const, data: { items: command.type === 'workspace/members' ? [] : [
    { ...event, id: 'other', metadata: { shareId: 'other-share' } },
    ...Array.from({ length: 11 }, (_, i) => i).map(i => ({ ...event, id: `matching-${i}`, metadata: { shareId: 'selected-share' } })),
  ], nextCursor: 'next' } }));
  const onViewAll = vi.fn();
  const { container } = render(<AuditPanel client={createWorkspaceClient(send)} entries={[]} entryId="entry" vaultId="vault"
    preview target={{ kind: 'share', id: 'selected-share', vaultId: 'vault', entryId: 'entry' }} onViewAll={onViewAll} />);
  await waitFor(() => expect(container.querySelectorAll('.audit-event')).toHaveLength(10));
  expect(container.querySelector('time')).toHaveAttribute('title');
  await act(async () => screen.getByRole('button', { name: 'Show more' }).click());
  expect(onViewAll).toHaveBeenCalledOnce();
  expect(send.mock.calls.filter(([command]) => command.type === 'workspace/audit')).toHaveLength(1);
});

it('does not present another grant history as the selected grant history', async () => {
  const client = createWorkspaceClient(async () => ({ ok: true, data: { items: [{ id: 'other', eventType: 'grant.approved', actorType: 'system', vaultId: 'vault', metadata: { grantId: 'other' }, createdAt: '2026-11-03T12:00:00Z' }], nextCursor: 'older' } }));
  const { container } = render(<AuditPanel client={client} entries={[]} vaultId="vault" target={{ kind: 'grant', id: 'chosen', vaultId: 'vault' }} />);
  await screen.findByText(/No matching events in this part/);
  expect(container.querySelectorAll('.audit-event')).toHaveLength(0);
  expect(screen.getByRole('button', { name: 'Load more' })).toBeInTheDocument();
});

it('shows a complete short preview without a redundant navigation button', async () => {
  const client = createWorkspaceClient(async () => ({ ok: true, data: { items: [{ id: 'event', eventType: 'grant.approved', actorType: 'system', vaultId: 'vault', metadata: { grantId: 'chosen' }, createdAt: '2026-11-03T12:00:00Z' }], nextCursor: null } }));
  const { container } = render(<AuditPanel client={client} entries={[]} vaultId="vault" preview target={{ kind: 'grant', id: 'chosen', vaultId: 'vault' }} onViewAll={vi.fn()} />);
  await waitFor(() => expect(container.querySelectorAll('.audit-event')).toHaveLength(1));
  expect(screen.queryByRole('button', { name: 'Show more' })).toBeNull();
});

it('identifies the exact Entry login by Entry ID and never claims a stale historical login', async () => {
  const access = (id: string, entryId: string) => ({ id, eventType: 'credential.accessed', actorType: 'agent', agentId: 'agent', agentName: 'Synthetic agent', vaultId: 'vault', entryId, metadata: {}, createdAt: '2026-11-20T10:00:00Z' });
  const client = createWorkspaceClient(vi.fn(async (command: WorkspaceCommand) => command.type === 'workspace/members'
    ? { ok: true as const, data: { items: [] } }
    : { ok: true as const, data: { items: [access('a', 'x-one'), access('b', 'x-two'), access('c', 'x-gone-00000000-0000')], nextCursor: null } }));
  const entry = (id: string, username: string, updatedAt: string) => ({ id, vaultId: 'vault', vaultName: 'Personal', name: 'X', type: 1 as const, username, urlDomain: 'x.com', updatedAt });
  const { container } = render(<I18nProvider locale="en"><AuditPanel client={client} entries={[
    entry('x-one', 'synthetic_one', '2026-11-01T00:00:00Z'), entry('x-two', 'synthetic_two', '2026-11-25T00:00:00Z')]} /></I18nProvider>);
  await waitFor(() => expect(container.querySelectorAll('.audit-entry')).toHaveLength(3));
  expect([...container.querySelectorAll('.audit-entry')].map(chip => chip.querySelector('.sr-only')?.textContent ?? chip.textContent)).toEqual(['X', 'X', 'Unavailable entry · x-gone-0…0-0000']);
  expect([...container.querySelectorAll('.audit-login .sr-only')].map(chip => chip.textContent)).toEqual(['synthetic_one', 'synthetic_two (current)']);
});

it('keeps both ends of a long Entry name or login and leaves short values intact', () => {
  const login = 'marek.demo.with.a.very.long.mailbox.name@regional-subsidiary.example.com';
  const shortened = middleEllipsis(login);
  expect([...shortened]).toHaveLength(32);
  expect(shortened.startsWith('marek.demo.with.a.v')).toBe(true);
  expect(shortened.endsWith('.example.com')).toBe(true);
  expect(middleEllipsis('@anna.demo')).toBe('@anna.demo');
});

it('orders chips by type and keeps the Reason chip last', async () => {
  const { container } = renderRows([accessRow()]);
  await waitFor(() => expect(container.querySelector('.audit-primary p')?.textContent).toBe('Synthetic agent used Example'));
  expect(chipTexts(container)).toEqual(['Synthetic agent', 'Example', 'synthetic_user', 'Personal', 'Palladin extension', 'Reason']);
});

it('folds chips that do not fit, including the Reason chip, behind "+N"', async () => {
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(function (this: HTMLElement) {
    return this.classList.contains('audit-chips') ? 200 : 0;
  });
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({ width: 60 } as DOMRect);
  const { container } = renderRows([accessRow()]);
  const more = await screen.findByRole('button', { name: 'Show 4 more' });
  expect(more.textContent).toBe('+4');
  const reasonChip = container.querySelector<HTMLElement>('.audit-reason-chip')!;
  expect(reasonChip.style.display).toBe('none');
  fireEvent.click(more);
  await waitFor(() => expect(reasonChip.style.display).toBe(''));
  expect(screen.getByRole('button', { name: 'Show less' })).toBeInTheDocument();
});

it('shows no Reason chip or reason text when the worker attached none', async () => {
  const { container } = renderRows([accessRow({ reason: null })]);
  await waitFor(() => expect(container.querySelector('.audit-primary p')?.textContent).toBe('Synthetic agent used Example'));
  expect(container.querySelector('.audit-reason-chip')).toBeNull();
  expect(container.querySelector('.details-zone-reason')).toBeNull();
});

it('filters rows by agent, resource, author and API key names', async () => {
  const { container } = renderRows([
    accessRow(),
    { id: 'member', eventType: 'vault.created', actorType: 'user', userId: 'user', actorName: 'Synthetic author', vaultId: 'other-vault', metadata: {}, createdAt: '2026-11-19T10:00:00Z' },
    { id: 'key', eventType: 'apikey.created', actorType: 'user', actorName: 'Synthetic author', metadata: { keyName: 'Synthetic CI key' }, createdAt: '2026-11-18T10:00:00Z' },
  ]);
  await waitFor(() => expect(container.querySelectorAll('.audit-event')).toHaveLength(3));
  const search = screen.getByRole('textbox', { name: 'Search the log…' });
  const visible = () => [...container.querySelectorAll('.audit-event')].map(row => row.querySelector('.audit-primary p')?.textContent);
  fireEvent.change(search, { target: { value: 'synthetic agent' } });
  expect(visible()).toEqual(['Synthetic agent used Example']);
  fireEvent.change(search, { target: { value: 'personal' } });
  expect(visible()).toEqual(['Synthetic agent used Example']);
  fireEvent.change(search, { target: { value: 'author' } });
  expect(visible()).toHaveLength(2);
  fireEvent.change(search, { target: { value: 'ci key' } });
  expect(visible()).toHaveLength(1);
});

it('shows the reason first and links details to the Entry, the event filter and a name search', async () => {
  const onOpenEntry = vi.fn();
  const { container, send } = renderRows([accessRow()], { onOpenEntry });
  fireEvent.click(await screen.findByRole('button', { name: 'Reason' }));
  const details = container.querySelector<HTMLElement>('.details-zone')!;
  expect(details.querySelector('.details-zone-main')?.textContent).toBe('Details|Access reasonSynthetic deployment check');
  fireEvent.click(within(details).getByRole('button', { name: /^Entry/ }));
  expect(onOpenEntry).toHaveBeenCalledWith(syntheticEntry);
  fireEvent.click(within(details).getByRole('button', { name: /^Who/ }));
  expect(screen.getByRole('textbox', { name: 'Search the log…' })).toHaveValue('Synthetic agent');
  fireEvent.click(within(details).getByRole('button', { name: /^Event/ }));
  await waitFor(() => expect(send).toHaveBeenCalledWith({ type: 'workspace/audit', eventType: 'credential.accessed' }));
});

it('names a membership target from the member directory, never the denormalized row name', async () => {
  const client = createWorkspaceClient(vi.fn(async (command: WorkspaceCommand) => command.type === 'workspace/members'
    ? { ok: true as const, data: { items: [{ userId: 'user', displayName: 'Synthetic owner' }, { userId: 'member', displayName: 'Synthetic member' }] } }
    : command.type === 'workspace/agents'
      ? { ok: true as const, data: { items: [] } }
      : { ok: true as const, data: { items: [{ id: 'role', eventType: 'org.member-role-changed', actorType: 'user', userId: 'user', vaultId: null, entryId: null,
        metadata: { memberId: 'member', memberName: 'Stale row name', newRoles: 'Admin' }, createdAt: '2026-11-20T10:00:00Z' }], nextCursor: null } }));
  const { container } = render(<I18nProvider locale="en"><AuditPanel client={client} entries={[]} /></I18nProvider>);
  await waitFor(() => expect(chipTexts(container)).toContain('Synthetic member'));
  expect(container.textContent).not.toContain('Stale row name');
});

it('keeps collapsed details out of keyboard navigation until the row is expanded', async () => {
  const { container } = renderRows([accessRow()]);
  const reason = await screen.findByRole('button', { name: 'Reason' });
  const reveal = container.querySelector<HTMLElement>('.audit-reason-reveal')!;
  expect(reveal.hasAttribute('inert')).toBe(true);
  fireEvent.click(reason);
  expect(reveal.hasAttribute('inert')).toBe(false);
});

it('keeps an unresolved vault distinguishable by its shortened ID', async () => {
  const { container } = renderRows([{ id: 'v', eventType: 'vault.updated', actorType: 'system', vaultId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee', entryId: null, metadata: {}, createdAt: '2026-11-20T10:00:00Z' }]);
  await waitFor(() => expect(chipTexts(container).some((text) => text?.includes('aaaa') && text.includes('eeee'))).toBe(true));
});

it('links Who to a search only when that search keeps the row', async () => {
  const { container } = renderRows([accessRow({ actorType: 'system', agentId: null, agentName: null, reason: 'Synthetic deployment check' })]);
  fireEvent.click(await screen.findByRole('button', { name: 'Reason' }));
  const details = container.querySelector<HTMLElement>('.details-zone')!;
  expect(within(details).queryByRole('button', { name: /^Who/ })).toBeNull();
});

it('asks the member directory for membership targets so it can repair a stale cache', async () => {
  const row: AuditLogItem = { id: 'm', eventType: 'org.member-joined', actorType: 'user', userId: 'user', vaultId: null, entryId: null, metadata: { memberId: 'member' }, createdAt: '2026-11-20T10:00:00Z' };
  const client = createWorkspaceClient(vi.fn(async (command: WorkspaceCommand) => command.type === 'workspace/members' || command.type === 'workspace/agents'
    ? { ok: true as const, data: { items: [] } }
    : { ok: true as const, data: { items: [row], nextCursor: null } }));
  const members = vi.spyOn(client, 'members');
  render(<I18nProvider locale="en"><AuditPanel client={client} entries={[]} /></I18nProvider>);
  await waitFor(() => expect(members).toHaveBeenCalledWith(expect.arrayContaining(['user', 'member'])));
});

it('names an unavailable Entry by its shortened ID, never by its Vault', async () => {
  const { container } = renderRows([{ id: 'd', eventType: 'entry.deleted', actorType: 'system', vaultId: 'vault', entryId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee', metadata: {}, createdAt: '2026-11-20T10:00:00Z' }]);
  await waitFor(() => expect(container.querySelector('.audit-primary p')?.textContent).toMatch(/aaaa.*eeee/));
  expect(container.querySelector('.audit-primary p')?.textContent).not.toContain('Personal');
});

it('opens the agent, Entry and Vault a chip names and leaves attribute chips inert', async () => {
  const onOpenAgent = vi.fn();
  const onOpenEntry = vi.fn();
  const onOpenVault = vi.fn();
  const agent = { agentId: 'agent', name: 'Synthetic agent' };
  const send = vi.fn(async (command: WorkspaceCommand) => command.type === 'workspace/agents'
    ? { ok: true as const, data: { items: [agent] } }
    : command.type === 'workspace/members'
      ? { ok: true as const, data: { items: [] } }
      : { ok: true as const, data: { items: [accessRow()], nextCursor: null } });
  render(<I18nProvider locale="en"><AuditPanel client={createWorkspaceClient(send)} entries={[syntheticEntry]} onOpenAgent={onOpenAgent} onOpenEntry={onOpenEntry} onOpenVault={onOpenVault} /></I18nProvider>);
  fireEvent.click(await screen.findByRole('button', { name: 'Synthetic agent' }));
  expect(onOpenAgent).toHaveBeenCalledWith(agent);
  fireEvent.click(screen.getByRole('button', { name: 'Example' }));
  expect(onOpenEntry).toHaveBeenCalledWith(syntheticEntry);
  fireEvent.click(screen.getByRole('button', { name: 'Personal' }));
  expect(onOpenVault).toHaveBeenCalledWith('vault');
  expect(screen.queryByRole('button', { name: 'Palladin extension' })).toBeNull();
});

it('mounts event details only for the opened row', async () => {
  const { container } = renderRows([accessRow(), accessRow({ id: 'second' })]);
  await waitFor(() => expect(container.querySelectorAll('.audit-event')).toHaveLength(2));
  expect(container.querySelector('.details-zone-grid')).toBeNull();
  fireEvent.click(screen.getAllByRole('button', { name: 'Details' })[1]);
  expect(await screen.findByText('Synthetic deployment check')).toBeInTheDocument();
  expect(container.querySelectorAll('.details-zone-grid')).toHaveLength(1);
});

it('never links a deleted agent or a Vault the extension cannot open', async () => {
  renderRows([accessRow({ vaultId: 'other-vault', entryId: null })], { onOpenAgent: vi.fn(), onOpenVault: vi.fn() });
  fireEvent.click(await screen.findByRole('button', { name: 'Details' }));
  await screen.findByText('Synthetic deployment check');
  expect(screen.queryByRole('button', { name: /other-vault|other-…/ })).toBeNull();
  expect(document.querySelectorAll('.audit-chip-link')).toHaveLength(0);
});
