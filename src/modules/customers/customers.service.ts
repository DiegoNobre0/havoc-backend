import { Prisma } from '@prisma/client';
import { prisma } from '../../database/prisma.js';
import { AppError } from '../../shared/errors/AppError.js';
import type {
  CreateCustomerInput,
  ListCustomersQuery,
  LookupCustomerQuery,
  UpdateCustomerInput,
} from './customers.schemas.js';
import { normalizeCpf, normalizeDigits, normalizePhone } from './customers.utils.js';

export interface UpsertOrderCustomerInput {
  name: string;
  phone?: string | null | undefined;
  cpf?: string | null | undefined;
  email?: string | null | undefined;
  street?: string | null | undefined;
  number?: string | null | undefined;
  complement?: string | null | undefined;
  neighborhood?: string | null | undefined;
  city?: string | null | undefined;
  state?: string | null | undefined;
  reference?: string | null | undefined;
  saveData?: boolean | undefined;
}

export class CustomersService {
  async upsertCustomerFromOrder(
    tx: Prisma.TransactionClient,
    input: UpsertOrderCustomerInput,
  ): Promise<string | null> {
    const phone = normalizePhone(input.phone);
    const cpf = normalizeCpf(input.cpf);
    if (!phone && !cpf) return null;

    const existingByCpf = cpf ? await tx.customer.findUnique({ where: { cpf } }) : null;
    const existingByPhone = phone ? await tx.customer.findUnique({ where: { phone } }) : null;
    const existing = existingByCpf ?? existingByPhone;

    const cleanName = input.name.trim() || 'Consumidor final';
    const saveAddress = Boolean(input.saveData);

    if (existing) {
      const canSetPhone = Boolean(phone && !existing.phone && !existingByPhone);
      const canSetCpf = Boolean(cpf && !existing.cpf && !existingByCpf);

      const updated = await tx.customer.update({
        where: { id: existing.id },
        data: {
          deletedAt: null,
          ...(saveAddress ? { name: cleanName, storefrontConsent: true } : {}),
          ...(!existing.name && cleanName ? { name: cleanName } : {}),
          ...(canSetPhone ? { phone } : {}),
          ...(canSetCpf ? { cpf } : {}),
          ...(input.email && (saveAddress || !existing.email) ? { email: input.email } : {}),
          ...(saveAddress && input.street ? { street: input.street } : {}),
          ...(saveAddress && input.number ? { number: input.number } : {}),
          ...(saveAddress && input.complement !== undefined
            ? { complement: input.complement || null }
            : {}),
          ...(saveAddress && input.neighborhood ? { neighborhood: input.neighborhood } : {}),
          ...(saveAddress && input.city ? { city: input.city } : {}),
          ...(saveAddress && input.state ? { state: input.state.toUpperCase() } : {}),
          ...(saveAddress && input.reference !== undefined
            ? { reference: input.reference || null }
            : {}),
        },
        select: { id: true },
      });

      return updated.id;
    }

    const created = await tx.customer.create({
      data: {
        name: cleanName,
        phone,
        cpf,
        email: input.email ?? null,
        street: saveAddress ? (input.street ?? null) : null,
        number: saveAddress ? (input.number ?? null) : null,
        complement: saveAddress ? (input.complement ?? null) : null,
        neighborhood: saveAddress ? (input.neighborhood ?? null) : null,
        city: saveAddress ? (input.city ?? null) : null,
        state: saveAddress && input.state ? input.state.toUpperCase() : null,
        reference: saveAddress ? (input.reference ?? null) : null,
        storefrontConsent: saveAddress,
      },
      select: { id: true },
    });

    return created.id;
  }

