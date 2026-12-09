import { AppError } from '../../shared/errors/AppError.js';

export type FiscalProduct = {
  name: string;
  status: string | null;
  profile: string | null;
  ncm: string | null;
  cest: string | null;
  cfop: string | null;
  origin: number | null;
  csosn: string | null;
  pisCst: string | null;
  cofinsCst: string | null;
  taxableUnit: string | null;
};

export type FiscalPaymentInput = {
  method: 'CASH' | 'PIX' | 'DEBIT_CARD' | 'CREDIT_CARD';
  amountCents: number;
  amountTenderedCents?: number | null;
  changeCents: number;
  installments: number;
  authorizationCode?: string | null;
};

const paymentCodes = {
  CASH: '01',
  CREDIT_CARD: '03',
  DEBIT_CARD: '04',
  PIX: '17',
} as const;

export function formatCents(cents: number) {
  return (cents / 100).toFixed(2);
}

function allocateProportionalCents(
  lineTotals: number[],
  totalCents: number,
  invalidMessage: string,
  maxAllowed?: number,
) {
  if (lineTotals.length === 0) throw new AppError('A venda não possui itens fiscais.', 422);
  if (lineTotals.some((value) => !Number.isSafeInteger(value) || value <= 0)) {
    throw new AppError('Os totais dos itens fiscais são inválidos.', 422);
  }
  const subtotal = lineTotals.reduce((sum, value) => sum + value, 0);
  if (
    !Number.isSafeInteger(totalCents) ||
    totalCents < 0 ||
    (maxAllowed !== undefined && totalCents > maxAllowed)
  ) {
    throw new AppError(invalidMessage, 422);
  }
  if (totalCents === 0) return lineTotals.map(() => 0);

  const allocations = lineTotals.map((total, index) => {
    const numerator = BigInt(total) * BigInt(totalCents);
    return {
      index,
      cents: Number(numerator / BigInt(subtotal)),
      remainder: numerator % BigInt(subtotal),
    };
  });
  let remaining = totalCents - allocations.reduce((sum, item) => sum + item.cents, 0);
  allocations
    .slice()
    .sort((a, b) =>
      a.remainder === b.remainder ? a.index - b.index : a.remainder > b.remainder ? -1 : 1,
    )
    .forEach((item) => {
      if (remaining > 0) {
        allocations[item.index]!.cents += 1;
        remaining -= 1;
      }
    });
  return allocations.map((item) => item.cents);
}

export function allocateDiscount(lineTotals: number[], discountCents: number) {
  const subtotal = lineTotals.reduce((sum, value) => sum + value, 0);
  return allocateProportionalCents(
    lineTotals,
    discountCents,
    'O desconto fiscal é inválido.',
    subtotal,
  );
}

export function allocateShipping(lineTotals: number[], shippingCents: number) {
  return allocateProportionalCents(lineTotals, shippingCents, 'O frete fiscal é inválido.');
}

export function validateFiscalProduct(product: FiscalProduct) {
  const missing: string[] = [];
  if (product.status !== 'CONFIRMED') missing.push('classificação fiscal confirmada');
  if (!/^\d{8}$/.test(product.ncm ?? '')) missing.push('NCM com 8 dígitos');
  if (!/^\d{4}$/.test(product.cfop ?? '')) missing.push('CFOP com 4 dígitos');
  if (!Number.isInteger(product.origin) || product.origin! < 0 || product.origin! > 8) {
    missing.push('origem entre 0 e 8');
  }
  const profileCsosn: Record<string, string> = {
    CSOSN_102: '102',
    CSOSN_400: '400',
    CSOSN_500: '500',
  };
  const expectedCsosn = product.profile ? profileCsosn[product.profile] : undefined;
  if (!expectedCsosn) missing.push('perfil fiscal 102, 400 ou 500');
  else if (product.csosn !== expectedCsosn) missing.push(`CSOSN ${expectedCsosn}`);
  if (product.profile === 'CSOSN_500' && !/^\d{7}$/.test(product.cest ?? '')) {
    missing.push('CEST com 7 dígitos');
  }
  if (!['49', '99'].includes(product.pisCst ?? '')) missing.push('CST do PIS 49 ou 99');
  if (!['49', '99'].includes(product.cofinsCst ?? '')) missing.push('CST da COFINS 49 ou 99');
  if (!product.taxableUnit?.trim()) missing.push('unidade tributável');
  if (missing.length > 0) {
    throw new AppError(
      `Produto "${product.name}" sem configuração fiscal válida: ${missing.join(', ')}.`,
      422,
    );
  }
}

export function mapFiscalPayments(payments: FiscalPaymentInput[]) {
  if (payments.length === 0) throw new AppError('A venda não possui pagamentos para emissão.', 422);
  let changeCents = 0;
  const mapped = payments.map((payment) => {
    if (!Number.isSafeInteger(payment.amountCents) || payment.amountCents <= 0) {
      throw new AppError('Pagamento com valor fiscal inválido.', 422);
    }
    if (payment.method !== 'CASH' && payment.changeCents !== 0) {
      throw new AppError('Troco somente é permitido em pagamento em dinheiro.', 422);
    }
    changeCents += payment.changeCents;
    const fiscalAmount =
      payment.method === 'CASH' && payment.changeCents > 0
        ? payment.amountTenderedCents
        : payment.amountCents;
    if (
      !Number.isSafeInteger(fiscalAmount) ||
      fiscalAmount! <= 0 ||
      fiscalAmount! - payment.changeCents !== payment.amountCents
    ) {
      throw new AppError(
        'Valor recebido e troco do pagamento em dinheiro são inconsistentes.',
        422,
      );
    }
    return {
      forma: paymentCodes[payment.method],
      valor: formatCents(fiscalAmount!),
      ...(payment.method === 'CREDIT_CARD' ||
      payment.method === 'DEBIT_CARD' ||
      payment.method === 'PIX'
        ? {
            integracao: 2,
            ...(payment.authorizationCode ? { autorizacao: payment.authorizationCode } : {}),
          }
        : {}),
    };
  });
  return { payments: mapped, changeCents };
}

export function isValidCpf(value: string) {
  const cpf = value.replace(/\D/g, '');
  if (!/^\d{11}$/.test(cpf) || /^(\d)\1{10}$/.test(cpf)) return false;
  const digit = (length: number) => {
    let sum = 0;
    for (let index = 0; index < length; index += 1)
      sum += Number(cpf[index]) * (length + 1 - index);
    const remainder = (sum * 10) % 11;
    return remainder === 10 ? 0 : remainder;
  };
  return digit(9) === Number(cpf[9]) && digit(10) === Number(cpf[10]);
}
