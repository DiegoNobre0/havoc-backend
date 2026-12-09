import { AppError } from '../../shared/errors/AppError.js';

export type CashSummaryMovement = {
  type: 'SUPPLY' | 'WITHDRAWAL' | 'CASH_SALE' | 'REFUND' | 'ADJUSTMENT';
  amountCents: number;
};

export function toMoneyCents(value: number | string) {
  const text = String(value);
  if (!/^\d+(?:\.\d{1,2})?$/.test(text)) {
    throw new AppError('Valor monetário inválido. Use no máximo 2 casas decimais.', 400);
  }
  const [whole, fraction = ''] = text.split('.');
  const cents = Number(whole) * 100 + Number(fraction.padEnd(2, '0'));
  if (!Number.isSafeInteger(cents)) throw new AppError('Valor monetário inválido.', 400);
  return cents;
}

export function centsToDecimalString(cents: number) {
  const sign = cents < 0 ? '-' : '';
  const absolute = Math.abs(cents);
  return `${sign}${Math.floor(absolute / 100)}.${String(absolute % 100).padStart(2, '0')}`;
}

export function calculateSaleTotals(
  itemTotalsCents: number[],
  discountCents: number,
  shippingCents = 0,
) {
  const subtotalCents = itemTotalsCents.reduce((total, itemTotal) => total + itemTotal, 0);
  if (discountCents > subtotalCents) {
    throw new AppError('O desconto não pode ser maior que o subtotal.', 400);
  }
  if (!Number.isSafeInteger(shippingCents) || shippingCents < 0) {
    throw new AppError('O valor do frete é inválido.', 400);
  }
  const totalCents = subtotalCents + shippingCents - discountCents;
  if (totalCents <= 0) throw new AppError('O total da venda deve ser positivo.', 400);
  return { subtotalCents, shippingCents, discountCents, totalCents };
}

export function calculateExpectedBalance(
  openingBalanceCents: number,
  movements: CashSummaryMovement[],
) {
  return movements.reduce((balance, movement) => {
    if (movement.type === 'SUPPLY' || movement.type === 'CASH_SALE') {
      return balance + movement.amountCents;
    }
    if (movement.type === 'WITHDRAWAL' || movement.type === 'REFUND') {
      return balance - movement.amountCents;
    }
    return balance + movement.amountCents;
  }, openingBalanceCents);
}

export type PaymentInput = {
  method: 'CASH' | 'PIX' | 'DEBIT_CARD' | 'CREDIT_CARD';
  amount: number;
  amountTendered?: number | undefined;
  installments?: number | undefined;
  authorizationCode?: string | undefined;
};

export function validateAndTotalPayments(payments: PaymentInput[], totalCents: number) {
  if (payments.length < 1 || payments.length > 10) {
    throw new AppError('Informe de 1 a 10 pagamentos.', 400);
  }
  if (payments.filter((payment) => payment.method === 'CASH').length > 1) {
    throw new AppError('A venda aceita no máximo um pagamento em dinheiro.', 400);
  }

  const normalized = payments.map((payment) => {
    const amountCents = toMoneyCents(payment.amount);
    if (amountCents <= 0) throw new AppError('O valor do pagamento deve ser positivo.', 400);

    if (payment.method === 'CASH') {
      if (payment.amountTendered === undefined) {
        throw new AppError('Informe o valor recebido no pagamento em dinheiro.', 400);
      }
      const tenderedCents = toMoneyCents(payment.amountTendered);
      if (tenderedCents < amountCents) {
        throw new AppError('O valor recebido em dinheiro não pode ser menor que o pagamento.', 400);
      }
      if (payment.installments !== undefined) {
        throw new AppError('Parcelamento é permitido somente no cartão de crédito.', 400);
      }
      return {
        ...payment,
        amountCents,
        tenderedCents,
        changeCents: tenderedCents - amountCents,
        installments: 1,
      };
    }

    if (payment.amountTendered !== undefined) {
      throw new AppError('Troco é permitido somente em pagamentos em dinheiro.', 400);
    }
    if (payment.method !== 'CREDIT_CARD' && payment.installments !== undefined) {
      throw new AppError('Parcelamento é permitido somente no cartão de crédito.', 400);
    }
    const installments = payment.method === 'CREDIT_CARD' ? (payment.installments ?? 1) : 1;
    if (installments < 1 || installments > 24) {
      throw new AppError('O parcelamento deve ser de 1 a 24 vezes.', 400);
    }
    return { ...payment, amountCents, tenderedCents: null, changeCents: 0, installments };
  });

  const paidCents = normalized.reduce((total, payment) => total + payment.amountCents, 0);
  if (paidCents !== totalCents) {
    throw new AppError('A soma dos pagamentos deve ser exatamente igual ao total da venda.', 400);
  }
  return normalized;
}

