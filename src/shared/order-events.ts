type OrderEventItem = {
  quantity: number;
  product: { name: string } | null;
  kit: { name: string } | null;
};

type OrderEventSource = {
  id: string;
  code: string;
  status: string;
  channel?: string | null;
  deliveryMethod?: string | null;
  customerName: string;
  customerPhone: string;
  customerCpf?: string | null;
  deliveryAddress: string | null;
  subtotal?: unknown;
  shippingCost?: unknown;
  discount?: unknown;
  total: unknown;
  notes?: string | null;
  items: OrderEventItem[];
};

export function newOrderEvent(order: OrderEventSource) {
  return {
    id: order.id,
    code: order.code,
    customer: order.customerName,
    total: Number(order.total),
    status: order.status,
  };
}

export function orderPrintEvent(
  order: OrderEventSource,
  payment: { paid: boolean; method: string },
) {
  const isDelivery = order.deliveryMethod === 'DELIVERY' || Boolean(order.deliveryAddress?.trim());
  const subtotal =
    order.subtotal !== undefined && order.subtotal !== null ? Number(order.subtotal) : undefined;
  const frete =
    order.shippingCost !== undefined && order.shippingCost !== null
      ? Number(order.shippingCost)
      : 0;
  const desconto =
    order.discount !== undefined && order.discount !== null ? Number(order.discount) : 0;

  return {
    codigo: order.code,
    canal: order.channel ?? null,
    tipoEntrega: isDelivery ? 'DELIVERY' : 'PICKUP',
    cliente: order.customerName,
    cpfCnpj: order.customerCpf ?? null,
    telefone: order.customerPhone,
    endereco: isDelivery
      ? order.deliveryAddress?.trim() || 'ENDEREÇO NÃO INFORMADO'
      : '>>> RETIRADA BALCÃO <<<',
    itens: order.items.map((item) => `${item.quantity}x ${item.product?.name || item.kit?.name}`),
    ...(subtotal !== undefined ? { subtotal } : {}),
    frete,
    desconto,
    total: Number(order.total),
    pago: payment.paid,
    pagamento: payment.method,
    ...(order.notes?.trim() ? { observacoes: order.notes.trim() } : {}),
    data: new Date().toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo' }),
  };
}
