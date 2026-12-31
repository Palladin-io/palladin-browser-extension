import { describe, expect, it } from 'vitest';
import { formatIban, isBic, isIban, isRegisteredIban, maskIban, normalizeIban } from './iban';

const IBAN = 'PL61109010140000071219812874';
describe('IBAN', () => {
  it('normalizes what people type and paste', () => {
    expect(normalizeIban(' pl61 1090-1014\u00a00000 0712 1981 2874 ')).toBe(IBAN);
    expect(formatIban(IBAN)).toBe('PL61 1090 1014 0000 0712 1981 2874');
    expect(maskIban(formatIban(IBAN))).toBe('PL61 •••• 2874');
  });
  it('accepts published examples of several countries', () => {
    for (const iban of [IBAN, 'DE89370400440532013000', 'GB29NWBK60161331926819', 'NO9386011117947', 'MT84MALT011000012345MTLCAST001S']) expect(isIban(iban)).toBe(true);
  });
  it.each(['PL61109010140000071219812875', IBAN.slice(0, -1), `${IBAN}0`, 'pl61109010140000071219812874', '61109010140000071219812874', ''])('refuses %s', value => {
    expect(isIban(value)).toBe(false);
  });
  it('never detects a country outside the registry, but lets the user type it', () => {
    const digits = '00001234567890123';
    const check = [...Array(97).keys()].map(n => `QQ${String(n + 2).padStart(2, '0')}${digits}`).find(isIban)!;
    expect(isIban(check)).toBe(true);
    expect(isRegisteredIban(check)).toBe(false);
  });
  it('checks the BIC structure', () => {
    expect(['WBKPPLPP', 'WBKPPLPPXXX'].every(isBic)).toBe(true);
    expect(['WBKPPLP', 'WBKP12PP', 'wbkpplpp', 'WBKPPLPPXX'].some(isBic)).toBe(false);
  });
});