  async list(query: ListCustomersQuery) {
    const { page, limit, search } = query;
    const digits = normalizeDigits(search);
    const where: Prisma.CustomerWhereInput = {
      deletedAt: null,
      ...(search && {
        OR: [
          { name: { contains: search, mode: 'insensitive' } },
          { email: { contains: search, mode: 'insensitive' } },
          ...(digits ? [{ phone: { contains: digits } }, { cpf: { contains: digits } }] : []),
        ],
      }),
    };

    const [total, customers] = await Promise.all([
      prisma.customer.count({ where }),
      prisma.customer.findMany({
        where,
        skip: (page - 1) * limit,
        take: limit,
        orderBy: [{ updatedAt: 'desc' }, { createdAt: 'desc' }],
        include: {
          orders: {
            where: { deletedAt: null, status: { notIn: ['CANCELLED', 'REFUNDED'] } },
            select: { total: true, createdAt: true },
            orderBy: { createdAt: 'desc' },
          },
        },
      }),
    ]);

    return {
      data: customers.map((customer) => {
        const totalSpent = customer.orders.reduce((sum, order) => sum + Number(order.total), 0);
        return {
          id: customer.id,
          name: customer.name,
          phone: customer.phone,
          cpf: customer.cpf,
          email: customer.email,
          neighborhood: customer.neighborhood,
          city: customer.city,
          state: customer.state,
          storeCredit: Number(customer.storeCredit),
          storefrontConsent: customer.storefrontConsent,
          ordersCount: customer.orders.length,
          totalSpent,
          lastOrderAt: customer.orders[0]?.createdAt.toISOString() ?? null,
          createdAt: customer.createdAt.toISOString(),
        };
      }),
      meta: { total, page, limit, totalPages: Math.ceil(total / limit) },
    };
  }

  async getById(id: string) {
    const customer = await prisma.customer.findFirst({
      where: { id, deletedAt: null },
      include: {
        orders: {
          where: { deletedAt: null },
          orderBy: { createdAt: 'desc' },
          take: 50,
          select: {
            id: true,
            code: true,
            status: true,
            channel: true,
            paymentMethod: true,
            total: true,
            createdAt: true,
            items: {
              select: {
                id: true,
                quantity: true,
                unitPrice: true,
                totalPrice: true,
                product: { select: { name: true } },
                kit: { select: { name: true } },
              },
            },
          },
        },
      },
    });

    if (!customer) throw new AppError('Cliente não encontrado.', 404);

    const validOrders = customer.orders.filter(
      (order) => order.status !== 'CANCELLED' && order.status !== 'REFUNDED',
    );
    const totalSpent = validOrders.reduce((sum, order) => sum + Number(order.total), 0);
    const ordersCount = validOrders.length;

    return {
      id: customer.id,
      name: customer.name,
      phone: customer.phone,
      cpf: customer.cpf,
      email: customer.email,
      street: customer.street,
      number: customer.number,
      complement: customer.complement,
      neighborhood: customer.neighborhood,
      city: customer.city,
      state: customer.state,
      reference: customer.reference,
      notes: customer.notes,
      storefrontConsent: customer.storefrontConsent,
      storeCredit: Number(customer.storeCredit),
      createdAt: customer.createdAt.toISOString(),
      updatedAt: customer.updatedAt.toISOString(),
      summary: {
        ordersCount,
        totalSpent,
        averageTicket: ordersCount > 0 ? totalSpent / ordersCount : 0,
      },
      orders: customer.orders.map((order) => ({
        id: order.id,
        code: order.code,
        status: order.status,
        channel: order.channel,
        paymentMethod: order.paymentMethod,
        total: Number(order.total),
        createdAt: order.createdAt.toISOString(),
        items: order.items.map((item) => ({
          id: item.id,
          name: item.product?.name ?? item.kit?.name ?? 'Item',
          quantity: item.quantity,
          unitPrice: Number(item.unitPrice),
          totalPrice: Number(item.totalPrice),
        })),
      })),
    };
  }

  async lookupForPos(query: LookupCustomerQuery) {
    const cpf = normalizeCpf(query.cpf);
    const phone = normalizePhone(query.phone);
    const text = query.query?.trim();
    const digits = normalizeDigits(text);

    if (!cpf && !phone && (!text || text.length < 2)) {
      return { found: false as const, customer: null };
    }

    const where: Prisma.CustomerWhereInput = cpf
      ? { deletedAt: null, cpf }
      : phone
        ? { deletedAt: null, phone }
        : {
            deletedAt: null,
            OR: [
              ...(digits ? [{ cpf: digits }, { phone: digits }] : []),
              { name: { contains: text!, mode: 'insensitive' } },
            ],
          };

    const customer = await prisma.customer.findFirst({
      where,
      include: {
        _count: {
          select: {
            orders: { where: { deletedAt: null, status: { notIn: ['CANCELLED', 'REFUNDED'] } } },
          },
        },
      },
    });

    if (!customer) return { found: false as const, customer: null };

    return {
      found: true as const,
      customer: {
        id: customer.id,
        name: customer.name,
        phone: customer.phone,
        cpf: customer.cpf,
        email: customer.email,
        storeCredit: Number(customer.storeCredit),
        ordersCount: customer._count.orders,
      },
    };
  }

