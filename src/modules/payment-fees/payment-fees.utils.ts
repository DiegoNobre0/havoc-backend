export type PaymentFeeRuleLike = {
  feePercent: number;
  fixedFee: number;
};

export function calculatePaymentFee(amountCents: number, rule: PaymentFeeRuleLike | null) {
  if (!Number.isSafeInteger(amountCents) || amountCents < 0) {
    throw new Error('Valor em centavos inválido para cálculo de taxa.');
  }
  if (!rule) {
    return {
      feePercent: 0,
      feeCents: 0,
      netCents: amountCents,
    };
  }
  const safePercent = Math.max(0, Math.min(100, Number(rule.feePercent) || 0));
  const safeFixed = Math.max(0, Number(rule.fixedFee) || 0);
  const percentFeeCents = Math.round((amountCents * safePercent) / 100);
  const fixedFeeCents = Math.round(safeFixed * 100);
  const feeCents = Math.min(amountCents, Math.max(0, percentFeeCents + fixedFeeCents));

  return {
    feePercent: safePercent,
    feeCents,
    netCents: amountCents - feeCents,
  };
}
