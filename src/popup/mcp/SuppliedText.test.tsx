// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import type { EntryMetadata } from '../../background/vault/entry-metadata';
import type { McpToolView } from '../../shared/workspace/mcp';
import { McpChangeDialog } from './McpChangeDialog';
import { McpServerRow } from './McpServerRow';
import { McpToolBrowser } from './McpToolBrowser';
import { plainText } from './SuppliedText';

afterEach(cleanup);
// Right-to-left override and isolates, as a name could carry them to look like another host.
const SPOOF = 'Analytics ‮moc.elpmaxe‬ ⁦x⁩‏';
const CLEAN = 'Analytics moc.elpmaxe x';

describe('text an Agent or a server chose', () => {
  it('loses its direction controls', () => { expect(plainText(SPOOF)).toBe(CLEAN); });

  it('is isolated in the server row, the tool list and the account dialog', () => {
    HTMLDialogElement.prototype.showModal ??= function showModal() { this.open = true; };
    const entry: EntryMetadata = { id: 'mcp-1', vaultId: 'vault-1', vaultName: 'Team', name: SPOOF, type: 5, host: 'mcp.example.com', updatedAt: '1' };
    const tool: McpToolView = { name: SPOOF, description: SPOOF, access: 'read', serverAccess: 'read', classifiedByMember: false, recentChange: null, descriptionShortened: false };
    render(<>
      <McpServerRow entry={entry} selected={false} needsReconnect={false} />
      <McpToolBrowser tools={[tool]} skippedToolCount={0} titleId="tools" />
      <McpChangeDialog title="Change" confirmLabel="Change" busy={false} current={{ label: 'Current', value: SPOOF }} next={{ label: 'New', value: 'b@example.invalid' }}
        onConfirm={() => undefined} onCancel={() => undefined} />
    </>);
    const isolated = [...document.querySelectorAll('bdi')].filter(node => node.textContent === CLEAN);
    expect(isolated).toHaveLength(4);
    expect(document.body.textContent).not.toMatch(/[‪-‮⁦-⁩‎‏]/);
    expect(screen.getByText('mcp.example.com').closest('bdi')).toBeNull();
  });
});
