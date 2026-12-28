// @vitest-environment jsdom
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { WorkspaceCommand, WorkspaceReply } from '../../shared/workspace/commands';
import type { McpScope, McpServerView, McpToolView } from '../../shared/workspace/mcp';
import { createWorkspaceClient } from '../workspace/client';
import { McpGrantScopeForm } from './McpGrantScopeForm';

const ids = { vaultId: 'a0000000-0000-4000-8000-000000000001', entryId: 'a0000000-0000-4000-8000-000000000002', grantId: 'a0000000-0000-4000-8000-000000000003' };
const tool = (name: string, access: McpToolView['access']) => ({ name, access }) as McpToolView;
const tools = [tool('list-issues', 'read'), tool('create-issue', 'write'), tool('delete-issue', 'destructive')];

afterEach(() => { cleanup(); });

function setup(scope: McpScope, extra: Partial<McpServerView> = {}, failure = false) {
  const send = vi.fn(async (command: WorkspaceCommand): Promise<WorkspaceReply> => {
    if (command.type === 'workspace/mcp-server') return { ok: true, data: { url: 'https://mcp.example.com/mcp', olderThanSeen: false, tools, ...extra } as McpServerView };
    if (command.type === 'workspace/mcp-grant-scope-view') return { ok: true, data: { scope } };
    return failure ? { ok: false, code: 'conflict' } : { ok: true, data: null };
  });
  const onChanged = vi.fn();
  render(<McpGrantScopeForm client={createWorkspaceClient(send)} {...ids} onChanged={onChanged} />);
  const changes = () => send.mock.calls.map(([command]) => command).filter(command => command.type === 'workspace/mcp-grant-scope');
  return { user: userEvent.setup(), onChanged, changes };
}

describe('McpGrantScopeForm', () => {
  it('saves another scope for the same access, and only a changed one', async () => {
    const { user, onChanged, changes } = setup({ kind: 'readOnly' });
    expect(await screen.findByText('mcp.example.com')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
    await user.click(screen.getByRole('combobox', { name: 'Scope' }));
    await user.click(screen.getByRole('option', { name: 'Selected tools' }));
    expect(screen.getByRole('checkbox', { name: 'list-issues' })).toBeChecked();
    await user.click(screen.getByRole('checkbox', { name: 'create-issue' }));
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(onChanged).toHaveBeenCalledOnce());
    expect(changes()).toEqual([{ type: 'workspace/mcp-grant-scope', ...ids, scope: { kind: 'selected', tools: ['list-issues', 'create-issue'] } }]);
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
  });

  it('saves no empty selection and says when a change failed', async () => {
    const { user, changes } = setup({ kind: 'selected', tools: ['list-issues'] }, {}, true);
    await user.click(await screen.findByRole('checkbox', { name: 'list-issues' }));
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
    await user.click(screen.getByRole('checkbox', { name: 'delete-issue' }));
    await user.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not change the scope. Try again.');
    expect(changes()).toHaveLength(1);
  });

  it('changes nothing from data older than this device has seen', async () => {
    setup({ kind: 'all' }, { olderThanSeen: true });
    expect(await screen.findByRole('combobox', { name: 'Scope' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
  });
});
