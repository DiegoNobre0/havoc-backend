import { OrderChannel, PosPaymentMethod } from '@prisma/client';
import { prisma } from '../../database/prisma.js';
import { AppError } from '../../shared/errors/AppError.js';
import type { PaymentFeeRuleInput } from './payment-fees.schemas.js';

export type FormattedPaymentFeeRule = {
  id: string;
  channel: OrderChannel;
  method: PosPaymentMethod;
  installments: number;
  feePercent: number;
  fixedFee: number;
  label: string | null;
  isActive: boolean;
  createdAt: Date;
  updatedAt: Date;
};

export function resolveRuleForPayment(
  rules: Array<{
    channel: OrderChannel;
    method: PosPaymentMethod;
    installments: number;
    feePercent: number;
    fixedFee: number;
    isActive: boolean;
  }>,
  channel: OrderChannel,
  method: PosPaymentMethod,
  installments = 1,
) {
  const active = rules.filter((r) => r.isActive && r.channel === channel && r.method === method);
  const exact = active.find((r) => r.installments === installments);
  if (exact) return exact;
  return active.find((r) => r.installments === 1) ?? null;
}

export class PaymentFeesService {
  async list(channel?: OrderChannel): Promise<FormattedPaymentFeeRule[]> {
    const rows = await prisma.paymentFeeRule.findMany({
      ...(channel ? { where: { channel } } : {}),
      orderBy: [{ channel: 'asc' }, { method: 'asc' }, { installments: 'asc' }],
    });
    return rows.map((row) => ({
      id: row.id,
      channel: row.channel,
      method: row.method,
      installments: row.installments,
      feePercent: Number(row.feePercent),
      fixedFee: Number(row.fixedFee),
      label: row.label,
      isActive: row.isActive,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    }));
  }

  async upsertBulk(rules: PaymentFeeRuleInput[]) {
    const saved = await prisma.$transaction(
      rules.map((rule) => {
        const installments = rule.method === 'CREDIT_CARD' ? rule.installments : 1;
        return prisma.paymentFeeRule.upsert({
          where: {
            channel_method_installments: {
              channel: rule.channel,
              method: rule.method,
              installments,
            },
          },
          create: {
            channel: rule.channel,
            method: rule.method,
            installments,
            feePercent: rule.feePercent.toFixed(4),
            fixedFee: rule.fixedFee.toFixed(2),
            label: rule.label ?? null,
            isActive: rule.isActive,
          },
          update: {
            feePercent: rule.feePercent.toFixed(4),
            fixedFee: rule.fixedFee.toFixed(2),
            label: rule.label ?? null,
            isActive: rule.isActive,
          },
        });
      }),
    );

    return saved.map((row) => ({
      id: row.id,
      channel: row.channel,
      method: row.method,
      installments: row.installments,
      feePercent: Number(row.feePercent),
      fixedFee: Number(row.fixedFee),
      label: row.label,
      isActive: row.isActive,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    }));
  }

  async delete(id: string) {
    const existing = await prisma.paymentFeeRule.findUnique({ where: { id } });
    if (!existing) throw new AppError('Regra de taxa não encontrada.', 404);
    await prisma.paymentFeeRule.delete({ where: { id } });
    return { deleted: true, id };
  }
}
