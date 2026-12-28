import { GRANT_CREDENTIAL_DELIVERY_METHODS, GRANT_METHODS } from '@palladin/crypto';

type GrantMethodName = keyof typeof GRANT_METHODS;
const API_NAMES: Record<GrantMethodName, string> = {
  get: 'Get', exec: 'Exec', inject: 'Inject', call: 'Call', hermes: 'Hermes', playwright: 'Playwright',
};
const REGISTERED = Object.values(GRANT_METHODS).reduce((mask, bit) => mask | bit, 0);

export const BROWSER_CHANNELS = GRANT_METHODS.hermes | GRANT_METHODS.playwright;

/** Parses the backend's `GrantMethods` flag names. An unknown or empty name fails closed instead of narrowing the mask. */
export function parseGrantMethods(value: string | null | undefined): number {
  const names = (value ?? '').split(',').map((name) => name.trim().toLowerCase());
  if (names.some((name) => !Object.hasOwn(GRANT_METHODS, name))) throw new TypeError('Unsupported grant methods');
  return names.reduce((mask, name) => mask | GRANT_METHODS[name as GrantMethodName], 0);
}

export function formatGrantMethods(mask: number): string {
  if (!mask || (mask & ~REGISTERED) !== 0) throw new TypeError('Unsupported grant methods');
  return (Object.keys(GRANT_METHODS) as GrantMethodName[])
    .filter((name) => mask & GRANT_METHODS[name])
    .map((name) => API_NAMES[name])
    .join(', ');
}

/** A granular or Script grant delivers a credential; Call belongs only to FULL and MCP access. */
export const isCredentialDeliveryMask = (mask: number): boolean =>
  mask !== 0 && (mask & ~GRANT_CREDENTIAL_DELIVERY_METHODS) === 0;
