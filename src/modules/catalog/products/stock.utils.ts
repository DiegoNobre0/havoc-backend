export type GtinType = 'EAN-8' | 'UPC-A' | 'EAN-13' | 'GTIN-14';

export function normalizeOptionalCode(value: unknown) {
  if (typeof value !== 'string') return value;
  const normalized = value.trim();
  return normalized || undefined;
}

export function gtinType(code: string): GtinType | null {
  if (!/^\d+$/.test(code)) return null;
  if (code.length === 8) return 'EAN-8';
  if (code.length === 12) return 'UPC-A';
  if (code.length === 13) return 'EAN-13';
  if (code.length === 14) return 'GTIN-14';
  return null;
}

export function isValidGtin(value: string) {
  const code = value.trim();
  if (!gtinType(code)) return false;

  const checkDigit = Number(code.at(-1));
  const body = code.slice(0, -1);
  let sum = 0;
  for (let index = body.length - 1, position = 0; index >= 0; index--, position++) {
    sum += Number(body[index]) * (position % 2 === 0 ? 3 : 1);
  }
  return (10 - (sum % 10)) % 10 === checkDigit;
}

export function isUsableExpirationDate(expirationDate: Date, now = new Date()) {
  return expirationDate.getTime() > now.getTime();
}

export function stockOperationQuantityIsValid(
  operation: 'IN' | 'OUT' | 'ADJUST',
  quantity: number,
) {
  return Number.isInteger(quantity) && quantity >= (operation === 'ADJUST' ? 0 : 1);
}
