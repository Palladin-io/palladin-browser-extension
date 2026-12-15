import type { LocalStorageArea } from "../config/server-config-store";
import type { ExtensionConnectMarkers } from "./receiver";

export const TUTORIAL_COMPLETED_KEY = "palladin.extension-connect.v1.tutorial-completed";
export const DECLINED_ACCOUNT_KEY = "palladin.extension-connect.v1.declined-account";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Public, value-free markers: a completed tutorial and the account declined with "Not my account". */
export class ExtensionConnectMarkerStore implements ExtensionConnectMarkers {
  constructor(private readonly area: LocalStorageArea) {}

  async tutorialCompleted(): Promise<boolean> {
    return (await this.area.get(TUTORIAL_COMPLETED_KEY))[TUTORIAL_COMPLETED_KEY] === true;
  }

  completeTutorial(): Promise<void> {
    return this.area.set({ [TUTORIAL_COMPLETED_KEY]: true });
  }

  async declinedAccountId(): Promise<string | null> {
    const value = (await this.area.get(DECLINED_ACCOUNT_KEY))[DECLINED_ACCOUNT_KEY];
    return typeof value === "string" && UUID.test(value) ? value : null;
  }

  decline(accountId: string): Promise<void> {
    if (!UUID.test(accountId)) return Promise.reject(new Error("Invalid account ID"));
    return this.area.set({ [DECLINED_ACCOUNT_KEY]: accountId });
  }

  clearDeclined(): Promise<void> {
    return this.area.remove(DECLINED_ACCOUNT_KEY);
  }
}
