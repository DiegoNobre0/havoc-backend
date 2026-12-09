export type ExchangeSettlementResult = {
  returnedCents: number;
  replacementCents: number;
  differenceCents: number;
  settlementType: 'EVEN' | 'CUSTOMER_PAYS' | 'STORE_CREDIT' | 'CASH_REFUND';
  customerPaysCents: number;
  refundOrCreditCents: number;
};

export function calculateExchangeSettlement(
  returnedCents: number,
  replacementCents: number,
  refundMode: 'STORE_CREDIT' | 'CASH_REFUND' = 'STORE_CREDIT',
): ExchangeSettlementResult {
  if (!Number.isSafeInteger(returnedCents) || returnedCents <= 0) {
    throw new Error('O valor devolvido deve ser positivo.');
  }
  if (!Number.isSafeInteger(replacementCents) || replacementCents < 0) {
    throw new Error('O valor de substituição é inválido.');
  }

  const differenceCents = replacementCents - returnedCents;
  if (differenceCents === 0) {
    return {
      returnedCents,
      replacementCents,
      differenceCents: 0,
      settlementType: 'EVEN',
      customerPaysCents: 0,
      refundOrCreditCents: 0,
    };
  }
  if (differenceCents > 0) {
    return {
      returnedCents,
      replacementCents,
      differenceCents,
      settlementType: 'CUSTOMER_PAYS',
      customerPaysCents: differenceCents,
      refundOrCreditCents: 0,
    };
  }

  return {
    returnedCents,
    replacementCents,
    differenceCents,
    settlementType: refundMode,
    customerPaysCents: 0,
    refundOrCreditCents: Math.abs(differenceCents),
  };
}