const VALID_DENOMINATIONS: Record<string, number> = {
  '200': 20000,
  '100': 10000,
  '50': 5000,
  '20': 2000,
  '10': 1000,
  '5': 500,
  '2': 200,
  '1': 100,
  '0.50': 50,
  '0.25': 25,
  '0.10': 10,
  '0.05': 5,
};

export function calculateBreakdownTotalCents(breakdown: Record<string, number>): number {
  let totalCents = 0;
  for (const [key, qty] of Object.entries(breakdown)) {
    const unitCents = VALID_DENOMINATIONS[key];
    if (!unitCents) {
      throw new AppError(`Denominação de cédula/moeda inválida: ${key}.`, 400);
    }
    if (!Number.isInteger(qty) || qty < 0) {
      throw new AppError('Quantidade de cédulas/moedas inválida.', 400);
    }
    totalCents += unitCents * qty;
  }
  return totalCents;
}

export type PaymentConferenceItem = {
  expected: number;
  counted: number;
  difference: number;
};

export type PaymentConferenceSummary = {
  cash: PaymentConferenceItem;
  pix: PaymentConferenceItem;
  debit: PaymentConferenceItem;
  credit: PaymentConferenceItem;
  totalExpected: number;
  totalCounted: number;
  totalDifference: number;
  hasDiscrepancy: boolean;
  blindClose: boolean;
};

function makeConferenceItem(expectedCents: number, countedCents: number): PaymentConferenceItem {
  return {
    expected: expectedCents / 100,
    counted: countedCents / 100,
    difference: (countedCents - expectedCents) / 100,
  };
}

export function buildPaymentConference(input: {
  expectedCashCents: number;
  countedCashCents: number;
  expectedPixCents: number;
  countedPixCents: number;
  expectedDebitCents: number;
  countedDebitCents: number;
  expectedCreditCents: number;
  countedCreditCents: number;
  blindClose: boolean;
}): PaymentConferenceSummary {
  const cash = makeConferenceItem(input.expectedCashCents, input.countedCashCents);
  const pix = makeConferenceItem(input.expectedPixCents, input.countedPixCents);
  const debit = makeConferenceItem(input.expectedDebitCents, input.countedDebitCents);
  const credit = makeConferenceItem(input.expectedCreditCents, input.countedCreditCents);

  const totalExpectedCents =
    input.expectedCashCents +
    input.expectedPixCents +
    input.expectedDebitCents +
    input.expectedCreditCents;
  const totalCountedCents =
    input.countedCashCents +
    input.countedPixCents +
    input.countedDebitCents +
    input.countedCreditCents;
  const totalDifferenceCents = totalCountedCents - totalExpectedCents;

  const hasDiscrepancy =
    input.countedCashCents !== input.expectedCashCents ||
    input.countedPixCents !== input.expectedPixCents ||
    input.countedDebitCents !== input.expectedDebitCents ||
    input.countedCreditCents !== input.expectedCreditCents;

  return {
    cash,
    pix,
    debit,
    credit,
    totalExpected: totalExpectedCents / 100,
    totalCounted: totalCountedCents / 100,
    totalDifference: totalDifferenceCents / 100,
    hasDiscrepancy,
    blindClose: input.blindClose,
  };
}
