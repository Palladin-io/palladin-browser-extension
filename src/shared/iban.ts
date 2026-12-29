/** Groups of four, as printed on bank documents. */
export function formatIban(iban: string): string {
  return iban.replace(/\s/g, '').toUpperCase().replace(/(.{4})(?=.)/g, '$1 ');
}
export function maskIban(iban: string): string {
  const compact = iban.replace(/\s/g, '').toUpperCase();
  return `${compact.slice(0, 4)} •••• ${compact.slice(-4)}`;
}
