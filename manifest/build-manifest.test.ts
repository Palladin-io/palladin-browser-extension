import { createHash, generateKeyPairSync } from "node:crypto";
import { describe, expect, it } from "vitest";

import {
  BUILD_TARGETS,
  buildManifest,
  resolveBuildTarget,
  type BuildTarget,
} from "./build-manifest";

// The plugin consumes a loose manifest shape; these tests read the generated
// values as a bag of known fields so platform invariants stay explicit.
interface Manifest {
  manifest_version: number;
  version?: string;
  name: string;
  default_locale?: string;
  key?: string;
  background?: {
    service_worker?: string;
    scripts?: string[];
    type?: string;
  };
  externally_connectable?: { ids: string[]; matches: string[]; accepts_tls_channel_id: boolean };
  permissions?: string[];
  optional_permissions?: string[];
  host_permissions?: string[];
  optional_host_permissions?: string[];
  content_security_policy?: { extension_pages?: string };
  content_scripts?: Array<{ matches: string[]; js: string[]; world?: string }>;
  web_accessible_resources?: Array<{ resources: string[]; matches: string[] }>;
  minimum_chrome_version?: string;
  side_panel?: { default_path?: string };
  sidebar_action?: {
    default_title?: string;
    default_panel?: string;
    default_icon?: Record<string, string>;
  };
  browser_specific_settings?: {
    gecko?: {
      id?: string;
      strict_min_version?: string;
      data_collection_permissions?: { required?: string[] };
    };
    safari?: { strict_min_version?: string };
  };
}

const manifests = Object.fromEntries(
  BUILD_TARGETS.map((target) => [target, buildManifest(target) as unknown as Manifest]),
) as Record<BuildTarget, Manifest>;

describe("Chrome Web Store stable", () => {
  const publicKey = generateKeyPairSync("rsa", { modulusLength: 2048 }).publicKey
    .export({ format: "der", type: "spki" }).toString("base64");
  it("uses the assigned store identity without changing local development or permissions", () => {
    const release = buildManifest("chromium", [], undefined, publicKey);
    expect(release).toEqual({ ...manifests.chromium, key: publicKey });
    expect(buildManifest("chromium")).toEqual(manifests.chromium);
  });
  it.each(["", "invalid", publicKey + "\n", manifests.chromium.key])(
    "rejects missing, malformed, noncanonical or development keys", key => {
      expect(() => buildManifest("chromium", [], undefined, key)).toThrow();
    });
  it("rejects a stable key on another target or a beta build", () => {
    expect(() => buildManifest("firefox", [], undefined, publicKey)).toThrow();
    expect(() => buildManifest("safari", [], undefined, publicKey)).toThrow();
    expect(() => buildManifest("chromium", [], { runNumber: 1, bootstrap: true }, publicKey)).toThrow();
  });
});

describe("Chrome Web Store beta", () => {
  const publicKey = generateKeyPairSync("rsa", { modulusLength: 2048 }).publicKey
    .export({ format: "der", type: "spki" }).toString("base64");
  it("has a separate identity, localized beta label and monotonic CI version", () => {
    const first = buildManifest("chromium", [], { publicKey, runNumber: 65535, bootstrap: false });
    const next = buildManifest("chromium", [], { publicKey, runNumber: 65536, bootstrap: false }) as unknown as Manifest;
    expect(first).toMatchObject({ name: "__MSG_extensionBetaName__", description: "__MSG_extensionBetaDescription__",
      key: publicKey, version: "0.0.0.65535" });
    expect(next.version).toBe("0.0.1.0");
    expect(next.permissions).toEqual(manifests.chromium.permissions);
  });
  it("omits the stable identity only for a beta bootstrap", () => {
    expect(buildManifest("chromium", [], { runNumber: 1, bootstrap: true })).not.toHaveProperty("key");
    expect(() => buildManifest("chromium", [], { runNumber: 1, bootstrap: false })).toThrow();
    expect(() => buildManifest("chromium", [], { runNumber: 1, publicKey: manifests.chromium.key, bootstrap: false })).toThrow();
  });
  it.each([0, 1.5, 4294967296])("rejects invalid beta sequence %s", runNumber => {
    expect(() => buildManifest("chromium", [], { runNumber, publicKey, bootstrap: false })).toThrow();
  });
  it("rejects a malformed public key or a different browser target", () => {
    expect(() => buildManifest("chromium", [], { runNumber: 1, publicKey: "invalid", bootstrap: false })).toThrow();
    expect(() => buildManifest("firefox", [], { runNumber: 1, publicKey, bootstrap: false })).toThrow();
  });
});

