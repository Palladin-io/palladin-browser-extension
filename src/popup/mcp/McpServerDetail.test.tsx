// @vitest-environment jsdom
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { EntryMetadata } from '../../background/vault/entry-metadata';
import type { WorkspaceCommand, WorkspaceReply } from '../../shared/workspace/commands';
import type { McpServerView, McpToolView } from '../../shared/workspace/mcp';
import type { VaultClient } from '../vault/client';
import { createWorkspaceClient } from '../workspace/client';
import { McpServerDetail } from './McpServerDetail';

afterEach(cleanup);

const entry: EntryMetadata = { id: 'mcp-1', vaultId: 'vault-1', vaultName: 'Team', name: 'Analytics', type: 5, host: 'mcp.example.com', updatedAt: '1' };
const key: EntryMetadata = { id: 'key-1', vaultId: 'vault-1', vaultName: 'Team', name: 'Analytics key', type: 0, updatedAt: '1' };
const tool = (name: string, extra: Partial<McpToolView> = {}): McpToolView => ({
  name, description: `About ${name}`, access: 'read', serverAccess: 'read', classifiedByMember: false, recentChange: null, descriptionShortened: false, ...extra,
});
const view = (extra: Partial<McpServerView> = {}): McpServerView => ({
  viewId: 'view-1', description: null, authKind: 'oauth', connectionState: 'connected', lastRefreshedAt: null, autoRefresh: true, apiKeyEntryId: null, signInEntryId: null,
  agentsCanReconnect: true, autoApproveToolChanges: true, canChangePolicy: true, tools: [tool('query-run')], skippedToolCount: 0, ...extra,
});

function setup(first: McpServerView) {
  const server = { current: first, fail: false };
  const send = vi.fn(async (command: WorkspaceCommand): Promise<WorkspaceReply> => {
    if (command.type === 'workspace/mcp-server') return { ok: true, data: structuredClone(server.current) };
    if (server.fail) return { ok: false, code: 'conflict' };
    if (command.type === 'workspace/mcp-setting') server.current = { ...server.current, viewId: 'view-2', [command.setting]: command.enabled };
    return { ok: true, data: null };
  });
  const handlers = { onBack: vi.fn(), onGrants: vi.fn(), onLogs: vi.fn(), onOpenEntry: vi.fn() };
  render(<McpServerDetail entry={entry} entries={[entry, key]} client={createWorkspaceClient(send)} vaultClient={{} as VaultClient} {...handlers} />);
  return { server, send, user: userEvent.setup(), ...handlers };
}
const field = (label: string) => screen.getByText(label).parentElement!;

describe('McpServerDetail', () => {
  it('shows the connection and links the API key Entry, without sharing it', async () => {
    const { user, onOpenEntry, onGrants, onLogs } = setup(view({ authKind: 'header', apiKeyEntryId: 'key-1', connectionState: 'reconnectRequired', autoRefresh: null }));
    expect(await screen.findByText('API key', { selector: 'small + *' })).toBeInTheDocument();
    expect(field('Host')).toHaveTextContent('mcp.example.com');
    expect(within(field('Status')).getByText('Reconnect required')).toHaveAttribute('data-attention', 'true');
    expect(field('Last refresh')).toHaveTextContent('Never');
    expect(screen.queryByText('No automatic refresh')).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Analytics key' }));
    expect(onOpenEntry).toHaveBeenCalledWith(key);
    await user.click(screen.getByRole('button', { name: 'Agent access' }));
    await user.click(screen.getByRole('button', { name: 'Logs' }));
    expect([onGrants.mock.calls.length, onLogs.mock.calls.length]).toEqual([1, 1]);
    expect(screen.queryByRole('button', { name: /share/i })).not.toBeInTheDocument();
  });

  it('shortens the ID of a linked Entry that is not in the list and names a sign-in that cannot renew', async () => {
    setup(view({ signInEntryId: '3a5e0000-0000-4000-8000-0000000000a7', autoRefresh: false }));
    expect(await screen.findByText('3a5e0000…0000a7')).toBeInTheDocument();
    expect(screen.getByText('No automatic refresh')).toBeInTheDocument();
  });

  it('saves a setting at once for the state on the screen', async () => {
    const { user, send } = setup(view());
    const toggle = await screen.findByRole('switch', { name: 'Auto-approve tool changes' });
    await user.click(toggle);
    expect(send).toHaveBeenCalledWith({ type: 'workspace/mcp-setting', vaultId: 'vault-1', entryId: 'mcp-1', viewId: 'view-1', setting: 'autoApproveToolChanges', enabled: false });
    await waitFor(() => expect(toggle).toHaveAttribute('aria-checked', 'false'));
    await waitFor(() => expect(toggle).toBeEnabled());
    await user.click(screen.getByRole('switch', { name: 'Agents can reconnect' }));
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ viewId: 'view-2', setting: 'agentsCanReconnect', enabled: false }));
  });

  it('keeps the previous value with a message when a setting is not saved', async () => {
    const { user, server } = setup(view());
    server.fail = true;
    const toggle = await screen.findByRole('switch', { name: 'Agents can reconnect' });
    await user.click(toggle);
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not save the setting. Try again.');
    await waitFor(() => expect(toggle).toBeEnabled());
    expect(toggle).toHaveAttribute('aria-checked', 'true');
  });

  it('is read-only for a member who may not change the policy', async () => {
    setup(view({ canChangePolicy: false }));
    for (const toggle of await screen.findAllByRole('switch')) expect(toggle).toBeDisabled();
  });

  it('keeps the Entry usable and deletable when the server cannot be loaded', async () => {
    const deleteEntry = vi.fn(async () => undefined);
    render(<McpServerDetail entry={entry} entries={[]} client={createWorkspaceClient(async () => ({ ok: false, code: 'internal' }))}
      vaultClient={{ deleteEntry } as unknown as VaultClient} onBack={vi.fn()} onGrants={vi.fn()} onLogs={vi.fn()} onOpenEntry={vi.fn()} />);
    expect(await screen.findByRole('alert')).toHaveTextContent('[internal]');
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Delete Entry' }));
    await user.click(screen.getByRole('button', { name: 'Move to Recently Deleted' }));
    expect(deleteEntry).toHaveBeenCalledWith('vault-1', 'mcp-1');
    expect(await screen.findByRole('status')).toBeInTheDocument();
  });
});
