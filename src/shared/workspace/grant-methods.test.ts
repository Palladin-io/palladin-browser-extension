import { describe, expect, it } from 'vitest';
import { formatGrantMethods, isCredentialDeliveryMask, parseGrantMethods } from './grant-methods';

describe('grant methods', () => {
  it('round-trips every registered method with the backend flag names', () => {
    expect(parseGrantMethods('Get, Exec, Inject, Call, Hermes, Playwright')).toBe(63);
    expect(formatGrantMethods(4 | 16 | 32)).toBe('Inject, Hermes, Playwright');
    expect(formatGrantMethods(8 | 1)).toBe('Get, Call');
  });

  it.each(['', 'Inject, Teleport', 'Inject,', null])('fails closed on %j instead of narrowing', (value) => {
    expect(() => parseGrantMethods(value)).toThrow('Unsupported grant methods');
  });

  it.each([0, 64, 65])('refuses to format the unregistered mask %i', (mask) => {
    expect(() => formatGrantMethods(mask)).toThrow('Unsupported grant methods');
  });

  it('accepts only credential delivery masks without Call', () => {
    expect(isCredentialDeliveryMask(0x37)).toBe(true);
    expect(isCredentialDeliveryMask(16)).toBe(true);
    expect(isCredentialDeliveryMask(4 | 8)).toBe(false);
    expect(isCredentialDeliveryMask(64)).toBe(false);
    expect(isCredentialDeliveryMask(0)).toBe(false);
  });
});
