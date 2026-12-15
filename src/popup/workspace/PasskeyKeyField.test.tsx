// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, it, vi } from 'vitest';
import type { VaultClient } from '../vault/client';
import { WorkspaceClientError, type WorkspaceClient } from './client';
import { PasskeyKeyField } from './PasskeyKeyField';

afterEach(cleanup);
const warning = 'Anyone with this key can sign in to this account.';
function setup() {
  const send = vi.fn(async (command: { masterPassword: string }) => {
    if (command.masterPassword !== 'demo') throw new WorkspaceClientError('wrong-password');
    return { value: 'synthetic-key' };
  });
  const armClipboardClear = vi.fn(async () => {});
  const user = userEvent.setup();
  render(<PasskeyKeyField client={{ send } as unknown as WorkspaceClient} vaultClient={{ armClipboardClear } as unknown as VaultClient} vaultId="vault" entryId="entry" />);
  return { send, armClipboardClear, user };
}

it('reveals the key with its warning only after the right master password', async () => {
  const { send, user } = setup();
  await user.click(screen.getByRole('button', { name: 'Show' }));
  expect(send).not.toHaveBeenCalled();
  const password = screen.getByLabelText('Master password');
  await user.type(password, 'nope{Enter}');
  expect(await screen.findByRole('alert')).toHaveTextContent('Incorrect master password.');
  expect(screen.queryByText(warning)).not.toBeInTheDocument();
  await user.clear(password);
  await user.type(password, 'demo{Enter}');
  expect(await screen.findByText('synthetic-key')).toBeInTheDocument();
  expect(screen.getByText(warning)).toBeInTheDocument();
  expect(screen.queryByLabelText('Master password')).not.toBeInTheDocument();
  await user.click(screen.getByRole('button', { name: 'Hide' }));
  expect(screen.queryByText('synthetic-key')).not.toBeInTheDocument();
  expect(screen.queryByText(warning)).not.toBeInTheDocument();
});

it('copies without showing the key and arms the clipboard wipe', async () => {
  const { armClipboardClear, user } = setup();
  const write = vi.spyOn(navigator.clipboard, 'writeText');
  await user.click(screen.getByRole('button', { name: /Copy private key/ }));
  await user.type(screen.getByLabelText('Master password'), 'demo{Enter}');
  expect(await screen.findByText(warning)).toBeInTheDocument();
  expect(write).toHaveBeenCalledWith('synthetic-key');
  expect(armClipboardClear).toHaveBeenCalledOnce();
  expect(screen.queryByText('synthetic-key')).not.toBeInTheDocument();
});