  async lookupForStorefront(input: { phone: string; cpf: string }) {
    const phone = normalizePhone(input.phone);
    const cpf = normalizeCpf(input.cpf);
    if (!phone || !cpf) {
      return { found: false as const, customer: null };
    }

    const customer = await prisma.customer.findFirst({
      where: {
        deletedAt: null,
        storefrontConsent: true,
        phone,
        cpf,
      },
      select: {
        name: true,
        email: true,
        street: true,
        number: true,
        complement: true,
        neighborhood: true,
        city: true,
        state: true,
        reference: true,
      },
    });

    if (!customer) return { found: false as const, customer: null };

    return { found: true as const, customer };
  }

  async create(input: CreateCustomerInput) {
    const phone = normalizePhone(input.phone);
    const cpf = normalizeCpf(input.cpf);
    if (!phone && !cpf) {
      throw new AppError('Informe ao menos um telefone válido ou CPF do cliente.', 400);
    }

    await this.ensureUniqueIdentifiers(phone, cpf);

    const created = await prisma.customer.create({
      data: {
        name: input.name,
        phone,
        cpf,
        email: input.email ?? null,
        street: input.street ?? null,
        number: input.number ?? null,
        complement: input.complement ?? null,
        neighborhood: input.neighborhood ?? null,
        city: input.city ?? null,
        state: input.state ?? null,
        reference: input.reference ?? null,
        notes: input.notes ?? null,
      },
    });

    return {
      ...created,
      storeCredit: Number(created.storeCredit),
    };
  }

  async update(id: string, input: UpdateCustomerInput) {
    const existing = await prisma.customer.findFirst({ where: { id, deletedAt: null } });
    if (!existing) throw new AppError('Cliente não encontrado.', 404);

    const phone = input.phone !== undefined ? normalizePhone(input.phone) : existing.phone;
    const cpf = input.cpf !== undefined ? normalizeCpf(input.cpf) : existing.cpf;
    if (!phone && !cpf) {
      throw new AppError('O cliente deve manter ao menos um telefone válido ou CPF.', 400);
    }

    await this.ensureUniqueIdentifiers(phone, cpf, id);

    const updated = await prisma.customer.update({
      where: { id },
      data: {
        ...(input.name !== undefined && { name: input.name }),
        ...(input.phone !== undefined && { phone }),
        ...(input.cpf !== undefined && { cpf }),
        ...(input.email !== undefined && { email: input.email }),
        ...(input.street !== undefined && { street: input.street }),
        ...(input.number !== undefined && { number: input.number }),
        ...(input.complement !== undefined && { complement: input.complement }),
        ...(input.neighborhood !== undefined && { neighborhood: input.neighborhood }),
        ...(input.city !== undefined && { city: input.city }),
        ...(input.state !== undefined && { state: input.state }),
        ...(input.reference !== undefined && { reference: input.reference }),
        ...(input.notes !== undefined && { notes: input.notes }),
      },
    });

    return {
      ...updated,
      storeCredit: Number(updated.storeCredit),
    };
  }

  async delete(id: string) {
    const existing = await prisma.customer.findFirst({ where: { id, deletedAt: null } });
    if (!existing) throw new AppError('Cliente não encontrado.', 404);

    await prisma.customer.update({
      where: { id },
      data: { deletedAt: new Date() },
    });

    return { message: 'Cliente removido com sucesso.' };
  }

  private async ensureUniqueIdentifiers(
    phone: string | null,
    cpf: string | null,
    ignoreId?: string,
  ) {
    if (cpf) {
      const conflict = await prisma.customer.findFirst({
        where: { cpf, ...(ignoreId && { id: { not: ignoreId } }) },
        select: { id: true },
      });
      if (conflict) throw new AppError('Já existe um cliente cadastrado com este CPF.', 409);
    }

    if (phone) {
      const conflict = await prisma.customer.findFirst({
        where: { phone, ...(ignoreId && { id: { not: ignoreId } }) },
        select: { id: true },
      });
      if (conflict) throw new AppError('Já existe um cliente cadastrado com este telefone.', 409);
    }
  }
}
