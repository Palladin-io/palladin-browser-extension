// @vitest-environment jsdom
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { EntryMetadata } from '../../background/vault/entry-metadata';
import type { WorkspaceCommand, WorkspaceReply } from '../../shared/workspace/commands';
import type { McpAddView } from '../../shared/workspace/mcp-add';
import { createWorkspaceClient } from '../workspace/client';
import { McpAddForm } from './McpAddForm';

const FLOW = 'a0000000-0000-4000-8000-000000000001';
const view = (extra: Partial<McpAddView> = {}): McpAddView => ({
  flowId: FLOW, errorAgentId: null, editing: null, previousSignInOrigins: [], step: 'signin', busy: null, error: null, host: 'mcp.example.com', address: 'https://mcp.example.com/mcp', name: 'Example', vaultId: 'vault-1', connection: null,
  signIn: { authorizationServer: 'auth.example.com', scopes: ['mcp'], origins: ['https://auth.example.com'], available: true },
  headerName: 'Authorization', headerOptions: null, hasKey: false, extraHeaderNames: [], tools: null, skippedToolCount: 0, saved: null, ...extra,
});
const apiKey = (extra: Partial<McpAddView> = {}) => view({ step: 'apikey', signIn: null, ...extra });
const keyEntry: EntryMetadata = { id: 'b0000000-0000-4000-8000-000000000002', vaultId: 'vault-1', vaultName: 'Team', name: 'Shared key', type: 0, updatedAt: '1' };

