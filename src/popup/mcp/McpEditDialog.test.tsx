// @vitest-environment jsdom
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { EntryMetadata } from '../../background/vault/entry-metadata';
import type { WorkspaceCommand, WorkspaceReply } from '../../shared/workspace/commands';
import type { McpServerView } from '../../shared/workspace/mcp';
import { createWorkspaceClient } from '../workspace/client';
import { McpEditDialog } from './McpEditDialog';

const FLOW = 'a0000000-0000-4000-8000-000000000001';
const entry: EntryMetadata = { id: 'mcp-1', vaultId: 'vault-1', vaultName: 'Team', name: 'Analytics', type: 5, host: 'mcp.example.com', updatedAt: '1' };
const keys = ['key-1', 'key-2'].map((id): EntryMetadata => ({ id, vaultId: 'vault-1', vaultName: 'Team', name: `Entry ${id}`, type: 0, updatedAt: '1' }));
const server = (extra: Partial<McpServerView> = {}) => ({
  revision: '4', url: 'https://mcp.example.com/mcp', extraHeaderNames: [] as string[], headerName: null, description: 'Old', authKind: 'oauth', apiKeyEntryId: null, ...extra,
}) as McpServerView;
const withKey = server({ authKind: 'header', headerName: 'Authorization', apiKeyEntryId: 'key-1' });

