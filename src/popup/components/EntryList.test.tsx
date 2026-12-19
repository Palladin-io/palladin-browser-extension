// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { EntryList } from './EntryList';
import type { EntryMetadata } from '../../background/vault/entry-metadata';
import type { VaultClient } from '../vault/client';

afterEach(cleanup);
it('shows accounts on the same host as separate selectable rows, with current-site entries first', () => {
  const entries: EntryMetadata[] = ['Alpha', 'Beta', 'Other'].map((name, index) => ({
    id: String(index), vaultId: 'vault', vaultName: 'Personal', name, type: 1, updatedAt: '',
    urlDomain: index < 2 ? 'example.test' : 'other.test',
  }));
  const onSelect = vi.fn();
  render(<EntryList client={{} as VaultClient} entries={entries} priorityEntries={[entries[1]!]} onSelect={onSelect} />);
  const buttons = screen.getAllByRole('button');
  expect(buttons).toHaveLength(3);
  expect(buttons[0]).toHaveTextContent('Beta');
  fireEvent.click(screen.getByRole('button', { name: /Alpha/ }));
  expect(onSelect).toHaveBeenCalledWith(entries[0]);
});

it('marks only the MCP server that needs a new sign-in', () => {
  const server = (id: string): EntryMetadata => ({ id, vaultId: 'vault', vaultName: 'Team', name: id, type: 5, host: 'mcp.example.com', updatedAt: '' });
  render(<EntryList client={{} as VaultClient} entries={[server('broken'), server('healthy')]} needsReconnect={new Set(['vault:broken'])} />);
  expect(screen.getByRole('button', { name: /^broken/ })).toHaveTextContent('Reconnect');
  expect(screen.getByRole('button', { name: /^healthy/ })).not.toHaveTextContent('Reconnect');
});

it('shows an MCP server by its host, without a state chip or a secret action', () => {
  const server: EntryMetadata = { id: 'mcp', vaultId: 'vault', vaultName: 'Team', name: 'Analytics', type: 5, host: 'mcp.example.com', updatedAt: '' };
  const onSelect = vi.fn();
  render(<EntryList client={{} as VaultClient} entries={[server]} selectedId="vault:mcp" onSelect={onSelect} />);
  const row = screen.getByRole('button');
  expect(row).toHaveTextContent('Analyticsmcp.example.com');
  expect(row).toHaveAttribute('aria-pressed', 'true');
  expect(row.querySelector('.lucide-server')).not.toBeNull();
  expect(row.querySelector('.grant-status')).toBeNull();
  fireEvent.click(row);
  expect(onSelect).toHaveBeenCalledWith(server);
});
