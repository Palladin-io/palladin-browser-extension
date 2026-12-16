import { listMcpTools, mcpToolAccess, reduceMcpCatalog, type McpListedTool } from '@palladin/crypto';
import type { McpToolView } from '../../shared/workspace/mcp';
import { McpUpstreamError } from './http';
import type { McpToolPages } from './tools-list';
import type { McpCatalogDraft } from './vault';

const MAX_CATALOG_DOCUMENT_BYTES = 1_000_000;
/** The rest of the document; a full list of removed tools is the largest part of it. */
const OTHER_FIELDS_BYTES = 100_000;
const DIGEST_AND_CHANGE_BYTES = 128;

export interface McpToolListing { draft: McpCatalogDraft; listed: McpListedTool[] }

/** The one decision of the core about what exists; `too-large` when a member could not be shown everything. */
export function readToolPages({ messages, protocolVersion }: McpToolPages): McpToolListing {
  try {
    const list = listMcpTools(messages);
    const limit = MAX_CATALOG_DOCUMENT_BYTES - OTHER_FIELDS_BYTES - DIGEST_AND_CHANGE_BYTES * list.tools.length;
    return { listed: list.tools, draft: { protocolVersion, tools: reduceMcpCatalog(list, limit), skippedToolCount: list.skippedToolCount } };
  } catch (error) {
    throw new McpUpstreamError(String(error).includes('mcp-catalog-too-large') ? 'too-large' : 'invalid-response');
  }
}

/** The tools before they are saved, by the server's own hints. */
export function draftToolViews({ tools }: McpCatalogDraft): McpToolView[] {
  return tools.map(tool => {
    const access = mcpToolAccess(tool.annotations);
    return { name: tool.name, description: tool.description, access, serverAccess: access, classifiedByMember: false, recentChange: null,
      descriptionShortened: tool.reduced?.description !== undefined };
  });
}
