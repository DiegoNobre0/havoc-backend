import type { PaymentConferenceSummary } from './pos.utils.js';

export type CashPrintMovementItem = {
  type: 'SUPPLY' | 'WITHDRAWAL' | 'CASH_SALE' | 'REFUND' | 'ADJUSTMENT';
  amount: number;
  amountTendered?: number | null;
  changeAmount?: number | null;
  description?: string | null;
  createdAt: Date | string;
  userName?: string | null;
};

export type CashPrintOrderSummary = {
  status: string;
  subtotal: number;
  shippingCost: number;
  discount: number;
  total: number;
  paymentFeeTotal: number;
  netTotal: number;
  itemsCount: number;
  posPayments: Array<{ method: 'CASH' | 'PIX' | 'DEBIT_CARD' | 'CREDIT_CARD'; amount: number }>;
};

export type CashOpeningPrintPayload = {
  tipo: 'ABERTURA_CAIXA';
  sessaoId: string;
  codigoSessao: string;
  operador: string;
  abertoEm: string;
  saldoInicial: number;
  observacoes: string | null;
};

export type CashClosingPrintPayload = {
  tipo: 'FECHAMENTO_CAIXA';
  sessaoId: string;
  codigoSessao: string;
  operadorAbertura: string;
  operadorFechamento: string;
  abertoEm: string;
  fechadoEm: string;
  blindClose: boolean;
  saldoInicial: number;
  resumoVendas: {
    quantidadeVendas: number;
    vendasCanceladas: number;
    itensVendidos: number;
    subtotalVendas: number;
    descontos: number;
    fretes: number;
    totalBruto: number;
    taxasPagamento: number;
    totalLiquido: number;
    trocoTotalDinheiro: number;
  };
  vendasPorForma: {
    dinheiro: number;
    pix: number;
    debito: number;
    credito: number;
  };
  movimentacoes: {
    suprimentosTotal: number;
    sangriasTotal: number;
    estornosTotal: number;
    ajustesTotal: number;
    suprimentos: Array<{ horario: string; valor: number; descricao: string; operador: string }>;
    sangrias: Array<{ horario: string; valor: number; descricao: string; operador: string }>;
  };
  conferencia: {
    dinheiro: { esperado: number | null; contado: number; diferenca: number | null };
    pix: { esperado: number | null; contado: number; diferenca: number | null };
    debito: { esperado: number | null; contado: number; diferenca: number | null };
    credito: { esperado: number | null; contado: number; diferenca: number | null };
    totalEsperado: number | null;
    totalContado: number;
    totalDiferenca: number | null;
    temDivergencia: boolean | null;
  };
  cedulas: Array<{ denominacao: string; quantidade: number; subtotal: number }>;
  observacoes: string | null;
};

const DENOMINATION_ORDER: Array<{ key: string; label: string; value: number }> = [
  { key: '200', label: 'R$ 200,00', value: 200 },
  { key: '100', label: 'R$ 100,00', value: 100 },
  { key: '50', label: 'R$ 50,00', value: 50 },
  { key: '20', label: 'R$ 20,00', value: 20 },
  { key: '10', label: 'R$ 10,00', value: 10 },
  { key: '5', label: 'R$ 5,00', value: 5 },
  { key: '2', label: 'R$ 2,00', value: 2 },
  { key: '1', label: 'R$ 1,00', value: 1 },
  { key: '0.50', label: 'R$ 0,50', value: 0.5 },
  { key: '0.25', label: 'R$ 0,25', value: 0.25 },
  { key: '0.10', label: 'R$ 0,10', value: 0.1 },
  { key: '0.05', label: 'R$ 0,05', value: 0.05 },
];

function roundMoney(value: number): number {
  return Math.round((Number(value || 0) + Number.EPSILON) * 100) / 100;
}

function formatBrDateTime(value: Date | string): string {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);
  return date.toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo' });
}