let allow = true;
beforeEach(() => {
  allow = true;
  HTMLDialogElement.prototype.showModal ??= function showModal() { this.open = true; };
  vi.stubGlobal('chrome', { permissions: { request: vi.fn(async () => allow) } });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

function setup(view: McpServerView, failure: string | null = null) {
  const send = vi.fn(async (command: WorkspaceCommand): Promise<WorkspaceReply> => failure ? { ok: false, code: failure as 'conflict' }
    : { ok: true, data: command.type === 'workspace/mcp-edit-connect' ? { flowId: FLOW } as never : null });
  const handlers = { onClose: vi.fn(), onSaved: vi.fn(), onConnect: vi.fn() };
  render(<McpEditDialog entry={entry} server={view} entries={[entry, ...keys]} client={createWorkspaceClient(send)} {...handlers} />);
  const type = async (label: string, value: string) => { await user.clear(screen.getByLabelText(label)); await user.type(screen.getByLabelText(label), value); };
  const user = userEvent.setup();
  return { send, user, type, commands: () => send.mock.calls.map(([command]) => command), ...handlers };
}

describe('McpEditDialog', () => {
  it('saves a new name and description in place, without naming the icon', async () => {
    const { user, type, commands, onSaved } = setup(server());
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
    await type('Name', 'Reports');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    expect(commands()).toEqual([{ type: 'workspace/mcp-edit', vaultId: 'vault-1', entryId: 'mcp-1', revision: '4', name: 'Reports', description: 'Old' }]);
  });

  it('shows both hosts before the same key goes to a new one', async () => {
    const { user, type, commands } = setup(withKey);
    await type('Server URL', 'https://new.example.com/mcp');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    const dialog = await screen.findByRole('dialog', { name: 'Change the host for Analytics?' });
    expect(dialog).toHaveTextContent('mcp.example.com');
    expect(dialog).toHaveTextContent('The API key will be sent to new.example.com.');
    expect(commands()).toEqual([]);
    await user.click(within(dialog).getByRole('button', { name: 'Save' }));
    expect(commands()).toMatchObject([{ type: 'workspace/mcp-edit', header: { url: 'https://new.example.com/mcp', name: 'Authorization', keyEntryId: 'key-1', confirmedHost: 'new.example.com' } }]);
  });

  it.each([
    ['an API key', withKey, 'Save', 'workspace/mcp-edit'], ['a sign-in', server(), 'Continue', 'workspace/mcp-edit-connect'],
  ] as const)('asks what happens to extra headers before a server with %s moves', async (_name, view, label, type) => {
    const { user, type: fill, commands } = setup({ ...view, extraHeaderNames: ['X-Region', 'X-Auth-Token'] });
    await fill('Server URL', 'https://new.example.com/mcp');
    await user.click(screen.getByRole('button', { name: label }));
    const dialog = await screen.findByRole('dialog', { name: 'Change the host for Analytics?' });
    expect(dialog).toHaveTextContent('X-Region, X-Auth-Token');
    expect(within(dialog).queryByText(/The API key will be sent/) === null).toBe(type === 'workspace/mcp-edit-connect');
    expect(within(dialog).getByRole('button', { name: label })).toBeDisabled();
    expect(commands()).toEqual([]);
    expect(chrome.permissions.request).not.toHaveBeenCalled();
    await user.click(within(dialog).getByRole('button', { name: 'Remove' }));
    await user.click(within(dialog).getByRole('button', { name: label }));
    expect(commands()).toMatchObject([{ type, extraHeaders: 'remove' }]);
  });

  it('goes on to the connect step for a new address of a sign-in', async () => {
    const { user, type, commands, onConnect } = setup(server());
    await type('Server URL', 'https://new.example.com/mcp');
    await user.click(screen.getByRole('button', { name: 'Continue' }));
    await waitFor(() => expect(onConnect).toHaveBeenCalled());
    expect(chrome.permissions.request).toHaveBeenCalledWith({ origins: ['https://new.example.com/*'] });
    expect(commands()).toMatchObject([{ type: 'workspace/mcp-edit-connect', url: 'https://new.example.com/mcp', authKind: 'oauth', revision: '4' }]);
  });

  it('stays open with the typed values when access is refused', async () => {
    allow = false;
    const { user, type, commands, onConnect } = setup(server());
    await type('Server URL', 'https://new.example.com/mcp');
    await user.click(screen.getByRole('button', { name: 'Continue' }));
    expect(await screen.findByText('Allow access to the server to continue')).toBeInTheDocument();
    expect(commands().at(-1)).toEqual({ type: 'workspace/mcp-add-step', flowId: FLOW, action: 'discard' });
    expect(screen.getByLabelText('Server URL')).toHaveValue('https://new.example.com/mcp');
    expect(onConnect).not.toHaveBeenCalled();
  });

  it('names the Agent whose key changed, isolated', async () => {
    const send = vi.fn(async (command: WorkspaceCommand): Promise<WorkspaceReply> => command.type === 'workspace/agents'
      ? { ok: true, data: { items: [{ agentId: 'agent-1', name: 'Build \u202ebot', iconKey: null, iconColor: null }] } }
      : { ok: false, code: 'recipient-changed', agentId: 'agent-1' });
    render(<McpEditDialog entry={entry} server={server()} entries={[entry]} client={createWorkspaceClient(send)} onClose={vi.fn()} onSaved={vi.fn()} onConnect={vi.fn()} />);
    const user = userEvent.setup();
    await user.clear(screen.getByLabelText('Name'));
    await user.type(screen.getByLabelText('Name'), 'Reports');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    const alert = await screen.findByText(/has changed\. Revoke its access first/);
    await waitFor(() => expect(alert.querySelector('bdi')?.textContent).toBe('Build bot'));
  });

  it.each([
    ['conflict', 'Someone changed this server in the meantime. Open it again.'],
    ['forbidden', 'You do not have permission to change this server'],
    ['network', 'Could not save the MCP server'],
  ])('keeps the typed values after %s', async (code, message) => {
    const { user, type, onSaved } = setup(server(), code);
    await type('Name', 'Reports');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByText(message)).toBeInTheDocument();
    expect(screen.getByLabelText('Name')).toHaveValue('Reports');
    expect(onSaved).not.toHaveBeenCalled();
  });

  it('refuses a local address and one whose hidden query would be lost', async () => {
    const { user, type, commands } = setup(server({ url: 'https://mcp.example.com/mcp?tenant=…' }));
    for (const [url, message] of [['https://localhost/mcp', 'Local addresses are not supported'], ['https://mcp.example.com/other?tenant=…', 'Enter the full HTTPS address']] as const) {
      await type('Server URL', url);
      await user.click(screen.getByRole('button', { name: 'Continue' }));
      expect(screen.getByRole('alert')).toHaveTextContent(message);
    }
    expect(commands()).toEqual([]);
  });
});
