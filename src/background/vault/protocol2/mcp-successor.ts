import { currentVaultPlaintext, mcpCheckMemberSecretSuccessor, wipe } from '@palladin/crypto'

type MemberSecretV1 = currentVaultPlaintext.MemberSecretV1

/** The keys of an MCP server stay, or one state key rotation renews the state and policy keys. Call it before anything of `next` is sealed. */
export function assertMcpSuccessor(previous: MemberSecretV1, next: MemberSecretV1): void {
  if (previous.entryType !== 'mcp' && next.entryType !== 'mcp') return
  const [before, after] = [previous, next].map(value => currentVaultPlaintext.encodeMemberSecret(value))
  try {
    mcpCheckMemberSecretSuccessor(before!, after!)
  } finally {
    wipe(before!)
    wipe(after!)
  }
}
