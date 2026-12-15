import { describe, expect, it } from "vitest";

import type { Connection } from "@shared/config/connection";
import { panelAuthority } from "./panel-authority";

const connection = (apiUrl: string, webUrl: string): Connection =>
  ({ name: "Self-hosted", apiUrl, webUrl, sharedUnlockEnabled: true, allowHttp: false });

describe("extension connect panel authority", () => {
  it("uses the packaged pair on a fresh install", () => {
    expect(panelAuthority(undefined, "https://api.palladin.io", "https://api.palladin.io/", "https://palladin.io"))
      .toEqual({ apiUrl: "https://api.palladin.io", apiOrigin: "https://api.palladin.io", webOrigin: "https://palladin.io" });
  });

  it("uses only the active saved connection once one exists", () => {
    const active = connection("https://api.example.test", "https://app.example.test/panel");
    expect(panelAuthority(active, "https://api.example.test", "https://api.palladin.io", "https://palladin.io"))
      .toEqual({ apiUrl: "https://api.example.test", apiOrigin: "https://api.example.test", webOrigin: "https://app.example.test" });
  });

  it("has no panel for a legacy API-only setting or an API base URL with a path", () => {
    expect(panelAuthority(undefined, "https://legacy.example.test", "https://api.palladin.io", "https://palladin.io")).toBeNull();
    const prefixed = connection("https://example.test/api", "https://example.test");
    expect(panelAuthority(prefixed, "https://example.test/api", "https://api.palladin.io", "https://palladin.io")).toBeNull();
  });
});
