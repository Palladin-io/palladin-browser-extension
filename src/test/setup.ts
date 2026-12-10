// Registers the jest-dom matchers (`toBeDisabled`, `toHaveValue`, …) on
// Vitest's `expect`. Harmless in the node-env tests (it only extends expect);
// the popup component tests run under jsdom and actually use them.
import "@testing-library/jest-dom/vitest";

// The Secret Key device wrapper (IndexedDB + non-extractable WebCrypto key) in node tests.
import "fake-indexeddb/auto";

// @palladin/crypto 0.19 loads its Rust core from a packaged .wasm file; Node has no bundler URL.
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { init } from "@palladin/crypto";
import { initCryptoCore } from "../shared/crypto/core";

const corePath = join(dirname(createRequire(import.meta.url).resolve("@palladin/crypto")), "palladin_crypto_wasm_bg.wasm");
await init(readFileSync(corePath));
// init() is memoized, so the extension helper resolves to the module loaded above.
await initCryptoCore();
