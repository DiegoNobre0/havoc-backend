export function normalizeDigits(value?: string | null): string | null {
  if (!value) return null;
  const digits = value.replace(/\D/g, '');
  return digits.length > 0 ? digits : null;
}

export function normalizePhone(value?: string | null): string | null {
  const digits = normalizeDigits(value);
  if (!digits) return null;
  if (digits.length < 10 || digits.length > 13) return null;
  return digits;
}

export function normalizeCpf(value?: string | null): string | null {
  const digits = normalizeDigits(value);
  if (!digits) return null;
  return digits.length === 11 ? digits : null;
}

export function canSaveStorefrontCustomer(input: {
  phone?: string | null | undefined;
  cpf?: string | null | undefined;
}): boolean {
  return Boolean(normalizePhone(input.phone) && normalizeCpf(input.cpf));
}
