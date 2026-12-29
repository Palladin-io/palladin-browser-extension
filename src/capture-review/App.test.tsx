// @vitest-environment jsdom
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { CaptureFrameApp } from './App';
import type { CaptureFrameConnection } from './frame-connection';
import type { SecretCaptureResult } from '../background/capture/secret-coordinator';
import { SHARE_SAVE_FRAME_CHANNEL, type ShareSaveReview } from '../shared/messaging/share-save';

it('loads and saves only the scoped capture, then removes all secret editor fields', async () => {
  const review: SecretCaptureResult = { status: 'review', id: 'candidate', origin: 'https://example.test', candidate: { kind: 'key', value: 'synthetic-capture-secret' }, vaults: [{ id: 'vault', name: 'Personal', isDefault: true }] };
  const send = vi.fn<CaptureFrameConnection['send']>(async command => command.type === 'save' ? { status: 'saved' } : review);
  const connection: CaptureFrameConnection = { kind: 'secret', apiUrl: null, send, ready: vi.fn(), failed: vi.fn(), resize: vi.fn(), close: vi.fn() };
  const runtimeSend = vi.fn();
  vi.stubGlobal('chrome', { runtime: { sendMessage: runtimeSend } });
  try {
    render(<CaptureFrameApp connection={connection} />);
    expect(await screen.findByRole('heading', { name: 'Palladin.io' })).toBeVisible();
    const save = await screen.findByRole('button', { name: 'Save key' });
    expect(screen.queryByRole('button', { name: 'Review' })).toBeNull();
    fireEvent.click(save);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Done' })).toBeVisible());
    expect(document.querySelector('input,textarea')).toBeNull();
    expect(document.body.textContent).not.toContain('synthetic-capture-secret');
    expect(send.mock.calls.map(([command]) => command.type)).toEqual(['get', 'save']);
    expect(runtimeSend).not.toHaveBeenCalled();
    expect(screen.getByRole('status')).toHaveTextContent('Saved');
    expect(connection.close).not.toHaveBeenCalled();
    fireEvent.animationEnd(document.querySelector('.capture-countdown')!);
    expect(connection.close).toHaveBeenCalledTimes(1);
  } finally { vi.unstubAllGlobals(); }
});
it('signals failed initialization without mounting a generic popup', async () => {
  const connection: CaptureFrameConnection = { kind: 'login', apiUrl: null, send: vi.fn().mockRejectedValue(new Error('gone')), ready: vi.fn(), failed: vi.fn(), resize: vi.fn(), close: vi.fn() };
  render(<CaptureFrameApp connection={connection} />);
  await waitFor(() => expect(connection.failed).toHaveBeenCalledOnce());
  expect(screen.queryByRole('button', { name: 'Settings' })).toBeNull();
  expect(connection.ready).not.toHaveBeenCalled();
});
const shareReview = (entryType: ShareSaveReview['entryType'], account?: string): ShareSaveReview => ({ title: 'Nordlys Bank', entryType,
  ...(account ? { account } : {}), vaults: [{ id: '22222222-2222-4222-8222-222222222222', name: 'Personal' }] });
function shareConnection(review: ShareSaveReview, saved: 'saved' | 'failed' = 'saved') {
  const send = vi.fn<CaptureFrameConnection['send']>(async command => command.type === 'get' ? { status: 'share', review }
    : command.type === 'save' ? { status: saved } : { status: 'dismissed' });
  return { kind: 'share', apiUrl: null, send, ready: vi.fn(), failed: vi.fn(), resize: vi.fn(), close: vi.fn() } satisfies CaptureFrameConnection;
}
it.each([
  ['passkey', 'Save shared passkey'], ['credential', 'Save shared login'], ['key', 'Save shared key'],
  ['script', 'Save shared script'], ['creditCard', 'Save shared payment card'],
] as const)('names the shared %s in a one-line title without a source line or countdown', async (entryType, title) => {
  render(<CaptureFrameApp connection={shareConnection(shareReview(entryType))} />);
  expect(await screen.findByRole('heading', { name: title })).toBeVisible();
  expect(document.querySelector('.capture-review-heading p')).toBeNull();
  expect(document.querySelector('.capture-countdown')).toBeNull();
});
it('shows the account of a shared login, saves to the chosen Vault and closes on Done', async () => {
  const connection = shareConnection(shareReview('credential', 'alice@example.test'));
  render(<CaptureFrameApp connection={connection} />);
  expect(await screen.findByText('alice@example.test')).toBeVisible();
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('Saved'));
  expect(connection.send).toHaveBeenLastCalledWith({ channel: SHARE_SAVE_FRAME_CHANNEL, type: 'save', vaultId: '22222222-2222-4222-8222-222222222222' });
  expect(connection.close).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'Done' }));
  expect(connection.close).toHaveBeenCalledOnce();
});
it('keeps a failed shared save open for a retry and cancels the handoff on Cancel', async () => {
  const connection = shareConnection(shareReview('key'), 'failed');
  render(<CaptureFrameApp connection={connection} />);
  expect(await screen.findByText('Key')).toBeVisible();
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('Could not save. Try again.');
  expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled();
  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
  await waitFor(() => expect(connection.close).toHaveBeenCalledOnce());
  expect(connection.send).toHaveBeenLastCalledWith({ channel: SHARE_SAVE_FRAME_CHANNEL, type: 'cancel' });
});
