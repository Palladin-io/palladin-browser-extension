// @vitest-environment jsdom
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import type { VaultClient } from '../vault/client';
import { createWorkspaceClient, WorkspaceClientError } from '../workspace/client';
import { EntryDetail } from './EntryDetail';

function renderDetail(client: VaultClient, onShares = vi.fn(), onEdit = vi.fn(async () => undefined)) {
  return render(<EntryDetail
    client={client}
    entry={{ id: 'entry-1', vaultId: 'vault-1', vaultName: 'Personal', name: 'Example login', type: 1, urlDomain: 'example.com', updatedAt: '' }}
    workspaceClient={createWorkspaceClient(async command => ({ ok: true, data: command.type === 'workspace/audit' || command.type === 'workspace/members' ? { items: [], nextCursor: null } : { revision: '1', fields: [] } }))}
    onBack={vi.fn()} onGrants={vi.fn()} onLogs={vi.fn()} onShares={onShares} onEdit={onEdit}
  />);
}

describe("EntryDetail deletion", () => {
  it("requires confirmation, permits cancellation and prevents duplicate deletion", async () => {
    let finish!: () => void;
    const deleteEntry = vi.fn(() => new Promise<void>((resolve) => { finish = resolve; }));
    const client = { deleteEntry, credentialUsername: vi.fn(async () => ""), totp: vi.fn(async () => null) } as unknown as VaultClient;
    const user = userEvent.setup();
    renderDetail(client);
    await user.click(screen.getByRole("button", { name: "Delete Entry" }));
    expect(deleteEntry).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(deleteEntry).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "Delete Entry" }));
    await user.click(screen.getByRole("button", { name: "Move to Recently Deleted" }));
    expect(deleteEntry).toHaveBeenCalledWith("vault-1", "entry-1");
    expect(screen.getByRole("button", { name: "Deleting..." })).toBeDisabled();
    finish();
    expect(await screen.findByRole("status")).toHaveTextContent("Entry moved to Recently Deleted");
    expect(screen.queryByRole("button", { name: "Log in" })).not.toBeInTheDocument();
  });

  it("keeps the Entry available when deletion fails", async () => {
    const client = { deleteEntry: vi.fn(async () => { throw new Error("unavailable"); }), credentialUsername: vi.fn(async () => ""), totp: vi.fn(async () => null) } as unknown as VaultClient;
    const user = userEvent.setup();
    renderDetail(client);
    await user.click(screen.getByRole("button", { name: "Delete Entry" }));
    await user.click(screen.getByRole("button", { name: "Move to Recently Deleted" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Couldn't delete the Entry");
    expect(screen.getByRole("button", { name: "Log in" })).toBeInTheDocument();
  });
});

it('keeps Share creation separate from the shared-link list', async () => {
  const onShares = vi.fn();
  const client = { credentialUsername: vi.fn(async () => ''), totp: vi.fn(async () => null) } as unknown as VaultClient;
  const user = userEvent.setup();
  renderDetail(client, onShares);
  await user.click(screen.getByRole('button', { name: 'Share history' }));
  expect(onShares).toHaveBeenCalledOnce();
  await user.click(screen.getAllByRole('button', { name: 'Share' }).at(-1)!);
  expect(screen.getByRole('button', { name: 'Create link' })).toBeInTheDocument();
  expect(onShares).toHaveBeenCalledOnce();
});

it('loads recent activity for the selected Entry and opens its Logs', async () => {
  const onLogs = vi.fn();
  const send = vi.fn(async (command: { type: string }) => ({ ok: true as const, data: command.type === 'workspace/audit'
    ? { items: [], nextCursor: 'older' } : command.type === 'workspace/members' ? { items: [] } : { revision: '1', fields: [] } }));
  render(<EntryDetail client={{ credentialUsername: vi.fn(async () => ''), totp: vi.fn(async () => null) } as unknown as VaultClient}
    entry={{ id: 'entry-1', vaultId: 'vault-1', vaultName: 'Personal', name: 'Example', type: 1, updatedAt: '' }}
    workspaceClient={createWorkspaceClient(send)} onBack={vi.fn()} onGrants={vi.fn()} onLogs={onLogs} onEdit={vi.fn()} />);
  await userEvent.click(await screen.findByRole('button', { name: 'Show more' }));
  expect(send).toHaveBeenCalledWith({ type: 'workspace/audit', entryId: 'entry-1', vaultId: 'vault-1' });
  expect(onLogs).toHaveBeenCalledOnce();
});

it('offers QR scanning inside the selected Credential', () => {
  renderDetail({ credentialUsername: vi.fn(async () => ''), totp: vi.fn(async () => null) } as unknown as VaultClient);
  expect(screen.getByRole('button', { name: 'Scan authenticator QR code' })).toBeInTheDocument();
});

it('keeps an unsupported Entry deletable without reading, sharing or granting it', async () => {
  const send = vi.fn(async () => ({ ok: true as const, data: null }));
  const deleteEntry = vi.fn(async () => undefined);
  const user = userEvent.setup();
  render(<EntryDetail client={{ deleteEntry } as unknown as VaultClient} workspaceClient={createWorkspaceClient(send)} onBack={vi.fn()} onGrants={vi.fn()} onLogs={vi.fn()} onShares={vi.fn()} onEdit={vi.fn()}
    entry={{ id: 'entry-1', vaultId: 'vault-1', vaultName: 'Personal', name: 'Company VPN', type: -1, updatedAt: '' }} />);
  expect(screen.getByText('Update the extension to open this Entry.')).toBeInTheDocument();
  expect(screen.getAllByRole('button').map(button => button.textContent)).toEqual(['Back', 'Delete Entry']);
  expect(send).not.toHaveBeenCalled();
  await user.click(screen.getByRole('button', { name: 'Delete Entry' }));
  await user.click(screen.getByRole('button', { name: 'Move to Recently Deleted' }));
  expect(deleteEntry).toHaveBeenCalledWith('vault-1', 'entry-1');
});

it('offers a passkey its details, logs, web panel and deletion, but no login, sharing or Agent access', async () => {
  const send = vi.fn(async (command: { type: string }) => ({ ok: true as const, data: command.type === 'workspace/detail'
    ? { fields: [{ id: 'passkey.rpId', label: '', type: 'text' as const, value: 'nordlys.example' }] } : { items: [], nextCursor: null } }));
  render(<EntryDetail client={{} as VaultClient} workspaceClient={createWorkspaceClient(send)} onBack={vi.fn()} onGrants={vi.fn()} onLogs={vi.fn()} onShares={vi.fn()} onEdit={vi.fn()}
    entry={{ id: 'entry-1', vaultId: 'vault-1', vaultName: 'Personal', name: 'Nordlys Bank', type: 4, username: 'alice@example.com', urlDomain: 'nordlys.example', updatedAt: '' }} />);
  expect(await screen.findByText('nordlys.example')).toBeInTheDocument();
  for (const name of ['Logs', 'Open web panel', 'Delete Entry']) expect(screen.getByRole('button', { name })).toBeEnabled();
  for (const name of ['Log in', 'Fill', 'Edit entry', 'Share', 'Share history', 'Agent access', 'Scan authenticator QR code'])
    expect(screen.queryByRole('button', { name })).not.toBeInTheDocument();
});

it('offers a bank account filling and sharing, but no Agent access', async () => {
  const send = vi.fn(async (command: { type: string }) => ({ ok: true as const, data: command.type === 'workspace/detail'
    ? { fields: [{ id: 'bankAccount.iban', label: '', type: 'text' as const, value: 'PL61109010140000071219812874' }] } : command.type === 'workspace/field' ? { value: 'PL61109010140000071219812874' } : { items: [], nextCursor: null } }));
  render(<EntryDetail client={{} as VaultClient} workspaceClient={createWorkspaceClient(send)} onBack={vi.fn()} onGrants={vi.fn()} onLogs={vi.fn()} onShares={vi.fn()} onEdit={vi.fn()}
    entry={{ id: 'entry-1', vaultId: 'vault-1', vaultName: 'Personal', name: 'Main', type: 7, username: 'PL61 •••• 2874', updatedAt: '' }} />);
  expect(await screen.findByText('PL61 1090 1014 0000 0712 1981 2874')).toBeInTheDocument();
  for (const name of ['Fill', 'Share', 'Share history', 'Logs', 'Delete Entry']) expect(screen.getAllByRole('button', { name })[0]).toBeEnabled();
  expect(screen.queryByRole('button', { name: 'Agent access' })).not.toBeInTheDocument();
  const copy = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue();
  await userEvent.setup({ writeToClipboard: false }).click(screen.getByRole('button', { name: /copy/i }));
  expect(copy).toHaveBeenCalledWith('PL61109010140000071219812874');
});

it.each([
  ['edit-in-panel', 'This entry can only be edited in the web panel'],
  ['forbidden', 'You do not have permission to edit this entry'],
  ['network', 'Could not load this view. Try again.'],
])('says why the edit form does not open (%s)', async (code, message) => {
  renderDetail({ credentialUsername: vi.fn(async () => ''), totp: vi.fn(async () => null) } as unknown as VaultClient, vi.fn(), vi.fn(async () => { throw new WorkspaceClientError(code); }));
  await userEvent.click(screen.getByRole('button', { name: 'Edit entry' }));
  expect(await screen.findByRole('alert')).toHaveTextContent(message);
  expect(screen.getByRole('button', { name: 'Edit entry' })).toBeEnabled();
});
