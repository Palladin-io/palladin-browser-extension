import { describe, expect, it } from "vitest";
import { validateCryptoCoreBoundary, validateSharedUnlockRouting, validateStoreIdentity } from "./validate-built-manifest.mjs";

describe("built store identity gate", () => {
  const beta = { name: "__MSG_extensionBetaName__", description: "__MSG_extensionBetaDescription__", key: "beta-public-key" };
  it("requires the beta artifact to match independent build configuration", () => {
    expect(() => validateStoreIdentity(beta, "chromium", { publicKey: beta.key })).not.toThrow();
    expect(() => validateStoreIdentity(beta, "chromium", { publicKey: "different-public-key" })).toThrow();
    expect(() => validateStoreIdentity(beta, "chromium")).toThrow();
    expect(() => validateStoreIdentity(beta, "firefox", { publicKey: beta.key })).toThrow();
  });
  it("allows an absent beta key only during unpublished item registration", () => {
    const bootstrap = { ...beta, key: undefined };
    expect(() => validateStoreIdentity(bootstrap, "chromium", { bootstrap: true })).not.toThrow();
    expect(() => validateStoreIdentity(bootstrap, "chromium", { bootstrap: false })).toThrow();
    expect(() => validateStoreIdentity(beta, "chromium", { bootstrap: true })).toThrow();
  });
});
const environments = [{ apiUrl: "https://api.example.test", webOrigin: "https://app.example.test:8443" }];
const manifest = { permissions: ["webNavigation"], externally_connectable: {
  ids: [], matches: ["<all_urls>"], accepts_tls_channel_id: false,
} };
describe("built shared unlock routing gate", () => {
  const safari = { permissions: ["webNavigation"], externally_connectable: { matches: ["http://*/*", "https://*/*"] } };
  it("accepts the independently configured Safari route without Chromium identity fields", () => {
    expect(() => validateSharedUnlockRouting(safari, "safari", environments)).not.toThrow();
    expect(() => validateSharedUnlockRouting(safari, "safari")).not.toThrow();
    expect(() => validateSharedUnlockRouting(safari, "chromium", environments)).toThrow();
  });
  it.each([{ ids: ["*"] }, { matches: ["https://*/*"] }, { matches: ["https://other.test/*"] },
    { accepts_tls_channel_id: false }, { unexpected: true },
  ])("rejects widened or substituted Safari routing %#", patch => {
    expect(() => validateSharedUnlockRouting({ ...safari, externally_connectable: { ...safari.externally_connectable, ...patch } }, "safari", environments)).toThrow();
  });
  it("rejects Safari without navigation authority or with an exposed manifest", () => {
    expect(() => validateSharedUnlockRouting({ ...safari, permissions: [] }, "safari", environments)).toThrow();
    expect(() => validateSharedUnlockRouting({ ...safari, web_accessible_resources: [{ resources: ["manifest.json"], matches: ["<all_urls>"] }] }, "safari", environments)).toThrow();
  });
  const firefox = { permissions: ["webNavigation"], web_accessible_resources: [{
    resources: ["manifest.json", "src/shared-unlock-bridge/index.html"], matches: ["http://*/*", "https://*/*"],
  }] };
  it("accepts only the explicitly configured Firefox bridge and canonical manifest", () => {
    expect(() => validateSharedUnlockRouting(firefox, "firefox", environments)).not.toThrow();
    expect(() => validateSharedUnlockRouting(firefox, "firefox")).not.toThrow();
    expect(() => validateSharedUnlockRouting(firefox, "chromium", environments)).toThrow();
  });
  it.each([
    { resources: ["*"] }, { resources: ["manifest.json", "src/*"] }, { matches: ["<all_urls>"] },
    { matches: ["https://other.example.test/*"] }, { extension_ids: ["*"] },
  ])("rejects widened Firefox resource routing %#", patch => {
    expect(() => validateSharedUnlockRouting({ ...firefox, web_accessible_resources: [{ ...firefox.web_accessible_resources[0], ...patch }] }, "firefox", environments)).toThrow();
  });
  it("rejects a second public route to the canonical manifest", () => {
    expect(() => validateSharedUnlockRouting({ ...firefox, web_accessible_resources: [
      ...firefox.web_accessible_resources, { resources: ["manifest.*"], matches: ["<all_urls>"] },
    ] }, "firefox", environments)).toThrow();
  });
  it("checks the generated manifest against independent build configuration", () => {
    expect(() => validateSharedUnlockRouting(manifest, "chromium", environments)).not.toThrow();
  });
  it.each(["chromium", "firefox", "safari"])("rejects missing dynamic transport on %s", target => {
    expect(() => validateSharedUnlockRouting({ permissions: [] }, target)).toThrow();
  });
  it.each(["firefox", "safari"])("does not activate %s through Chromium configuration", target => {
    expect(() => validateSharedUnlockRouting(manifest, target, environments)).toThrow();
  });
  it.each([{ ids: ["*"] }, { matches: ["https://*/*"] }, { matches: ["https://other.example.test/*"] },
    { matches: [...manifest.externally_connectable.matches, "http://app.example.test/*"] },
    { accepts_tls_channel_id: true }, { unexpected: true },
  ])("rejects widened or altered route %#", patch => {
    expect(() => validateSharedUnlockRouting({ ...manifest, externally_connectable: { ...manifest.externally_connectable, ...patch } }, "chromium", environments)).toThrow();
  });
  it("requires navigation authority with the external route", () => {
    expect(() => validateSharedUnlockRouting({ ...manifest, permissions: [] }, "chromium", environments)).toThrow();
  });
});

describe("built crypto core boundary", () => {
  const files: Record<string, string> = {
    "assets/content.js": "import('./shared.js')",
    "assets/shared.js": "export const ok = 1",
    "assets/core.js": "new URL('palladin_crypto_wasm_bg-abc.wasm', import.meta.url)",
  };
  const read = (path: string) => files[path]!;
  const built = (resources: string[]) => ({
    content_scripts: [{ js: ["assets/content.js"] }],
    web_accessible_resources: [{ resources }],
  });
  it("accepts content chunks without the core", () => {
    expect(() => validateCryptoCoreBoundary(built(["assets/shared.js"]), "", "chromium", read)).not.toThrow();
  });
  it("rejects a web-accessible core module or a content chunk that loads it", () => {
    expect(() => validateCryptoCoreBoundary(built(["assets/palladin_crypto_wasm_bg-abc.wasm"]), "", "chromium", read)).toThrow(/web-accessible/);
    expect(() => validateCryptoCoreBoundary(built(["assets/core.js"]), "", "chromium", read)).toThrow(/content script chunk/);
  });
});