describe("buildManifest (shared)", () => {
  it.each(BUILD_TARGETS)("builds a valid %s MV3 manifest", (target) => {
    const manifest = manifests[target];
    expect(manifest.manifest_version).toBe(3);
    expect(manifest.name).toBe("__MSG_extensionName__");
    expect(manifest.default_locale).toBe("en");
    expect(manifest.background?.service_worker).toBeTruthy();
    expect(manifest.background?.type).toBe("module");
    expect(manifest.host_permissions).toEqual([
      target === "safari" ? "http://localhost/*" : "http://localhost:5000/*",
      "https://api.stage.palladin.io/*",
      "https://api.palladin.io/*",
    ]);
    expect(manifest.optional_host_permissions).toEqual([
      "http://*/*",
      "https://*/*",
    ]);
    expect(manifest.content_security_policy?.extension_pages).toBe(
      "script-src 'self' 'wasm-unsafe-eval'; object-src 'self'; base-uri 'self'; img-src 'self' data: blob:",
    );
    expect(manifest.content_security_policy?.extension_pages).not.toMatch(
      /(?:^|\s)'unsafe-eval'(?:\s|;|$)/,
    );

    const worlds = (manifest.content_scripts ?? []).map(
      (contentScript) => contentScript.world ?? "ISOLATED",
    );
    expect(worlds).toContain("MAIN");
    expect(worlds).toContain("ISOLATED");
  });

  it("resolves only the declared build targets", () => {
    expect(resolveBuildTarget(undefined)).toBe("chromium");
    expect(BUILD_TARGETS).toEqual(["chromium", "firefox", "safari"]);
    expect(resolveBuildTarget("firefox")).toBe("firefox");
    expect(resolveBuildTarget("safari")).toBe("safari");
    expect(() => resolveBuildTarget("opera")).toThrow(/Unknown build target/);
  });

  it("rejects an unknown build target at the manifest boundary", () => {
    // @ts-expect-error - exercising the runtime guard with an invalid target
    expect(() => buildManifest("webkit")).toThrow(/Unknown build target/);
  });
});

describe("buildManifest (chromium)", () => {
  const manifest = manifests.chromium;

  it("keeps one Chromium-family identity and compatibility floor", () => {
    expect(manifest.key).toBeTruthy();
    const digest = createHash("sha256")
      .update(Buffer.from(manifest.key ?? "", "base64"))
      .digest()
      .subarray(0, 16);
    const extensionId = [...digest]
      .map((byte) => String.fromCharCode(97 + (byte >> 4), 97 + (byte & 15)))
      .join("");
    // The native-host allowlist and signed session transcript depend on this ID.
    expect(extensionId).toBe("hmljnknogdeonphikmeofcbkikmpokba");
    expect(manifest.minimum_chrome_version).toBe("120");
    expect(manifest.browser_specific_settings).toBeUndefined();
  });

  it("requests the Chromium-only offscreen permission", () => {
    // The service worker has no clipboard, so Chromium's timed wipe runs in a
    // short-lived offscreen document. It grants no host or data access.
    expect(new Set(manifest.permissions)).toEqual(
      new Set([
        "storage",
        "activeTab",
        "alarms",
        "offscreen",
        "nativeMessaging",
        "webNavigation",
        "scripting",
        "sidePanel",
        "identity",
      ]),
    );
  });

  it("does not request installed-extension discovery access", () => {
    expect(manifest.optional_permissions).toBeUndefined();
  });

  it("declares the browser-owned side panel without replacing the quick popup", () => {
    expect(manifest.side_panel).toEqual({ default_path: "src/side-panel/index.html" });
    expect(manifest.sidebar_action).toBeUndefined();
  });
});

describe("buildManifest (firefox)", () => {
  const manifest = manifests.firefox;

  it("declares the Firefox background fallback, stable ID, and version floor", () => {
    expect(manifest.key).toBeUndefined();
    expect(manifest.background?.scripts).toEqual(["src/background/index.ts"]);
    expect(manifest.browser_specific_settings?.gecko).toMatchObject({
      id: "browser-extension@palladin.io",
      strict_min_version: "140.0",
      data_collection_permissions: {
        required: ["authenticationInfo", "browsingActivity"],
      },
    });
  });

  it("does not request Chromium-only offscreen or native messaging permissions", () => {
    expect(new Set(manifest.permissions)).toEqual(
      new Set(["storage", "activeTab", "alarms", "scripting", "webNavigation", "identity"]),
    );
  });

  it("does not request installed-extension discovery access", () => {
    expect(manifest.optional_permissions).toBeUndefined();
  });

  it("declares Firefox's native sidebar over the shared panel entrypoint", () => {
    expect(manifest.side_panel).toBeUndefined();
    expect(manifest.sidebar_action).toMatchObject({
      default_title: "__MSG_extensionActionTitle__",
      default_panel: "src/side-panel/index.html",
      default_icon: {
        "16": "icons/icon-16.png",
        "32": "icons/icon-32.png",
        "48": "icons/icon-48.png",
        "128": "icons/icon-128.png",
      },
    });
  });
});

