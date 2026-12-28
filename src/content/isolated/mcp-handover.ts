import { mcpHandoverRequest, type McpHandoverRequest, type McpHandoverResponse } from '../../shared/messaging/mcp-handover';

/**
 * Passes panel requests to the worker, which alone knows the panel of the active connection. A request that the
 * worker does not answer stays unanswered, so another site learns nothing, not even that the extension exists.
 */
export function startMcpHandoverBridge(page: Window, send: (request: McpHandoverRequest) => void): { answer(response: McpHandoverResponse): void; stop(): void } {
  const asked = new Set<string>();
  const receive = (event: MessageEvent): void => {
    if (page !== page.top || event.source !== page || event.origin !== page.location.origin) return;
    const request = mcpHandoverRequest.safeParse(event.data);
    if (!request.success) return;
    asked.add(request.data.requestId);
    try { send(request.data); } catch { asked.delete(request.data.requestId); }
  };
  page.addEventListener('message', receive);
  return {
    answer: response => { if (asked.delete(response.requestId)) page.postMessage(response, page.location.origin); },
    stop: () => page.removeEventListener('message', receive),
  };
}
