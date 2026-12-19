import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";

const commonPermissions = ["storage", "activeTab", "alarms", "scripting"];

export function validateBuiltManifest(
  root,
  target,
  outputName = target,
  channel = "production",
  sharedUnlockEnvironments = [],
  beta,
) {
  const outputDirectory = resolve(root, "dist", outputName);
  const manifestPath = resolve(outputDirectory, "manifest.json");
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));

  invariant(manifest.manifest_version === 3, `${target}: expected Manifest V3`);
  validateStoreIdentity(manifest, target, beta);
  invariant(manifest.default_locale === "en", `${target}: unexpected default locale`);
  invariant(
    manifest.content_security_policy?.extension_pages
      === "script-src 'self' 'wasm-unsafe-eval'; object-src 'self'; base-uri 'self'; img-src 'self' data: blob:",
    `${target}: unexpected extension-page CSP`,
  );
  for (const locale of ["en", "pl"]) {
    invariant(
      existsSync(resolve(outputDirectory, "_locales", locale, "messages.json")),
      `${target}: missing ${locale} manifest messages`,
    );
  }
  invariant(
    sameSet(manifest.host_permissions, [...new Set([
      target === "safari" ? "http://localhost/*" : "http://localhost:5000/*",
      "https://api.stage.palladin.io/*",
      "https://api.palladin.io/*",
    ])]),
    `${target}: unexpected host permissions`,
  );
  invariant(
    sameSet(manifest.optional_host_permissions, [
      "http://*/*",
      "https://*/*",
    ]),
    `${target}: unexpected optional host permissions`,
  );
  validateContentLoaders(manifest, outputDirectory, target);
  validateCryptoCoreBoundary(manifest, outputDirectory, target);

  validateSharedUnlockRouting(manifest, target, sharedUnlockEnvironments);
  if (target === "chromium") validateChromium(manifest, outputDirectory, channel);
  if (target === "firefox") validateFirefox(manifest, outputDirectory, true);
  if (target === "safari") validateSafari(manifest, outputDirectory, true);
}

function validateContentLoaders(manifest, outputDirectory, target) {
  const scripts = (manifest.content_scripts ?? []).flatMap((entry) => entry.js ?? []);
  const loaders = scripts.filter((path) => typeof path === "string" && path.includes("-loader-"));
  invariant(loaders.length > 0, `${target}: content loaders are missing`);
  for (const path of loaders) {
    const match = path.match(/-content-([0-9a-f]{12})\.js$/);
    invariant(match !== null, `${target}: content loader filename is not byte-bound`);
    const absolute = resolve(outputDirectory, path);
    invariant(existsSync(absolute), `${target}: content loader was not built`);
    const digest = createHash("sha256")
      .update(readFileSync(absolute))
      .digest("hex")
      .slice(0, 12);
    invariant(digest === match?.[1], `${target}: content loader hash does not match its bytes`);
  }
}

/**
 * Content scripts carry no crypto core: their chunks are web-accessible, so a core chunk or
 * the `.wasm` module there would be fetchable by every page.
 */
export function validateCryptoCoreBoundary(manifest, outputDirectory, target, read = (path) => readFileSync(resolve(outputDirectory, path), "utf8")) {
  const resources = (manifest.web_accessible_resources ?? []).flatMap((entry) => entry.resources ?? []);
  invariant(!resources.some((path) => path.endsWith(".wasm")), `${target}: the crypto core is web-accessible`);
  const scripts = [...resources, ...(manifest.content_scripts ?? []).flatMap((entry) => entry.js ?? [])]
    .filter((path) => path.endsWith(".js"));
  invariant(!scripts.some((path) => read(path).includes("palladin_crypto_wasm_bg")),
    `${target}: a content script chunk loads the crypto core`);
}

