import { z } from 'zod';

/** The web panel offers an MCP server to the extension. Any script of the page can send this, so it carries no secret and starts nothing. */
export const MCP_HANDOVER_CHANNEL = 'palladin.mcp.handover.v1';

const requestId = z.string().uuid();
const channel = z.literal(MCP_HANDOVER_CHANNEL);
export const mcpHandoverRequest = z.discriminatedUnion('type', [
  z.strictObject({ channel, type: z.literal('status'), requestId }),
  z.strictObject({ channel, type: z.literal('add'), requestId, server: z.strictObject({ url: z.string().min(1).max(2048), name: z.string().min(1).max(256) }) }),
  z.strictObject({ channel, type: z.literal('open'), requestId, vaultId: z.string().uuid(), entryId: z.string().uuid(), purpose: z.enum(['reconnect', 'edit']) }),
]);
export type McpHandoverRequest = z.infer<typeof mcpHandoverRequest>;

export const mcpHandoverResponse = z.strictObject({
  channel, type: z.literal('response'), requestId, status: z.enum(['ready', 'accepted', 'locked', 'unavailable']),
});
export type McpHandoverResponse = z.infer<typeof mcpHandoverResponse>;
export type McpHandoverStatus = McpHandoverResponse['status'];
