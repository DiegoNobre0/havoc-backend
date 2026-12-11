export type NormalizedPaymentMethod = 'CASH' | 'PIX' | 'DEBIT_CARD' | 'CREDIT_CARD';

export type OrderPaymentSource = {
  channel: 'POS' | 'STOREFRONT';
  paymentMethod?: string | null;
  total: number;
  payment?: { method?: string | null; amount?: number | null } | null;
  posPayments?: Array<{ method: NormalizedPaymentMethod; amount: number; installments?: number }>;
};

export function roundMoney(value: number): number {
  return Math.round((Number(value || 0) + Number.EPSILON) * 100) / 100;
}

export function extractOrderPayments(order: OrderPaymentSource): Array<{
  method: NormalizedPaymentMethod;
  amount: number;
  label: string;
}> {
  const labels: Record<NormalizedPaymentMethod, string> = {
    CASH: 'Dinheiro',
    PIX: 'Pix',
    DEBIT_CARD: 'Débito',
    CREDIT_CARD: 'Crédito',
  };

  if (order.posPayments && order.posPayments.length > 0) {
    return order.posPayments.map((p) => {
      const base = labels[p.method] ?? p.method;
      const inst =
        p.method === 'CREDIT_CARD' && p.installments && p.installments > 1
          ? ` ${p.installments}x`
          : '';
      return {
        method: p.method,
        amount: roundMoney(p.amount),
        label: `${base}${inst}`,
      };
    });
  }

  const rawMethod = order.payment?.method ?? order.paymentMethod ?? 'PIX';
  let method: NormalizedPaymentMethod = 'PIX';
  if (rawMethod === 'CASH') method = 'CASH';
  else if (rawMethod === 'DEBIT_CARD') method = 'DEBIT_CARD';
  else if (rawMethod === 'CREDIT_CARD' || rawMethod === 'PAYMENT_LINK') method = 'CREDIT_CARD';

  return [
    {
      method,
      amount: roundMoney(order.payment?.amount ?? order.total),
      label: rawMethod === 'PAYMENT_LINK' ? 'Link Pagamento' : labels[method],
    },
  ];
}

export function allocateProportionally(totalToAllocate: number, weights: number[]): number[] {
  const targetCents = Math.round((totalToAllocate + Number.EPSILON) * 100);
  if (targetCents <= 0 || weights.length === 0) return weights.map(() => 0);

  const sumWeights = weights.reduce((sum, w) => sum + Math.max(0, w), 0);
  if (sumWeights <= 0) return weights.map(() => 0);

  const rawShares = weights.map((w) => (targetCents * Math.max(0, w)) / sumWeights);
  const floored = rawShares.map((v) => Math.floor(v));
  let remainder = targetCents - floored.reduce((s, v) => s + v, 0);

  const ranked = rawShares
    .map((v, idx) => ({ idx, frac: v - floored[idx]! }))
    .sort((a, b) => b.frac - a.frac);

  for (let i = 0; i < ranked.length && remainder > 0; i += 1) {
    floored[ranked[i]!.idx]! += 1;
    remainder -= 1;
  }

  return floored.map((cents) => cents / 100);
}

export type SoldProductAggregateRow = {
  key: string;
  type: 'product' | 'kit';
  itemId: string | null;
  name: string;
  brand: string | null;
  sku: string | null;
  barcode: string | null;
  category: string | null;
  currentStock: number | null;
  unitsSold: number;
  ordersCount: number;
  grossRevenue: number;
  discountAllocated: number;
  netRevenue: number;
  avgUnitPrice: number;
  unitCost: number | null;
  totalCost: number | null;
  profit: number | null;
  marginPercent: number | null;
};

export type SoldItemReportRow = {
  id: string;
  orderId: string;
  orderCode: string;
  soldAt: string;
  channel: 'POS' | 'STOREFRONT';
  deliveryMethod: 'PICKUP' | 'DELIVERY';
  orderStatus: string;
  customerName: string;
  customerPhone: string;
  customerCpf: string | null;
  sellerId: string | null;
  sellerName: string;
  type: 'product' | 'kit';
  itemId: string | null;
  itemName: string;
  brand: string | null;
  sku: string | null;
  barcode: string | null;
  category: string | null;
  currentStock: number | null;
  quantity: number;
  unitPrice: number;
  grossTotal: number;
  discountAllocated: number;
  netRevenue: number;
  unitCost: number | null;
  totalCost: number | null;
  profit: number | null;
  marginPercent: number | null;
  paymentSummary: string;
  paymentMethods: NormalizedPaymentMethod[];
  fiscalStatus: string | null;
  fiscalNumber: string | null;
  fiscalSeries: string | null;
};

export function aggregateSoldProducts(items: SoldItemReportRow[]): SoldProductAggregateRow[] {
  const map = new Map<
    string,
    {
      row: SoldProductAggregateRow;
      orderIds: Set<string>;
      costComplete: boolean;
      accumulatedCost: number;
      accumulatedCostedRevenue: number;
    }
  >();

  for (const item of items) {
    const key = `${item.type}:${item.itemId ?? item.itemName}`;
    let entry = map.get(key);
    if (!entry) {
      entry = {
        row: {
          key,
          type: item.type,
          itemId: item.itemId,
          name: item.itemName,
          brand: item.brand,
          sku: item.sku,
          barcode: item.barcode,
          category: item.category,
          currentStock: item.currentStock,
          unitsSold: 0,
          ordersCount: 0,
          grossRevenue: 0,
          discountAllocated: 0,
          netRevenue: 0,
          avgUnitPrice: 0,
          unitCost: item.unitCost,
          totalCost: null,
          profit: null,
          marginPercent: null,
        },
        orderIds: new Set<string>(),
        costComplete: item.totalCost !== null,
        accumulatedCost: 0,
        accumulatedCostedRevenue: 0,
      };
      map.set(key, entry);
    }

    entry.orderIds.add(item.orderId);
    entry.row.unitsSold += item.quantity;
    entry.row.grossRevenue = roundMoney(entry.row.grossRevenue + item.grossTotal);
    entry.row.discountAllocated = roundMoney(entry.row.discountAllocated + item.discountAllocated);
    entry.row.netRevenue = roundMoney(entry.row.netRevenue + item.netRevenue);

    if (item.totalCost !== null) {
      entry.accumulatedCost = roundMoney(entry.accumulatedCost + item.totalCost);
      entry.accumulatedCostedRevenue = roundMoney(entry.accumulatedCostedRevenue + item.netRevenue);
    } else {
      entry.costComplete = false;
    }
  }

  return Array.from(map.values())
    .map(({ row, orderIds, costComplete, accumulatedCost }) => {
      const avgUnitPrice = row.unitsSold > 0 ? roundMoney(row.grossRevenue / row.unitsSold) : 0;
      const totalCost = costComplete ? roundMoney(accumulatedCost) : null;
      const profit = totalCost !== null ? roundMoney(row.netRevenue - totalCost) : null;
      const marginPercent =
        profit !== null && row.netRevenue > 0 ? roundMoney((profit / row.netRevenue) * 100) : null;
      return {
        ...row,
        ordersCount: orderIds.size,
        avgUnitPrice,
        totalCost,
        profit,
        marginPercent,
      };
    })
    .sort((a, b) => b.netRevenue - a.netRevenue || b.unitsSold - a.unitsSold);
}