function validateChromium(manifest, outputDirectory, channel) {
  invariant(manifest.minimum_chrome_version === "120", "chromium: wrong version floor");
  invariant(
    sameSet(manifest.permissions, [
      ...commonPermissions,
      "offscreen",
      "nativeMessaging",
      "sidePanel",
      "webNavigation",
      "identity",
    ]),
    "chromium: unexpected permissions",
  );
  invariant(
    manifest.optional_permissions === undefined,
    "chromium: installed-extension discovery permission leaked in",
  );
  invariant(
    manifest.side_panel?.default_path === "src/side-panel/index.html",
    "chromium: side-panel entry is missing",
  );
  invariant(manifest.sidebar_action === undefined, "chromium: Firefox sidebar leaked in");
  invariant(
    existsSync(resolve(outputDirectory, "src/side-panel/index.html")),
    "chromium: side-panel page was not built",
  );
  validateBackgroundFile(manifest.background?.service_worker, outputDirectory, "chromium");
  validateNativeHostName(outputDirectory, channel);
  invariant(manifest.background?.scripts === undefined, "chromium: unexpected background scripts");
  invariant(
    existsSync(resolve(outputDirectory, "src/offscreen/index.html")),
    "chromium: offscreen clipboard document is missing",
  );
}

export function validateStoreIdentity(manifest, target, beta) {
  invariant(manifest.name === (beta ? "__MSG_extensionBetaName__" : "__MSG_extensionName__"),
    `${target}: unexpected extension name`);
  if (beta) {
    invariant(target === "chromium", "beta: unsupported browser target");
    invariant(manifest.description === "__MSG_extensionBetaDescription__", "beta: missing testing description");
    invariant(Boolean(beta.publicKey) || beta.bootstrap === true, "beta: missing configured public key");
    invariant(manifest.key === (beta.publicKey || undefined), "beta: artifact key differs from build configuration");
  } else if (target === "chromium") {
    invariant(typeof manifest.key === "string", "chromium: missing stable extension key");
  }
}

function validateNativeHostName(outputDirectory, channel) {
  const expected = "io.palladin";
  const rejected = "io.palladin.debug";
  const javascript = javascriptFiles(outputDirectory)
    .map((path) => readFileSync(path, "utf8"))
    .join("\n");
  invariant(
    javascript.includes(JSON.stringify(expected)),
    `chromium: missing ${channel} Native Host name`,
  );
  invariant(
    !javascript.includes(JSON.stringify(rejected)),
    `chromium: ${channel} artifact contains the retired debug Native Host name`,
  );
}

function javascriptFiles(directory) {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = resolve(directory, entry.name);
    if (entry.isDirectory()) return javascriptFiles(path);
    return entry.isFile() && entry.name.endsWith(".js") ? [path] : [];
  });
}

function validateFirefox(manifest, outputDirectory, sharedUnlockConfigured) {
  invariant(manifest.key === undefined, "firefox: Chromium key leaked into manifest");
  invariant(sameSet(manifest.permissions, [...commonPermissions, "identity", ...(sharedUnlockConfigured ? ["webNavigation"] : [])]), "firefox: unexpected permissions");
  invariant(existsSync(resolve(outputDirectory, "src/shared-unlock-bridge/index.html")) === sharedUnlockConfigured,
    "firefox: bridge artifact differs from explicit configuration");
  invariant(
    manifest.optional_permissions === undefined,
    "firefox: installed-extension discovery permission leaked in",
  );
  invariant(
    manifest.background?.service_worker === undefined,
    "firefox: unsupported service worker survived bundling",
  );
  invariant(manifest.side_panel === undefined, "firefox: Chromium side panel leaked in");
  invariant(
    manifest.sidebar_action?.default_panel === "src/side-panel/index.html",
    "firefox: sidebar entry is missing",
  );
  invariant(
    existsSync(resolve(outputDirectory, "src/side-panel/index.html")),
    "firefox: sidebar page was not built",
  );
  invariant(
    Array.isArray(manifest.background?.scripts) && manifest.background.scripts.length === 1,
    "firefox: expected exactly one background script",
  );
  validateBackgroundFile(manifest.background.scripts[0], outputDirectory, "firefox");
  const gecko = manifest.browser_specific_settings?.gecko;
  invariant(gecko?.id === "browser-extension@palladin.io", "firefox: wrong Gecko ID");
  invariant(gecko?.strict_min_version === "140.0", "firefox: wrong version floor");
  invariant(
    sameSet(gecko?.data_collection_permissions?.required, [
      "authenticationInfo",
      "browsingActivity",
    ]),
    "firefox: wrong data collection declaration",
  );
  invariant(
    !existsSync(resolve(outputDirectory, "src/offscreen/index.html")),
    "firefox: Chromium offscreen document leaked into artifact",
  );
}