function formatBrTime(value: Date | string): string {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);
  return date.toLocaleTimeString('pt-BR', {
    timeZone: 'America/Sao_Paulo',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function shortSessionCode(id: string): string {
  return id.replace(/-/g, '').slice(0, 8).toUpperCase();
}

export function buildCashOpeningPrintPayload(session: {
  id: string;
  openedAt: Date | string;
  openingBalance: number;
  notes?: string | null;
  openedBy?: { name: string } | null;
}): CashOpeningPrintPayload {
  return {
    tipo: 'ABERTURA_CAIXA',
    sessaoId: session.id,
    codigoSessao: shortSessionCode(session.id),
    operador: session.openedBy?.name || 'Operador',
    abertoEm: formatBrDateTime(session.openedAt),
    saldoInicial: roundMoney(session.openingBalance),
    observacoes: session.notes?.trim() || null,
  };
}

export function summarizeCashSessionOrders(
  orders: CashPrintOrderSummary[],
  movements: CashPrintMovementItem[],
) {
  let quantidadeVendas = 0;
  let vendasCanceladas = 0;
  let itensVendidos = 0;
  let subtotalVendas = 0;
  let descontos = 0;
  let fretes = 0;
  let totalBruto = 0;
  let taxasPagamento = 0;
  let totalLiquido = 0;
  let dinheiro = 0;
  let pix = 0;
  let debito = 0;
  let credito = 0;

  for (const order of orders) {
    if (order.status === 'CANCELLED' || order.status === 'REFUNDED') {
      vendasCanceladas += 1;
      continue;
    }
    quantidadeVendas += 1;
    itensVendidos += order.itemsCount;
    subtotalVendas += order.subtotal;
    descontos += order.discount;
    fretes += order.shippingCost;
    totalBruto += order.total;
    taxasPagamento += order.paymentFeeTotal;
    totalLiquido += order.netTotal;

    for (const payment of order.posPayments) {
      if (payment.method === 'CASH') dinheiro += payment.amount;
      else if (payment.method === 'PIX') pix += payment.amount;
      else if (payment.method === 'DEBIT_CARD') debito += payment.amount;
      else if (payment.method === 'CREDIT_CARD') credito += payment.amount;
    }
  }

  let suprimentosTotal = 0;
  let sangriasTotal = 0;
  let estornosTotal = 0;
  let ajustesTotal = 0;
  let trocoTotalDinheiro = 0;
  const suprimentos: CashClosingPrintPayload['movimentacoes']['suprimentos'] = [];
  const sangrias: CashClosingPrintPayload['movimentacoes']['sangrias'] = [];

  for (const mov of movements) {
    if (mov.type === 'SUPPLY') {
      suprimentosTotal += mov.amount;
      suprimentos.push({
        horario: formatBrTime(mov.createdAt),
        valor: roundMoney(mov.amount),
        descricao: mov.description?.trim() || 'Suprimento',
        operador: mov.userName || 'Operador',
      });
    } else if (mov.type === 'WITHDRAWAL') {
      sangriasTotal += mov.amount;
      sangrias.push({
        horario: formatBrTime(mov.createdAt),
        valor: roundMoney(mov.amount),
        descricao: mov.description?.trim() || 'Sangria',
        operador: mov.userName || 'Operador',
      });
    } else if (mov.type === 'REFUND') {
      estornosTotal += mov.amount;
    } else if (mov.type === 'ADJUSTMENT') {
      ajustesTotal += mov.amount;
    } else if (mov.type === 'CASH_SALE') {
      trocoTotalDinheiro += Number(mov.changeAmount || 0);
    }
  }

  return {
    resumoVendas: {
      quantidadeVendas,
      vendasCanceladas,
      itensVendidos,
      subtotalVendas: roundMoney(subtotalVendas),
      descontos: roundMoney(descontos),
      fretes: roundMoney(fretes),
      totalBruto: roundMoney(totalBruto),
      taxasPagamento: roundMoney(taxasPagamento),
      totalLiquido: roundMoney(totalLiquido),
      trocoTotalDinheiro: roundMoney(trocoTotalDinheiro),
    },
    vendasPorForma: {
      dinheiro: roundMoney(dinheiro),
      pix: roundMoney(pix),
      debito: roundMoney(debito),
      credito: roundMoney(credito),
    },
    movimentacoes: {
      suprimentosTotal: roundMoney(suprimentosTotal),
      sangriasTotal: roundMoney(sangriasTotal),
      estornosTotal: roundMoney(estornosTotal),
      ajustesTotal: roundMoney(ajustesTotal),
      suprimentos,
      sangrias,
    },
  };
}

export function buildCashClosingPrintPayload(input: {
  session: {
    id: string;
    openedAt: Date | string;
    closedAt: Date | string;
    openingBalance: number;
    expectedBalance: number | null;
    countedBalance: number;
    difference: number | null;
    countedBreakdown?: Record<string, number> | null;
    paymentConference?: PaymentConferenceSummary | null;
    notes?: string | null;
    openedBy?: { name: string } | null;
    closedBy?: { name: string } | null;
  };
  orders: CashPrintOrderSummary[];
  movements: CashPrintMovementItem[];
  hideExpected?: boolean;
}): CashClosingPrintPayload {
  const { session, orders, movements } = input;
  const hideExpected = input.hideExpected === true;
  const { resumoVendas, vendasPorForma, movimentacoes } = summarizeCashSessionOrders(
    orders,
    movements,
  );
  const { dinheiro, pix, debito, credito } = vendasPorForma;

  const pc = session.paymentConference;
  const confCashCounted = roundMoney(pc?.cash.counted ?? session.countedBalance);
  const confPixCounted = roundMoney(pc?.pix.counted ?? pix);
  const confDebitCounted = roundMoney(pc?.debit.counted ?? debito);
  const confCreditCounted = roundMoney(pc?.credit.counted ?? credito);

  const cedulas = DENOMINATION_ORDER.flatMap((entry) => {
    const qty = Number(session.countedBreakdown?.[entry.key] ?? 0);
    if (!Number.isInteger(qty) || qty <= 0) return [];
    return [
      {
        denominacao: entry.label,
        quantidade: qty,
        subtotal: roundMoney(entry.value * qty),
      },
    ];
  });

  const totalCounted = roundMoney(
    pc?.totalCounted ?? confCashCounted + confPixCounted + confDebitCounted + confCreditCounted,
  );

  return {
    tipo: 'FECHAMENTO_CAIXA',
    sessaoId: session.id,
    codigoSessao: shortSessionCode(session.id),
    operadorAbertura: session.openedBy?.name || 'Operador',
    operadorFechamento: session.closedBy?.name || session.openedBy?.name || 'Operador',
    abertoEm: formatBrDateTime(session.openedAt),
    fechadoEm: formatBrDateTime(session.closedAt),
    blindClose: hideExpected,
    saldoInicial: roundMoney(session.openingBalance),
    resumoVendas,
    vendasPorForma,
    movimentacoes,
    conferencia: {
      dinheiro: {
        esperado: hideExpected
          ? null
          : roundMoney(pc?.cash.expected ?? session.expectedBalance ?? 0),
        contado: confCashCounted,
        diferenca: hideExpected ? null : roundMoney(pc?.cash.difference ?? session.difference ?? 0),
      },
      pix: {
        esperado: hideExpected ? null : roundMoney(pc?.pix.expected ?? pix),
        contado: confPixCounted,
        diferenca: hideExpected ? null : roundMoney(pc?.pix.difference ?? 0),
      },
      debito: {
        esperado: hideExpected ? null : roundMoney(pc?.debit.expected ?? debito),
        contado: confDebitCounted,
        diferenca: hideExpected ? null : roundMoney(pc?.debit.difference ?? 0),
      },
      credito: {
        esperado: hideExpected ? null : roundMoney(pc?.credit.expected ?? credito),
        contado: confCreditCounted,
        diferenca: hideExpected ? null : roundMoney(pc?.credit.difference ?? 0),
      },
      totalEsperado: hideExpected ? null : roundMoney(pc?.totalExpected ?? 0),
      totalContado: totalCounted,
      totalDiferenca: hideExpected ? null : roundMoney(pc?.totalDifference ?? 0),
      temDivergencia: hideExpected ? null : Boolean(pc?.hasDiscrepancy),
    },
    cedulas,
    observacoes: session.notes?.trim() || null,
  };
}
