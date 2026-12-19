// @vitest-environment jsdom
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it, vi } from 'vitest';
import type { VaultClient } from '../vault/client';
import { EntryFields } from './EntryFields';
import type { WorkspaceClient } from './client';

it('copies the whole passkey as CXF, reveals only its key and warns only while it is visible', async () => {
  const warning = 'Anyone with this key can sign in to this account.';
  const send = vi.fn(async (command: { type: string }) => command.type === 'workspace/detail'
    ? { fields: [{ id: 'passkey.privateKey', label: '', type: 'concealed', value: null }] }
    : { value: command.type === 'workspace/passkey-cxf' ? '{"synthetic":"cxf"}' : 'synthetic-key' });
  const armClipboardClear = vi.fn(async () => {});
  const user = userEvent.setup();
  const write = vi.spyOn(navigator.clipboard, 'writeText');
  render(<EntryFields client={{ send } as unknown as WorkspaceClient} vaultClient={{ armClipboardClear } as unknown as VaultClient} vaultId="vault" entryId="entry" />);
  await user.click(await screen.findByRole('button', { name: 'Copy passkey' }));
  expect(send).toHaveBeenCalledWith({ type: 'workspace/passkey-cxf', vaultId: 'vault', entryId: 'entry' });
  expect(write).toHaveBeenCalledWith('{"synthetic":"cxf"}');
  expect(armClipboardClear).toHaveBeenCalledOnce();
  expect(screen.queryByText(warning)).not.toBeInTheDocument();
  await user.click(screen.getByRole('button', { name: 'Show' }));
  expect(await screen.findByText('synthetic-key')).toBeInTheDocument();
  expect(screen.getByText(warning)).toBeInTheDocument();
  await user.click(screen.getByRole('button', { name: 'Hide' }));
  expect(screen.queryByText(warning)).not.toBeInTheDocument();
});

it.each([['ML-DSA-65', 'Post-quantum (ML-DSA-65)'], ['ES256', 'Standard (ES256)']])('names the %s signature kind and offers no copy for it', async (algorithm, text) => {
  const send = vi.fn(async () => ({ fields: [
    { id: 'passkey.algorithm', label: '', type: 'text', value: algorithm },
    { id: 'passkey.createdAt', label: '', type: 'text', value: new Date().toISOString() },
  ], signIn: { status: 'unsupported' } }));
  render(<EntryFields client={{ send } as unknown as WorkspaceClient} vaultClient={{} as VaultClient} vaultId="vault" entryId="entry" />);
  expect(await screen.findByText(text)).toBeInTheDocument();
  expect(screen.getByText('now')).toBeInTheDocument();
  expect(screen.queryByRole('button')).not.toBeInTheDocument();
});