let allow: boolean;
let had: boolean;
const request = vi.fn(async () => allow);
const contains = vi.fn(async () => had);
const remove = vi.fn(async () => true);
beforeEach(() => {
  allow = true; had = false; request.mockClear(); remove.mockClear();
  vi.stubGlobal('chrome', { permissions: { request, contains, remove } });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

function setup(resume: McpAddView | null = null, entries: EntryMetadata[] = []) {
  const worker = { view: resume };
  const send = vi.fn(async (command: WorkspaceCommand): Promise<WorkspaceReply> =>
    command.type === 'workspace/mcp-host-icon' ? { ok: true, data: { icon: null } } : { ok: true, data: worker.view });
  const handlers = { onBack: vi.fn(), onTypeChange: vi.fn(), onSaved: vi.fn() };
  render(<McpAddForm client={createWorkspaceClient(send)} resume={resume} entries={entries} {...handlers} />);
  const sent = (type: WorkspaceCommand['type']) => send.mock.calls.map(([command]) => command).filter(command => command.type === type);
  return { worker, send, sent, user: userEvent.setup(), ...handlers };
}
const click = (user: ReturnType<typeof userEvent.setup>, name: string) => user.click(screen.getByRole('button', { name }));
const paste = async (user: ReturnType<typeof userEvent.setup>, text: string) => { await user.click(screen.getByLabelText('URL or JSON configuration')); await user.paste(text); };

describe('McpAddForm', () => {
  it('asks for the host of the server from the click and follows the worker', async () => {
    const { worker, user, sent } = setup();
    await paste(user, 'https://mcp.example.com:8443/mcp');
    worker.view = view({ step: 'detecting', signIn: null });
    await click(user, 'Continue');
    expect(request).toHaveBeenCalledWith({ origins: ['https://mcp.example.com/*'] });
    expect(sent('workspace/mcp-add-start')).toEqual([{ type: 'workspace/mcp-add-start', source: 'https://mcp.example.com:8443/mcp' }]);
    worker.view = view();
    expect(await screen.findByText('auth.example.com')).toBeInTheDocument();
    worker.view = view({ step: 'waiting' });
    await click(user, 'Connect');
    expect(request).toHaveBeenLastCalledWith({ origins: ['https://auth.example.com/*'] });
    expect(await screen.findByRole('button', { name: 'Reopen window' })).toBeInTheDocument();
  });

  it.each([[false, 1], [true, 0]])('gives back the access of a start that failed, unless it was there before (%s)', async (before, removals) => {
    had = before;
    const { send, user } = setup();
    send.mockImplementation(async (command: WorkspaceCommand) => command.type === 'workspace/mcp-add-start' ? { ok: false, code: 'invalid' } : { ok: true, data: null });
    await paste(user, 'https://mcp.example.com/mcp');
    await click(user, 'Continue');
    await waitFor(() => expect(request).toHaveBeenCalled());
    await waitFor(() => expect(remove).toHaveBeenCalledTimes(removals));
    if (removals) expect(remove).toHaveBeenCalledWith({ origins: ['https://mcp.example.com/*'] });
  });

  it.each([
    ['http://mcp.example.com/mcp', 'Enter an HTTPS URL or an mcpServers configuration'],
    ['https://localhost:3000/mcp', 'Local addresses are not supported'],
    ['{"mcpServers":{"a":{"command":"npx"}}}', 'This configuration has no remote server'],
  ])('explains %s without sending it anywhere', async (source, message) => {
    const { user, sent } = setup();
    await paste(user, source);
    await click(user, 'Continue');
    expect(screen.getByRole('alert')).toHaveTextContent(message);
    expect(sent('workspace/mcp-add-start')).toEqual([]);
    expect(request).not.toHaveBeenCalled();
  });

  it('shows the masked address of an offer and asks for access only after Continue', async () => {
    const { worker, user, sent } = setup(view({ step: 'offered', signIn: null, address: 'https://mcp.example.com/mcp?tenant=…' }));
    expect(screen.getByText('mcp.example.com')).toBeInTheDocument();
    expect(screen.getByText('https://mcp.example.com/mcp?tenant=…')).toBeInTheDocument();
    expect(request).not.toHaveBeenCalled();
    expect(sent('workspace/mcp-add-step')).toEqual([]);
    worker.view = view();
    await click(user, 'Continue');
    expect(request).toHaveBeenCalledWith({ origins: ['https://mcp.example.com/*'] });
    expect(sent('workspace/mcp-add-step')).toEqual([{ type: 'workspace/mcp-add-step', flowId: FLOW, action: 'accept-offer' }]);
    expect(await screen.findByText('auth.example.com')).toBeInTheDocument();
  });

  it('drops the flow when the member refuses access', async () => {
    const { worker, user, sent } = setup();
    allow = false;
    await paste(user, 'https://mcp.example.com/mcp');
    worker.view = view({ step: 'detecting', signIn: null });
    await click(user, 'Continue');
    expect(await screen.findByText('Allow access to the server to continue')).toBeInTheDocument();
    expect(sent('workspace/mcp-add-step')).toEqual([{ type: 'workspace/mcp-add-step', flowId: FLOW, action: 'discard' }]);
    expect(screen.getByLabelText('URL or JSON configuration')).toHaveValue('https://mcp.example.com/mcp');
  });

  it('resumes a step, tests an existing key of the same Vault and names only that Entry', async () => {
    const { worker, user, sent } = setup(apiKey({ extraHeaderNames: ['X-Region'] }), [keyEntry, { ...keyEntry, id: 'other', vaultId: 'vault-2', name: 'Elsewhere' }]);
    expect(screen.getByText('X-Region')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Test connection' })).toBeDisabled();
    await click(user, 'Existing key');
    expect(screen.queryByText('Elsewhere')).not.toBeInTheDocument();
    worker.view = apiKey({ step: 'apikey-ok' });
    await click(user, 'Test connection');
    expect(sent('workspace/mcp-add-test')).toEqual([{ type: 'workspace/mcp-add-test', flowId: FLOW, headerName: 'Authorization', keyEntryId: keyEntry.id }]);
    expect(await screen.findByText('Connection OK')).toBeInTheDocument();
    await click(user, 'New key');
    expect(screen.queryByText('Connection OK')).not.toBeInTheDocument();
  });

  it('can test a key that only the worker still has', async () => {
    const { user, sent } = setup(apiKey({ hasKey: true }));
    await click(user, 'Test connection');
    expect(sent('workspace/mcp-add-test')).toEqual([{ type: 'workspace/mcp-add-test', flowId: FLOW, headerName: 'Authorization' }]);
  });

  it('needs a choice between several key headers', async () => {
    setup(apiKey({ headerName: '', headerOptions: ['X-Api-Key', 'X-Auth-Token'] }));
    expect(screen.getByRole('button', { name: 'Test connection' })).toBeDisabled();
    expect(screen.getByText('Choose header')).toBeInTheDocument();
  });

  it('saves under the name of the member and opens the new Entry', async () => {
    const tool = { name: 'query-run', description: 'Run', access: 'read', serverAccess: 'read', classifiedByMember: false, recentChange: null, descriptionShortened: false } as const;
    const { worker, user, sent, onSaved } = setup(view({ step: 'tools', tools: [tool] }));
    expect(screen.getByText('query-run')).toBeInTheDocument();
    await user.clear(screen.getByLabelText('Name'));
    await user.type(screen.getByLabelText('Name'), 'Analytics ');
    const saved = { vaultId: 'vault-1', entryId: 'entry-1' };
    worker.view = view({ step: 'tools', tools: [], saved });
    await click(user, 'Save entry');
    await waitFor(() => expect(onSaved).toHaveBeenCalledWith(saved));
    expect(sent('workspace/mcp-add-save')).toEqual([{ type: 'workspace/mcp-add-save', flowId: FLOW, name: 'Analytics', keyLabel: 'Analytics API key' }]);
  });

  it('refers to the panel where the browser opens no sign-in window', () => {
    setup(view({ signIn: { authorizationServer: 'auth.example.com', scopes: [], origins: [], available: false } }));
    expect(screen.getByText('Sign in from the web panel or the CLI')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Connect' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Use API key instead' })).toBeInTheDocument();
  });

  it.each([['Back'], ['Cancel']])('%s discards the draft in the worker', async name => {
    const { user, sent, onBack } = setup(apiKey());
    await click(user, name);
    expect(onBack).toHaveBeenCalledOnce();
    expect(sent('workspace/mcp-add-step')).toEqual([{ type: 'workspace/mcp-add-step', flowId: FLOW, action: 'discard' }]);
  });
});
