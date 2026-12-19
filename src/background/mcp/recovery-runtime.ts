/** Holds only a Palladin origin and a time. It is asked again after 30 days, when the server may have been updated. */
export function refusedRecovery(apiUrl: () => string): { refused(): Promise<boolean>; refuse(): Promise<void> } {
  const key = () => `palladin.mcp.recovery-refused.${new URL(apiUrl()).origin}`;
  return {
    refused: async () => {
      const at = (await chrome.storage.local.get(key()))[key()];
      return typeof at === 'number' && Date.now() - at < 30 * 24 * 60 * 60_000;
    },
    refuse: () => chrome.storage.local.set({ [key()]: Date.now() }),
  };
}