function validateSafari(manifest, outputDirectory, sharedUnlockConfigured) {
  invariant(manifest.key === undefined, "safari: Chromium key leaked into manifest");
  invariant(sameSet(manifest.permissions, [...commonPermissions, ...(sharedUnlockConfigured ? ["webNavigation"] : [])]), "safari: unexpected permissions");
  invariant(
    manifest.optional_permissions === undefined,
    "safari: installed-extension discovery permission leaked in",
  );
  validateBackgroundFile(manifest.background?.service_worker, outputDirectory, "safari");
  invariant(
    manifest.browser_specific_settings?.safari?.strict_min_version === "16.4",
    "safari: wrong version floor",
  );
  invariant(manifest.side_panel === undefined, "safari: unsupported side panel leaked in");
  invariant(manifest.sidebar_action === undefined, "safari: Firefox sidebar leaked in");
  invariant(
    !existsSync(resolve(outputDirectory, "src/offscreen/index.html")),
    "safari: Chromium offscreen document leaked into artifact",
  );
}

function validateBackgroundFile(path, outputDirectory, target) {
  invariant(typeof path === "string" && path.length > 0, `${target}: background entry is missing`);
  invariant(existsSync(resolve(outputDirectory, path)), `${target}: background entry was not built`);
}

function sameSet(actual, expected) {
  return Array.isArray(actual)
    && actual.length === expected.length
    && expected.every((value) => actual.includes(value));
}

function invariant(condition, message) {
  if (!condition) throw new Error(`Built manifest validation failed: ${message}`);
}

/** Validate routing against explicit build input, never infer authorization from the artifact. */
export function validateSharedUnlockRouting(manifest, target, environments = []) {
  invariant(Array.isArray(environments), "shared unlock: invalid build configuration");
  const bridgePath = "src/shared-unlock-bridge/index.html";
  const criticalResources = ["manifest.json", bridgePath];
  const resourceRoutes = (manifest.web_accessible_resources ?? []).filter(entry =>
    entry.resources?.some(pattern => criticalResources.some(resource =>
      new RegExp("^" + pattern.split("*").map(part => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join(".*") + "$").test(resource))));
  const expected = target === "chromium" ? ["<all_urls>"] : ["http://*/*", "https://*/*"];
  if (target === "safari") {
    const route = manifest.externally_connectable;
    invariant(route && Object.keys(route).join(",") === "matches" && sameSet(route.matches, expected),
      "safari: external route differs from configured hosts");
    invariant(resourceRoutes.length === 0, "safari: unexpected public bridge/manifest route");
    invariant(manifest.permissions?.includes("webNavigation"), "safari: missing navigation permission");
    return;
  }
  if (target === "firefox") {
    invariant(manifest.externally_connectable === undefined, "firefox: Chromium external route leaked in");
    invariant(manifest.permissions?.includes("webNavigation"), "firefox: missing navigation permission");
    invariant(resourceRoutes.length === 1 && criticalResources.every(resource => resourceRoutes[0].resources.includes(resource))
      && resourceRoutes[0].resources.every(resource => criticalResources.includes(resource) || /^assets\/[A-Za-z0-9._-]+\.js$/.test(resource))
      && sameSet(resourceRoutes[0].matches, expected) && resourceRoutes[0].extension_ids === undefined,
      "firefox: bridge/manifest resource route differs from configured hosts");
    return;
  }
  invariant(resourceRoutes.length === 0, "chromium: Firefox bridge/manifest route leaked in");
  const route = manifest.externally_connectable;
  invariant(route && Object.keys(route).sort().join(",") === "accepts_tls_channel_id,ids,matches"
    && sameSet(route.ids, []) && sameSet(route.matches, expected) && route.accepts_tls_channel_id === false,
    "chromium: shared unlock route differs from configured hosts");
  invariant(manifest.permissions?.includes("webNavigation"), "chromium: missing navigation permission");
}