describe("buildManifest (safari)", () => {
  const manifest = manifests.safari;

  it("declares the Safari compatibility floor without a Chromium identity", () => {
    expect(manifest.key).toBeUndefined();
    expect(manifest.browser_specific_settings?.safari?.strict_min_version).toBe("16.4");
  });

  it("keeps the popup because Safari has no equivalent side-panel adapter", () => {
    expect(manifest.side_panel).toBeUndefined();
    expect(manifest.sidebar_action).toBeUndefined();
  });

  it("does not request Chromium-only offscreen or native messaging permissions", () => {
    expect(new Set(manifest.permissions)).toEqual(
      new Set(["storage", "activeTab", "alarms", "scripting", "webNavigation"]),
    );
  });

  it("does not expose installed-extension discovery on Safari", () => {
    expect(manifest.optional_permissions).toBeUndefined();
  });
});

describe("configured Chromium shared-unlock route", () => {
  const pairs = [{ apiUrl: "https://api.example.test", webOrigin: "https://app.example.test:8443" }];
  it("routes dynamic domains while retaining the worker authorization boundary", () => {
    const configured = buildManifest("chromium", pairs) as unknown as Manifest;
    expect(configured.permissions).toContain("webNavigation");
    expect(configured.externally_connectable).toEqual({ ids: [], matches: ["<all_urls>"], accepts_tls_channel_id: false });
    expect((buildManifest("chromium") as unknown as Manifest).permissions).toContain("webNavigation");
    expect((buildManifest("chromium") as unknown as Manifest).externally_connectable).toEqual(configured.externally_connectable);
  });
  it("gives configured Firefox its own exact-host resource and private bridge route", () => {
    const configured = buildManifest("firefox", pairs) as unknown as Manifest;
    expect(configured.externally_connectable).toBeUndefined();
    expect(configured.permissions).toContain("webNavigation");
    expect(configured.web_accessible_resources).toEqual([{ resources: ["src/capture-review/index.html"], matches: ["https://*/*"] }, { resources: ["manifest.json", "src/shared-unlock-bridge/index.html"],
      matches: ["http://*/*", "https://*/*"] }]);
    expect(configured.content_scripts?.at(-1)).toEqual({ matches: ["http://*/*", "https://*/*"],
      js: ["src/content/shared-unlock-firefox.ts"], run_at: "document_start", all_frames: false });
    expect(manifests.firefox.web_accessible_resources).toEqual(configured.web_accessible_resources);
    expect(manifests.firefox.permissions).toContain("webNavigation");
  });
  it("gives configured Safari native external messaging and exact Web host access", () => {
    const configured = buildManifest("safari", pairs) as unknown as Manifest;
    expect(configured.permissions).toContain("webNavigation");
    expect(configured.permissions).not.toContain("tabs");
    expect(configured.permissions).not.toContain("nativeMessaging");
    expect(configured.permissions).not.toContain("offscreen");
    expect(configured.key).toBeUndefined();
    expect(configured.externally_connectable).toEqual({ matches: ["http://*/*", "https://*/*"] });
    expect(configured.host_permissions).not.toContain("https://app.example.test/*");
    expect(configured.web_accessible_resources).toEqual([{ resources: ["src/capture-review/index.html"], matches: ["https://*/*"] }]);
    expect(manifests.safari.permissions).toContain("webNavigation");
    expect(manifests.safari.externally_connectable).toEqual(configured.externally_connectable);
    expect(manifests.safari.host_permissions).not.toContain("https://app.example.test/*");
  });
  it("normalizes Safari host-pattern ports without changing other platforms", () => {
    expect(manifests.safari.host_permissions).toContain("http://localhost/*");
    expect(manifests.safari.host_permissions).not.toContain("http://localhost:5000/*");
    expect(manifests.chromium.host_permissions).toContain("http://localhost:5000/*");
    expect(manifests.firefox.host_permissions).toContain("http://localhost:5000/*");
  });
});
