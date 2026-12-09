import axios from 'axios';
import { createHash, randomUUID } from 'node:crypto';
import {
  FiscalDocumentStatus,
  FiscalIssuanceAttemptStatus,
  OrderStatus,
  Prisma,
} from '@prisma/client';
import { prisma } from '../../database/prisma.js';
import { env } from '../../env/index.js';
import { AppError } from '../../shared/errors/AppError.js';
import { io } from '../../shared/socket/socket.js';
import { buildNfcePrintPayload } from './fiscal-print.utils.js';
import { getFiscalClient } from './fiscal.client.js';
import type { FiscalSettingsMultipart } from './fiscal.multipart.js';
import { buildFiscalCompanyVersionIdempotencyKey, toFiscalFormData } from './fiscal.multipart.js';
import {
  classifyFiscalRecoveryResponse,
  fiscalApiUnavailableCode,
  fiscalReconciliationInconclusiveCode,
} from './fiscal-reconciliation.utils.js';
import {
  mapFiscalCancellation,
  mapFiscalConsultation,
  resolveCancellationIdempotencyKey,
  type FiscalSituationResponse,
} from './fiscal.post-issuance.js';
import {
  allocateDiscount,
  allocateShipping,
  formatCents,
  isValidCpf,
  mapFiscalPayments,
  validateFiscalProduct,
} from './fiscal.utils.js';
import type { FiscalDocumentsQuery, FiscalSummaryQuery } from './fiscal.schemas.js';

type FiscalApiResponse = {
  numero?: string | number;
  serie?: string | number;
  ambiente?: string;
  chave_nfe?: string;
  status_sefaz?: string | number;
  motivo_sefaz?: string;
  protocolo?: string | number;
  xml_base64?: string;
  pdf_base64?: string;
  status?: string;
  requires_reconciliation?: boolean;
};

const orderInclude = Prisma.validator<Prisma.OrderInclude>()({
  items: {
    include: {
      product: {
        include: { barcodes: { where: { isPrimary: true }, take: 1 } },
      },
      kit: { select: { id: true, name: true } },
    },
  },
  posPayments: { orderBy: { createdAt: 'asc' } },
});

type FiscalOrder = Prisma.OrderGetPayload<{ include: typeof orderInclude }>;
type FiscalIdentity = {
  externalCompanyId: string;
  environment: 'HOMOLOGACAO' | 'PRODUCAO';
};

const retryOrderStatuses = new Set<OrderStatus>([
  OrderStatus.CONFIRMED,
  OrderStatus.PROCESSING,
  OrderStatus.SHIPPED,
  OrderStatus.DELIVERED,
]);

function fiscalSnapshot(item: FiscalOrder['items'][number]) {
  return {
    name: item.fiscalDescription ?? item.product?.name ?? 'Produto',
    status: item.fiscalStatus ?? item.product?.fiscalStatus ?? null,
    profile: item.fiscalProfile ?? item.product?.fiscalProfile ?? null,
    ncm: item.fiscalNcm ?? item.product?.ncm ?? null,
    cest: item.fiscalCest ?? item.product?.cest ?? null,
    cfop: item.fiscalCfop ?? item.product?.cfop ?? null,
    origin: item.fiscalOrigin ?? item.product?.origin ?? null,
    csosn: item.fiscalCsosn ?? item.product?.csosn ?? null,
    pisCst: item.fiscalPisCst ?? item.product?.pisCst ?? null,
    cofinsCst: item.fiscalCofinsCst ?? item.product?.cofinsCst ?? null,
    taxableUnit: item.fiscalTaxableUnit ?? item.product?.taxableUnit ?? null,
  };
}

export const fiscalIdempotencyKeyPattern = /^[A-Za-z0-9._:-]+$/;

export function normalizeFiscalIdempotencyKey(value: string | undefined, required = false) {
  const normalized = value?.trim();
  if (
    (!normalized && required) ||
    (normalized !== undefined &&
      (normalized.length === 0 ||
        normalized.length > 128 ||
        !fiscalIdempotencyKeyPattern.test(normalized)))
  ) {
    throw new AppError(
      required && !normalized
        ? 'Header Idempotency-Key é obrigatório.'
        : 'Header Idempotency-Key inválido.',
      400,
    );
  }
  return normalized;
}

export function hashFiscalRequest(payload: unknown) {
  const effectivePayload =
    payload && typeof payload === 'object' && !Array.isArray(payload)
      ? Object.fromEntries(
          Object.entries(payload as Record<string, unknown>).filter(
            ([key]) => key !== 'idempotencyKey',
          ),
        )
      : payload;
  return createHash('sha256').update(JSON.stringify(effectivePayload)).digest('hex');
}

export function isTerminalFiscalAttemptStatus(status: FiscalIssuanceAttemptStatus) {
  const terminalStatuses: FiscalIssuanceAttemptStatus[] = [
    FiscalIssuanceAttemptStatus.AUTHORIZED,
    FiscalIssuanceAttemptStatus.REJECTED,
    FiscalIssuanceAttemptStatus.ERROR,
    FiscalIssuanceAttemptStatus.UNKNOWN,
  ];
  return terminalStatuses.includes(status);
}

export const fiscalDocumentListSelect = Prisma.validator<Prisma.FiscalDocumentSelect>()({
  id: true,
  orderId: true,
  model: true,
  environment: true,
  status: true,
  number: true,
  series: true,
  accessKey: true,
  protocol: true,
  sefazStatus: true,
  sefazReason: true,
  errorMessage: true,
  xmlBase64: true,
  pdfBase64: true,
  cancellationStatus: true,
  cancellationReason: true,
  cancellationProtocol: true,
  cancellationSefazStatus: true,
  cancellationSefazReason: true,
  cancellationXmlBase64: true,
  cancellationPdfBase64: true,
  cancelledAt: true,
  lastReconciledAt: true,
  createdAt: true,
  updatedAt: true,
  order: {
    select: {
      id: true,
      code: true,
      customerName: true,
      customerCpf: true,
      total: true,
      createdAt: true,
      channel: true,
    },
  },
});

type FiscalDocumentListRecord = Prisma.FiscalDocumentGetPayload<{
  select: typeof fiscalDocumentListSelect;
}>;

export function toFiscalDocumentListItem(record: FiscalDocumentListRecord) {
  const { order, xmlBase64, pdfBase64, cancellationXmlBase64, cancellationPdfBase64, ...document } =
    record;
  return {
    ...document,
    xmlAvailable: Boolean(xmlBase64),
    pdfAvailable: Boolean(pdfBase64),
    cancellationXmlAvailable: Boolean(cancellationXmlBase64),
    cancellationPdfAvailable: Boolean(cancellationPdfBase64),
    canRetry: document.status === FiscalDocumentStatus.REJECTED,
    order: { ...order, total: Number(order.total) },
  };
}

type FiscalStatusCount = { status: FiscalDocumentStatus; _count: { _all: number } };

export function buildFiscalSummary(
  groupedCounts: FiscalStatusCount[],
  authorizedGrossAmount: Prisma.Decimal | number | null,
  cancelledGrossAmount: Prisma.Decimal | number | null,
) {
  const counts = Object.fromEntries(
    Object.values(FiscalDocumentStatus).map((status) => [status, 0]),
  ) as Record<FiscalDocumentStatus, number>;
  for (const group of groupedCounts) counts[group.status] = group._count._all;

  return {
    totalDocuments: Object.values(counts).reduce((total, count) => total + count, 0),
    counts,
    authorizedGrossAmount: Number(authorizedGrossAmount ?? 0),
    cancelledGrossAmount: Number(cancelledGrossAmount ?? 0),
  };
}

const secretKeyPattern =
  /senha|password|csc.*token|certificado_(?:path|base64)|certificate(?:path|base64)|(^|_)token($|_)|secret|xml|pdf/i;

function safeCompanyMetadata(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(safeCompanyMetadata);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.entries(value)
      .filter(([key]) => !secretKeyPattern.test(key))
      .map(([key, nested]) => [key, safeCompanyMetadata(nested)]),
  );
}

export function extractExternalCompanyId(value: unknown) {
  if (!value || typeof value !== 'object') return null;
  const record = value as Record<string, unknown>;
  const candidates = [record.id, record.empresa_id];
  if (record.data && typeof record.data === 'object') {
    const data = record.data as Record<string, unknown>;
    candidates.push(data.id, data.empresa_id);
  }
  if (record.empresa && typeof record.empresa === 'object') {
    const company = record.empresa as Record<string, unknown>;
    candidates.push(company.id, company.empresa_id);
  }
  const id = candidates.find(
    (candidate) => typeof candidate === 'string' || typeof candidate === 'number',
  );
  return id === undefined ? null : String(id);
}

export function extractNewCompanyVersionId(value: unknown, sourceExternalCompanyId: string) {
  if (!value || typeof value !== 'object') return null;
  const record = value as Record<string, unknown>;
  const container =
    record.data && typeof record.data === 'object'
      ? (record.data as Record<string, unknown>)
      : record;
  if (!container.empresa || typeof container.empresa !== 'object') return null;
  const versionId = (container.empresa as Record<string, unknown>).id;
  if (typeof versionId !== 'string' && typeof versionId !== 'number') return null;
  const normalizedId = String(versionId);
  return normalizedId !== sourceExternalCompanyId ? normalizedId : null;
}

export function selectFiscalIdentity(
  document: FiscalIdentity | null | undefined,
  settings: FiscalIdentity | null | undefined,
): FiscalIdentity | null {
  const identity = document ?? settings;
  return identity
    ? {
        externalCompanyId: identity.externalCompanyId,
        environment: identity.environment,
      }
    : null;
}

function companyFromResponse(value: unknown) {
  if (!value || typeof value !== 'object') return value;
  const record = value as Record<string, unknown>;
  return record.empresa ?? record.data ?? value;
}

function settingsResponse(
  settings: { id: string; environment: 'HOMOLOGACAO' | 'PRODUCAO' },
  company: unknown,
) {
  return {
    id: settings.id,
    ambiente: settings.environment === 'PRODUCAO' ? 1 : 2,
    empresa: safeCompanyMetadata(companyFromResponse(company)),
  };
}

function documentMetadata(document: {
  id: string;
  orderId: string;
  model: number;
  environment: string;
  externalCompanyId: string;
  status: string;
  idempotencyKey: string;
  number: string | null;
  series: string | null;
  accessKey: string | null;
  protocol: string | null;
  sefazStatus: string | null;
  sefazReason: string | null;
  errorMessage: string | null;
  xmlBase64: string | null;
  pdfBase64: string | null;
  cancellationStatus: string | null;
  cancellationReason: string | null;
  cancellationIdempotencyKey: string | null;
  cancellationProtocol: string | null;
  cancellationSefazStatus: string | null;
  cancellationSefazReason: string | null;
  cancellationXmlBase64: string | null;
  cancellationPdfBase64: string | null;
  cancelledAt: Date | null;
  lastReconciledAt: Date | null;
  reconciliationAttempts: number;
  nextReconciliationAt: Date | null;
  reconciliationClaimToken: string | null;
  reconciliationClaimUntil: Date | null;
  createdAt: Date;
  updatedAt: Date;
}) {
  const {
    xmlBase64,
    pdfBase64,
    cancellationXmlBase64,
    cancellationPdfBase64,
    externalCompanyId: _externalCompanyId,
    idempotencyKey: _idempotencyKey,
    cancellationIdempotencyKey: _cancellationIdempotencyKey,
    reconciliationAttempts: _reconciliationAttempts,
    nextReconciliationAt: _nextReconciliationAt,
    reconciliationClaimToken: _reconciliationClaimToken,
    reconciliationClaimUntil: _reconciliationClaimUntil,
    ...metadata
  } = document;
  return {
    ...metadata,
    xmlAvailable: Boolean(xmlBase64),
    pdfAvailable: Boolean(pdfBase64),
    cancellationXmlAvailable: Boolean(cancellationXmlBase64),
    cancellationPdfAvailable: Boolean(cancellationPdfBase64),
    canRetry: metadata.status === FiscalDocumentStatus.REJECTED,
  };
}

export const fiscalAttemptListSelect = Prisma.validator<Prisma.FiscalIssuanceAttemptSelect>()({
  id: true,
  sequence: true,
  status: true,
  environment: true,
  number: true,
  series: true,
  accessKey: true,
  protocol: true,
  sefazStatus: true,
  sefazReason: true,
  errorMessage: true,
  xmlBase64: true,
  pdfBase64: true,
  requestedBy: { select: { id: true, name: true } },
  completedAt: true,
  createdAt: true,
  updatedAt: true,
});

type FiscalAttemptListRecord = Prisma.FiscalIssuanceAttemptGetPayload<{
  select: typeof fiscalAttemptListSelect;
}>;

export function toFiscalAttemptListItem(attempt: FiscalAttemptListRecord) {
  const { xmlBase64, pdfBase64, ...metadata } = attempt;
  return {
    ...metadata,
    xmlAvailable: Boolean(xmlBase64),
    pdfAvailable: Boolean(pdfBase64),
  };
}

function buildFiscalIssuancePayload(
  order: FiscalOrder,
  identity: FiscalIdentity,
  idempotencyKey: string,
  retry: boolean,
) {
  const validStatus = retryOrderStatuses.has(order.status);
  if (!validStatus) {
    throw new AppError(
      retry
        ? 'A NFC-e só pode ser reemitida para uma venda ativa e concluída.'
        : 'Somente pedidos confirmados podem emitir NFC-e.',
      422,
    );
  }
  if (order.items.some((item) => item.kitId !== null)) {
    throw new AppError(
      'A emissão fiscal de vendas com kit ainda não é suportada. Venda os componentes separadamente.',
      422,
    );
  }
  if (order.items.length === 0 || order.items.some((item) => !item.product)) {
    throw new AppError('A venda possui item sem produto fiscal associado.', 422);
  }
  for (const item of order.items) validateFiscalProduct(fiscalSnapshot(item));
  if (order.customerCpf && !isValidCpf(order.customerCpf)) {
    throw new AppError('O CPF do destinatário é inválido para emissão fiscal.', 422);
  }

  const lineTotals = order.items.map((item) => Math.round(Number(item.totalPrice) * 100));
  const discountCents = Math.round(Number(order.discount) * 100);
  const shippingCents = Math.round(Number(order.shippingCost ?? 0) * 100);
  const discounts = allocateDiscount(lineTotals, discountCents);
  const shippings = allocateShipping(lineTotals, shippingCents);
  const subtotalCents = lineTotals.reduce((sum, value) => sum + value, 0);
  const netOrderCents = subtotalCents + shippingCents - discountCents;

  const rawPayments =
    order.posPayments.length > 0
      ? order.posPayments.map((payment) => ({
          method: payment.method,
          amountCents: Math.round(Number(payment.amount) * 100),
          amountTenderedCents:
            payment.amountTendered === null
              ? null
              : Math.round(Number(payment.amountTendered) * 100),
          changeCents: Math.round(Number(payment.changeAmount) * 100),
          installments: payment.installments,
          authorizationCode: payment.authorizationCode,
        }))
      : [
          {
            method: (order.paymentMethod ?? 'PIX') as 'CASH' | 'PIX' | 'CREDIT_CARD',
            amountCents: netOrderCents,
            amountTenderedCents: null,
            changeCents: 0,
            installments: 1,
            authorizationCode: null,
          },
        ];

  const paymentResult = mapFiscalPayments(rawPayments);
  const orderTotalCents = Math.round(Number(order.total) * 100);
  const paymentsTotalCents = rawPayments.reduce((sum, payment) => sum + payment.amountCents, 0);
  const expectedTotalCents = order.posPayments.length > 0 ? orderTotalCents : netOrderCents;
  if (netOrderCents !== expectedTotalCents || paymentsTotalCents !== expectedTotalCents) {
    throw new AppError('Os totais da venda, desconto e pagamentos estão inconsistentes.', 422);
  }

  return {
    empresa_id: identity.externalCompanyId,
    ambiente: identity.environment === 'PRODUCAO' ? 1 : 2,
    ...(order.customerCpf
      ? {
          destinatario: {
            cpf: order.customerCpf.replace(/\D/g, ''),
            nome: order.customerName,
          },
        }
      : {}),
    itens: order.items.map((item, index) => {
      const product = fiscalSnapshot(item);
      return {
        codigo: item.fiscalProductCode ?? item.product?.sku ?? item.product?.id ?? 'ITEM',
        descricao: product.name,
        ncm: product.ncm!,
        ...(product.cest ? { cest: product.cest } : {}),
        cfop: product.cfop!,
        origem: product.origin!,
        csosn: product.csosn!,
        pis_cst: product.pisCst!,
        cofins_cst: product.cofinsCst!,
        unidade: product.taxableUnit!,
        quantidade: item.quantity,
        valor_unitario: Number(item.unitPrice),
        desconto: Number(formatCents(discounts[index]!)),
        ...(shippingCents > 0 ? { frete: Number(formatCents(shippings[index]!)) } : {}),
        gtin: item.fiscalGtin ?? item.product?.barcodes?.[0]?.code ?? null,
      };
    }),
    ...(shippingCents > 0 ? { frete: Number(formatCents(shippingCents)) } : {}),
    pagamentos: paymentResult.payments,
    ...(paymentResult.changeCents > 0
      ? { troco: Number(formatCents(paymentResult.changeCents)) }
      : {}),
    idempotencyKey,
  };
}

type FiscalIssuancePayload = ReturnType<typeof buildFiscalIssuancePayload>;

function sanitizedIntegrationError(error: unknown) {
  if (axios.isAxiosError(error)) {
    if (error.code === 'ECONNABORTED' || error.code === 'ETIMEDOUT') {
      return 'A API fiscal não respondeu dentro do prazo.';
    }
    if (error.response) return `A API fiscal retornou HTTP ${error.response.status}.`;
    return 'Não foi possível conectar à API fiscal.';
  }
  return 'Falha inesperada na integração fiscal.';
}

function clientIntegrationError(error: unknown): AppError | null {
  if (
    !axios.isAxiosError(error) ||
    !error.response ||
    ![400, 409, 422].includes(error.response.status)
  ) {
    return null;
  }
  const data = error.response.data;
  if (!data || typeof data !== 'object') return null;
  const record = data as Record<string, unknown>;
  const validationMessages =
    record.errors && typeof record.errors === 'object'
      ? Object.values(record.errors as Record<string, unknown>)
          .flatMap((value) => (Array.isArray(value) ? value : [value]))
          .filter((value): value is string => typeof value === 'string')
      : [];
  const message =
    validationMessages.join(' ') ||
    (typeof record.erro === 'string' ? record.erro : '') ||
    (typeof record.message === 'string' ? record.message : '') ||
    'A API fiscal rejeitou os dados informados.';
  return new AppError(message, error.response.status);
}

function responseFromError(error: unknown): FiscalApiResponse | null {
  if (
    !axios.isAxiosError(error) ||
    !error.response?.data ||
    typeof error.response.data !== 'object'
  ) {
    return null;
  }
  const data = error.response.data as FiscalApiResponse;
  return data.status_sefaz !== undefined ? data : null;
}

export class FiscalService {
  async listDocuments(query: FiscalDocumentsQuery) {
    const { page, limit, search, status, environment, startDate, endDate } = query;
    const where: Prisma.FiscalDocumentWhereInput = {
      ...(status ? { status } : {}),
      ...(environment ? { environment } : {}),
      ...(startDate || endDate
        ? {
            createdAt: {
              ...(startDate ? { gte: new Date(startDate) } : {}),
              ...(endDate ? { lte: new Date(endDate) } : {}),
            },
          }
        : {}),
      ...(search
        ? {
            OR: [
              { accessKey: { contains: search, mode: 'insensitive' } },
              { number: { contains: search, mode: 'insensitive' } },
              { order: { code: { contains: search, mode: 'insensitive' } } },
              { order: { customerName: { contains: search, mode: 'insensitive' } } },
              { order: { customerCpf: { contains: search, mode: 'insensitive' } } },
            ],
          }
        : {}),
    };
    const [documents, total] = await prisma.$transaction([
      prisma.fiscalDocument.findMany({
        where,
        select: fiscalDocumentListSelect,
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        skip: (page - 1) * limit,
        take: limit,
      }),
      prisma.fiscalDocument.count({ where }),
    ]);

    return {
      data: documents.map(toFiscalDocumentListItem),
      meta: { total, page, limit, totalPages: Math.ceil(total / limit) },
    };
  }

  async getSummary(query: FiscalSummaryQuery) {
    const { environment, startDate, endDate } = query;
    const documentWhere: Prisma.FiscalDocumentWhereInput = {
      ...(environment ? { environment } : {}),
      ...(startDate || endDate
        ? {
            createdAt: {
              ...(startDate ? { gte: new Date(startDate) } : {}),
              ...(endDate ? { lte: new Date(endDate) } : {}),
            },
          }
        : {}),
    };
    const orderDocumentWhere = (status: FiscalDocumentStatus): Prisma.OrderWhereInput => ({
      fiscalDocument: { is: { ...documentWhere, status } },
    });
    const [groupedCounts, authorized, cancelled] = await prisma.$transaction([
      prisma.fiscalDocument.groupBy({
        by: ['status'],
        where: documentWhere,
        _count: { _all: true },
      }),
      prisma.order.aggregate({
        where: orderDocumentWhere(FiscalDocumentStatus.AUTHORIZED),
        _sum: { total: true },
      }),
      prisma.order.aggregate({
        where: orderDocumentWhere(FiscalDocumentStatus.CANCELLED),
        _sum: { total: true },
      }),
    ]);

    return buildFiscalSummary(groupedCounts, authorized._sum.total, cancelled._sum.total);
  }

  async getSettings() {
    const settings = await prisma.fiscalSettings.findUnique({ where: { id: 'singleton' } });
    if (!settings) return null;
    try {
      const response = await getFiscalClient().get(
        `empresas/${encodeURIComponent(settings.externalCompanyId)}`,
      );
      return settingsResponse(settings, response.data);
    } catch (error) {
      throw clientIntegrationError(error) ?? new AppError(sanitizedIntegrationError(error), 502);
    }
  }

  async updateSettings(input: FiscalSettingsMultipart) {
    const current = await prisma.fiscalSettings.findUnique({ where: { id: 'singleton' } });
    try {
      const form = toFiscalFormData(input);
      const response = current
        ? await getFiscalClient().post(
            `empresas/${encodeURIComponent(current.externalCompanyId)}/versions`,
            form,
            {
              headers: {
                'Idempotency-Key': buildFiscalCompanyVersionIdempotencyKey(
                  current.externalCompanyId,
                  input,
                ),
              },
            },
          )
        : await getFiscalClient().post('empresas', form);
      const companyId = current
        ? extractNewCompanyVersionId(response.data, current.externalCompanyId)
        : extractExternalCompanyId(response.data);
      if (!companyId)
        throw new AppError(
          current
            ? 'A API fiscal não retornou uma nova versão da empresa.'
            : 'A API fiscal não retornou o identificador da empresa.',
          502,
        );
      const settings = await prisma.fiscalSettings.upsert({
        where: { id: 'singleton' },
        create: { id: 'singleton', externalCompanyId: companyId, environment: input.environment },
        update: { externalCompanyId: companyId, environment: input.environment },
      });
      return settingsResponse(settings, response.data);
    } catch (error) {
      if (error instanceof AppError) throw error;
      throw clientIntegrationError(error) ?? new AppError(sanitizedIntegrationError(error), 502);
    }
  }

  async getDocument(orderId: string) {
    const document = await prisma.fiscalDocument.findUnique({ where: { orderId } });
    if (!document) throw new AppError('Documento fiscal não encontrado.', 404);
    return documentMetadata(document);
  }

  async getAttempts(orderId: string) {
    const document = await prisma.fiscalDocument.findUnique({
      where: { orderId },
      select: {
        attempts: {
          select: fiscalAttemptListSelect,
          orderBy: { sequence: 'desc' },
        },
      },
    });
    if (!document) throw new AppError('Documento fiscal não encontrado.', 404);
    return { data: document.attempts.map(toFiscalAttemptListItem) };
  }

  async getDocumentFile(orderId: string, type: 'xml' | 'pdf') {
    const document = await prisma.fiscalDocument.findUnique({
      where: { orderId },
      include: { order: { select: { code: true } } },
    });
    if (!document) throw new AppError('Documento fiscal não encontrado.', 404);
    const encoded = type === 'xml' ? document.xmlBase64 : document.pdfBase64;
    if (!encoded) throw new AppError(`Arquivo ${type.toUpperCase()} não disponível.`, 404);
    const buffer = this.decodeFiscalFile(encoded, type);
    return {
      buffer,
      filename: `nfce-${this.safeFilenamePart(document.order.code)}.${type}`,
    };
  }

  async getCancellationFile(orderId: string, type: 'xml' | 'pdf') {
    const document = await prisma.fiscalDocument.findUnique({
      where: { orderId },
      include: { order: { select: { code: true } } },
    });
    if (!document) throw new AppError('Documento fiscal não encontrado.', 404);
    const encoded =
      type === 'xml' ? document.cancellationXmlBase64 : document.cancellationPdfBase64;
    if (!encoded) {
      throw new AppError(`Arquivo de cancelamento ${type.toUpperCase()} não disponível.`, 404);
    }
    const buffer = this.decodeFiscalFile(encoded, type);
    return {
      buffer,
      filename: `nfce-cancelamento-${this.safeFilenamePart(document.order.code)}.${type}`,
    };
  }

  async reconcile(orderId: string, userId?: string) {
    const document = await prisma.fiscalDocument.findUnique({
      where: { orderId },
      include: { attempts: { orderBy: { sequence: 'desc' }, take: 1 } },
    });
    if (!document) throw new AppError('Documento fiscal não encontrado.', 404);
    const attempt = document.attempts[0];
    if (!document.accessKey) {
      if (!attempt) throw new AppError('Documento fiscal sem tentativa de emissão.', 422);
      const recovered = await this.recoverFiscalStatus(document.id, attempt);
      const reconciledAt = new Date();
      if (recovered) {
        const reconciled = await prisma.fiscalDocument.update({
          where: { id: document.id },
          data: { lastReconciledAt: reconciledAt },
        });
        await this.audit(userId, 'FISCAL_DOCUMENT_RECONCILED', document.id, {
          orderId,
          outcome: reconciled.status,
        });
        return documentMetadata(reconciled);
      }
      await this.persistIssuanceState(
        document.id,
        attempt.id,
        attempt.idempotencyKey,
        FiscalIssuanceAttemptStatus.UNKNOWN,
        { errorMessage: 'O status da transmissão não foi localizado pela API fiscal.' },
        true,
      );
      await prisma.fiscalDocument.update({
        where: { id: document.id },
        data: { lastReconciledAt: reconciledAt },
      });
      throw new AppError(
        'Não foi possível reconciliar a emissão pela Idempotency-Key da tentativa.',
        409,
        true,
        fiscalReconciliationInconclusiveCode,
      );
    }
    try {
      const response = await getFiscalClient().post<FiscalSituationResponse>(
        'nfce/consultar-situacao-empresa',
        {
          empresa_id: document.externalCompanyId,
          chave: document.accessKey,
          ambiente: document.environment === 'PRODUCAO' ? 1 : 2,
        },
      );
      const mapped = mapFiscalConsultation(response.data);
      const now = new Date();
      const updated = await prisma.$transaction(async (tx) => {
        if (attempt && ['AUTHORIZED', 'CANCELLED'].includes(mapped.outcome)) {
          await tx.fiscalIssuanceAttempt.updateMany({
            where: {
              id: attempt.id,
              status: {
                in: [
                  FiscalIssuanceAttemptStatus.PENDING,
                  FiscalIssuanceAttemptStatus.PROCESSING,
                  FiscalIssuanceAttemptStatus.UNKNOWN,
                ],
              },
            },
            data: {
              status: FiscalIssuanceAttemptStatus.AUTHORIZED,
              protocol: mapped.protocol,
              sefazStatus: mapped.code,
              sefazReason: mapped.reason,
              completedAt: now,
            },
          });
        }
        return tx.fiscalDocument.update({
          where: { id: document.id },
          data: {
            ...(mapped.status && document.status !== 'CANCELLED' ? { status: mapped.status } : {}),
            ...(mapped.protocol && mapped.outcome === 'AUTHORIZED'
              ? { protocol: mapped.protocol }
              : {}),
            sefazStatus: mapped.code,
            sefazReason: mapped.reason,
            lastReconciledAt: now,
            ...(mapped.outcome === 'CANCELLED'
              ? {
                  cancellationStatus: 'CONFIRMED',
                  cancellationProtocol: mapped.eventProtocol,
                  cancellationSefazStatus: mapped.code,
                  cancellationSefazReason: mapped.reason,
                  cancelledAt:
                    document.cancelledAt ??
                    (mapped.eventDate && !Number.isNaN(new Date(mapped.eventDate).getTime())
                      ? new Date(mapped.eventDate)
                      : now),
                }
              : mapped.outcome === 'AUTHORIZED' &&
                  ['PROCESSING', 'UNKNOWN'].includes(document.cancellationStatus ?? '')
                ? {
                    cancellationStatus: 'REJECTED',
                    cancellationIdempotencyKey: null,
                    cancellationSefazStatus: mapped.code,
                    cancellationSefazReason:
                      'A consulta confirmou que a NFC-e continua autorizada e sem cancelamento localizado.',
                  }
                : {}),
          },
        });
      });
      await this.audit(userId, 'FISCAL_DOCUMENT_RECONCILED', document.id, {
        orderId,
        outcome: mapped.outcome,
        cStat: mapped.code,
      });
      return documentMetadata(updated);
    } catch (error) {
      if (error instanceof AppError) throw error;
      throw new AppError(sanitizedIntegrationError(error), 502);
    }
  }

  async cancel(
    orderId: string,
    justification: string,
    userId: string,
    requestedIdempotencyKey?: string,
  ) {
    this.requireEmissionEnabled();
    let document = await prisma.fiscalDocument.findUnique({ where: { orderId } });
    if (!document) throw new AppError('Documento fiscal não encontrado.', 404);
    const normalizedReason = justification.trim();
    if (
      document.cancellationStatus !== 'REJECTED' &&
      document.cancellationReason &&
      document.cancellationReason !== normalizedReason
    ) {
      throw new AppError('Este documento já possui cancelamento com outra justificativa.', 409);
    }
    if (document.status === 'CANCELLED') return documentMetadata(document);
    if (document.status !== 'AUTHORIZED') {
      throw new AppError('Somente uma NFC-e autorizada pode ser cancelada.', 422);
    }
    if (!document.accessKey || !document.protocol) {
      throw new AppError('A NFC-e precisa de chave de acesso e protocolo para cancelamento.', 422);
    }
    if (document.cancellationStatus === 'PROCESSING' || document.cancellationStatus === 'UNKNOWN') {
      await this.reconcile(orderId, userId);
      document = (await prisma.fiscalDocument.findUnique({ where: { orderId } }))!;
      if (document.status === 'CANCELLED') return documentMetadata(document);
      if (document.cancellationStatus !== 'REJECTED') {
        throw new AppError(
          'O resultado do cancelamento anterior ainda é inconclusivo. Reconcilie novamente antes de qualquer nova tentativa.',
          409,
        );
      }
    }

    let idempotencyKey: string;
    try {
      const generatedKey = requestedIdempotencyKey ?? `nfce-cancel:${document.id}:${randomUUID()}`;
      idempotencyKey = resolveCancellationIdempotencyKey(
        document.id,
        document.cancellationIdempotencyKey,
        generatedKey,
      );
    } catch (error) {
      throw new AppError(error instanceof Error ? error.message : 'Idempotency-Key inválido.', 400);
    }

    const claim = await prisma.fiscalDocument.updateMany({
      where: {
        id: document.id,
        OR: [{ cancellationStatus: null }, { cancellationStatus: 'REJECTED' }],
      },
      data: {
        cancellationStatus: 'PROCESSING',
        cancellationReason: normalizedReason,
        cancellationIdempotencyKey: idempotencyKey,
      },
    });
    if (claim.count !== 1) {
      const concurrent = await prisma.fiscalDocument.findUnique({ where: { id: document.id } });
      if (concurrent?.status === 'CANCELLED') return documentMetadata(concurrent);
      throw new AppError('O cancelamento desta NFC-e já está em processamento.', 409);
    }

    try {
      const response = await getFiscalClient().post<FiscalSituationResponse>(
        'nfce/cancelar-empresa',
        {
          empresa_id: document.externalCompanyId,
          chave: document.accessKey,
          justificativa: normalizedReason,
          ambiente: document.environment === 'PRODUCAO' ? 1 : 2,
        },
        {
          headers: { 'Idempotency-Key': idempotencyKey },
          validateStatus: (status) => [200, 409, 422, 500, 502, 503].includes(status),
        },
      );
      const mapped = mapFiscalCancellation(response.data, response.status);
      const updated = await this.persistCancellationResult(document.id, response.data, mapped);
      await this.audit(userId, `FISCAL_CANCELLATION_${mapped.outcome}`, document.id, {
        orderId,
        cStat: mapped.code,
      });
      if (mapped.outcome === 'UNKNOWN') {
        throw new AppError(
          'O resultado do cancelamento é inconclusivo. Use a reconciliação antes de tentar novamente.',
          409,
        );
      }
      if (mapped.outcome === 'REJECTED') {
        throw new AppError(
          mapped.reason ?? 'O cancelamento foi rejeitado pela SEFAZ.',
          response.status === 422 ? 422 : 409,
        );
      }
      return documentMetadata(updated);
    } catch (error) {
      if (error instanceof AppError) throw error;
      const updated = await prisma.fiscalDocument.update({
        where: { id: document.id },
        data: { status: 'AUTHORIZED', cancellationStatus: 'UNKNOWN' },
      });
      await this.audit(userId, 'FISCAL_CANCELLATION_UNKNOWN', document.id, { orderId });
      void updated;
      throw new AppError(
        'O resultado do cancelamento é inconclusivo. Use a reconciliação antes de tentar novamente.',
        409,
      );
    }
  }

  async issue(orderId: string, userId?: string, requestedIdempotencyKey?: string) {
    this.requireEmissionEnabled();
    const existing = await prisma.fiscalDocument.findUnique({
      where: { orderId },
      include: { attempts: { orderBy: { sequence: 'desc' }, take: 1 } },
    });
    if (existing) return this.resolveExistingIssue(existing);

    const [settings, order] = await Promise.all([
      prisma.fiscalSettings.findUnique({ where: { id: 'singleton' } }),
      prisma.order.findUnique({ where: { id: orderId }, include: orderInclude }),
    ]);
    if (!settings) throw new AppError('Configure a empresa fiscal antes de emitir NFC-e.', 422);
    if (!order) throw new AppError('Pedido não encontrado.', 404);

    const idempotencyKey =
      normalizeFiscalIdempotencyKey(requestedIdempotencyKey) ?? `nfce:${order.id}`;
    const identity = selectFiscalIdentity(null, settings)!;
    const payload = buildFiscalIssuancePayload(order, identity, idempotencyKey, false);

    try {
      const document = await prisma.fiscalDocument.create({
        data: {
          orderId,
          environment: identity.environment,
          externalCompanyId: identity.externalCompanyId,
          status: 'PROCESSING',
          idempotencyKey,
          attempts: {
            create: {
              sequence: 1,
              status: 'PROCESSING',
              idempotencyKey,
              environment: identity.environment,
              externalCompanyId: identity.externalCompanyId,
              requestHash: hashFiscalRequest(payload),
              requestedById: userId ?? null,
            },
          },
        },
        include: { attempts: { select: { id: true }, take: 1 } },
      });
      return this.transmitIssuance(
        document.id,
        document.attempts[0]!.id,
        idempotencyKey,
        payload,
        userId,
      );
    } catch (error) {
      if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== 'P2002') {
        throw error;
      }
      const repeated = await prisma.fiscalDocument.findUnique({
        where: { orderId },
        include: { attempts: { orderBy: { sequence: 'desc' }, take: 1 } },
      });
      if (repeated) return this.resolveExistingIssue(repeated);
      throw new AppError('Esta Idempotency-Key já pertence a outro documento fiscal.', 409);
    }
  }

  async retry(orderId: string, userId: string, requestedIdempotencyKey?: string) {
    this.requireEmissionEnabled();
    const idempotencyKey = normalizeFiscalIdempotencyKey(requestedIdempotencyKey, true)!;
    try {
      const claim = await prisma.$transaction(
        async (tx) => {
          const document = await tx.fiscalDocument.findUnique({
            where: { orderId },
            include: {
              order: { include: orderInclude },
              attempts: { orderBy: { sequence: 'desc' }, take: 1 },
            },
          });
          if (!document) throw new AppError('Documento fiscal não encontrado.', 404);

          const repeated = await tx.fiscalIssuanceAttempt.findUnique({
            where: { idempotencyKey },
          });
          if (repeated) {
            if (repeated.fiscalDocumentId !== document.id) {
              throw new AppError('Esta Idempotency-Key já pertence a outro documento fiscal.', 409);
            }
            return { replay: true as const, document, attempt: repeated };
          }

          const previousAttempt = document.attempts[0];
          if (
            document.status !== FiscalDocumentStatus.REJECTED ||
            previousAttempt?.status !== FiscalIssuanceAttemptStatus.REJECTED
          ) {
            throw new AppError(
              'Somente uma NFC-e cuja última tentativa foi rejeitada pode ser reemitida.',
              422,
            );
          }

          const identity = selectFiscalIdentity(document, null)!;
          const payload = buildFiscalIssuancePayload(
            document.order,
            identity,
            idempotencyKey,
            true,
          );
          const claimed = await tx.fiscalDocument.updateMany({
            where: {
              id: document.id,
              status: FiscalDocumentStatus.REJECTED,
              idempotencyKey: document.idempotencyKey,
            },
            data: {
              status: FiscalDocumentStatus.PROCESSING,
              idempotencyKey,
              number: null,
              series: null,
              accessKey: null,
              protocol: null,
              sefazStatus: null,
              sefazReason: null,
              xmlBase64: null,
              pdfBase64: null,
              errorMessage: null,
            },
          });
          if (claimed.count !== 1) {
            throw new AppError('Outra reemissão desta NFC-e já foi iniciada.', 409);
          }
          const attempt = await tx.fiscalIssuanceAttempt.create({
            data: {
              fiscalDocumentId: document.id,
              sequence: previousAttempt.sequence + 1,
              status: FiscalIssuanceAttemptStatus.PROCESSING,
              idempotencyKey,
              environment: document.environment,
              externalCompanyId: document.externalCompanyId,
              requestHash: hashFiscalRequest(payload),
              requestedById: userId ?? null,
            },
          });
          return { replay: false as const, document, attempt, payload };
        },
        { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
      );

      if (claim.replay) {
        const terminalDocumentStatuses: FiscalDocumentStatus[] = [
          FiscalDocumentStatus.AUTHORIZED,
          FiscalDocumentStatus.REJECTED,
          FiscalDocumentStatus.CANCELLED,
          FiscalDocumentStatus.ERROR,
        ];
        if (terminalDocumentStatuses.includes(claim.document.status)) {
          return documentMetadata(claim.document);
        }
        const recovered = await this.recoverFiscalStatus(claim.document.id, claim.attempt);
        if (!recovered && claim.document.status === FiscalDocumentStatus.PROCESSING) {
          await this.persistIssuanceState(
            claim.document.id,
            claim.attempt.id,
            claim.attempt.idempotencyKey,
            FiscalIssuanceAttemptStatus.UNKNOWN,
            { errorMessage: 'O status da transmissão não foi localizado pela API fiscal.' },
            true,
          );
        }
        const document =
          recovered ??
          (await prisma.fiscalDocument.findUnique({ where: { id: claim.document.id } }))!;
        return documentMetadata(document);
      }
      return this.transmitIssuance(
        claim.document.id,
        claim.attempt.id,
        idempotencyKey,
        claim.payload,
        userId,
      );
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        ['P2002', 'P2034'].includes(error.code)
      ) {
        throw new AppError('Outra reemissão desta NFC-e já foi iniciada.', 409);
      }
      throw error;
    }
  }

  private async resolveExistingIssue(
    document: Prisma.FiscalDocumentGetPayload<{
      include: { attempts: { orderBy: { sequence: 'desc' }; take: 1 } };
    }>,
  ) {
    const terminalDocumentStatuses: FiscalDocumentStatus[] = [
      FiscalDocumentStatus.AUTHORIZED,
      FiscalDocumentStatus.REJECTED,
      FiscalDocumentStatus.CANCELLED,
      FiscalDocumentStatus.ERROR,
    ];
    if (terminalDocumentStatuses.includes(document.status)) {
      return documentMetadata(document);
    }
    const attempt = document.attempts[0];
    if (attempt) {
      const recovered = await this.recoverFiscalStatus(document.id, attempt);
      if (recovered && recovered.status !== FiscalDocumentStatus.PROCESSING) {
        return documentMetadata(recovered);
      }
      if (!recovered) {
        await this.persistIssuanceState(
          document.id,
          attempt.id,
          attempt.idempotencyKey,
          FiscalIssuanceAttemptStatus.UNKNOWN,
          { errorMessage: 'O status da transmissão não foi localizado pela API fiscal.' },
          true,
        );
      }
    }
    throw new AppError(
      document.status === FiscalDocumentStatus.PROCESSING
        ? 'A emissão deste pedido ainda está em processamento.'
        : 'A emissão possui resultado desconhecido e ainda exige reconciliação.',
      409,
    );
  }

  private requireEmissionEnabled() {
    if (!env.FISCAL_EMISSION_ENABLED) {
      throw new AppError(
        'A emissão fiscal está desabilitada neste ambiente.',
        503,
        true,
        'FISCAL_EMISSION_DISABLED',
      );
    }
  }

  private async transmitIssuance(
    documentId: string,
    attemptId: string,
    idempotencyKey: string,
    payload: FiscalIssuancePayload,
    userId?: string,
  ) {
    try {
      const response = await getFiscalClient().post<FiscalApiResponse>(
        'nfce/emitir-empresa',
        payload,
        { headers: { 'Idempotency-Key': idempotencyKey } },
      );
      const updated = await this.persistFiscalResponse(
        documentId,
        attemptId,
        idempotencyKey,
        response.data,
      );
      await this.audit(userId, `FISCAL_ISSUANCE_${updated.status}`, documentId, {
        attemptId,
      });
      return documentMetadata(updated);
    } catch (error) {
      if (
        axios.isAxiosError(error) &&
        error.response?.data &&
        typeof error.response.data === 'object'
      ) {
        const unknown = error.response.data as FiscalApiResponse;
        if (unknown.status === 'UNKNOWN' || unknown.requires_reconciliation === true) {
          const updated = await this.persistIssuanceState(
            documentId,
            attemptId,
            idempotencyKey,
            FiscalIssuanceAttemptStatus.UNKNOWN,
            {
              accessKey: unknown.chave_nfe?.trim() || null,
              errorMessage:
                'A transmissão foi iniciada, mas o resultado ainda exige reconciliação.',
            },
          );
          return documentMetadata(updated);
        }
      }
      const fiscalResponse = responseFromError(error);
      if (fiscalResponse) {
        return documentMetadata(
          await this.persistFiscalResponse(documentId, attemptId, idempotencyKey, fiscalResponse),
        );
      }
      const clientError = clientIntegrationError(error);
      const deterministicClientError =
        clientError &&
        axios.isAxiosError(error) &&
        error.response &&
        [400, 422].includes(error.response.status);
      if (deterministicClientError) {
        await this.persistIssuanceState(
          documentId,
          attemptId,
          idempotencyKey,
          FiscalIssuanceAttemptStatus.REJECTED,
          { errorMessage: clientError.message },
        );
        throw clientError;
      }

      const attempt = await prisma.fiscalIssuanceAttempt.findUnique({ where: { id: attemptId } });
      let recovered = null;
      try {
        recovered = attempt ? await this.recoverFiscalStatus(documentId, attempt) : null;
      } catch (recoveryError) {
        if (
          !(recoveryError instanceof AppError) ||
          recoveryError.code !== fiscalApiUnavailableCode
        ) {
          throw recoveryError;
        }
      }
      if (recovered?.status === FiscalDocumentStatus.PROCESSING) {
        throw new AppError('A API fiscal ainda está processando a emissão.', 409);
      }
      if (recovered) return documentMetadata(recovered);

      const message = sanitizedIntegrationError(error);
      await this.persistIssuanceState(
        documentId,
        attemptId,
        idempotencyKey,
        FiscalIssuanceAttemptStatus.UNKNOWN,
        { errorMessage: `${message} O resultado da transmissão é inconclusivo.` },
      );
      throw new AppError(
        `${message} O resultado é inconclusivo; reconcilie a emissão antes de qualquer nova ação.`,
        502,
      );
    }
  }

  private async recoverFiscalStatus(
    documentId: string,
    attempt: { id: string; idempotencyKey: string },
  ) {
    let response;
    try {
      response = await getFiscalClient().get<FiscalApiResponse & { codigo?: string }>(
        `nfce/status/${encodeURIComponent(attempt.idempotencyKey)}`,
        {
          validateStatus: (status) =>
            (status >= 200 && status < 300) || [404, 409, 502].includes(status),
        },
      );
    } catch (error) {
      throw new AppError(sanitizedIntegrationError(error), 502, true, fiscalApiUnavailableCode);
    }

    const outcome = classifyFiscalRecoveryResponse(response.status, response.data);
    switch (outcome) {
      case 'processing':
        return this.persistIssuanceState(
          documentId,
          attempt.id,
          attempt.idempotencyKey,
          FiscalIssuanceAttemptStatus.PROCESSING,
          { errorMessage: null },
          true,
        );
      case 'unknown':
        return this.persistIssuanceState(
          documentId,
          attempt.id,
          attempt.idempotencyKey,
          FiscalIssuanceAttemptStatus.UNKNOWN,
          {
            accessKey: response.data.chave_nfe?.trim() || null,
            errorMessage: 'A transmissão foi iniciada, mas o resultado ainda exige reconciliação.',
          },
          true,
        );
      case 'not-found':
        return null;
      case 'fiscal-result':
        return this.persistFiscalResponse(
          documentId,
          attempt.id,
          attempt.idempotencyKey,
          response.data,
          true,
        );
      default:
        throw new AppError(
          `A API fiscal retornou uma resposta inesperada (HTTP ${response.status}).`,
          502,
          true,
          fiscalApiUnavailableCode,
        );
    }
  }

  private async persistFiscalResponse(
    documentId: string,
    attemptId: string,
    idempotencyKey: string,
    response: FiscalApiResponse,
    allowTerminalProjection = false,
  ) {
    if (response.status_sefaz === undefined) {
      throw new AppError('A API fiscal retornou uma resposta sem status da SEFAZ.', 502);
    }
    const authorized = String(response.status_sefaz) === '100';
    const document = await this.persistIssuanceState(
      documentId,
      attemptId,
      idempotencyKey,
      authorized ? FiscalIssuanceAttemptStatus.AUTHORIZED : FiscalIssuanceAttemptStatus.REJECTED,
      {
        number: response.numero === undefined ? null : String(response.numero),
        series: response.serie === undefined ? null : String(response.serie),
        accessKey: response.chave_nfe?.trim() || null,
        protocol: response.protocolo === undefined ? null : String(response.protocolo),
        sefazStatus: String(response.status_sefaz),
        sefazReason: response.motivo_sefaz ?? null,
        xmlBase64: response.xml_base64 ?? null,
        pdfBase64: response.pdf_base64 ?? null,
        errorMessage: authorized ? null : (response.motivo_sefaz ?? 'NFC-e rejeitada pela SEFAZ.'),
      },
      allowTerminalProjection,
    );
    if (authorized && document.status === FiscalDocumentStatus.AUTHORIZED && document.xmlBase64) {
      await this.emitNfcePrintEvent(document);
    }
    return document;
  }

  async reprintOrderNfce(orderId: string) {
    const document = await prisma.fiscalDocument.findUnique({
      where: { orderId },
      include: { order: { select: { code: true } } },
    });
    if (!document) throw new AppError('Documento fiscal não encontrado para o pedido.', 404);
    if (document.status !== FiscalDocumentStatus.AUTHORIZED || !document.xmlBase64) {
      throw new AppError('Apenas NFC-e autorizada pode ser impressa na térmica.', 422);
    }
    const payload = buildNfcePrintPayload(document.xmlBase64, {
      orderCode: document.order?.code ?? null,
      environment: document.environment,
      number: document.number,
      series: document.series,
      accessKey: document.accessKey,
      protocol: document.protocol,
    });
    if (!payload) {
      throw new AppError('Não foi possível extrair os dados de impressão do XML da NFC-e.', 422);
    }
    io.to('loja_fisica').emit('imprimir_nfce', payload);
    return { printed: true, number: payload.numero, series: payload.serie };
  }

  private async emitNfcePrintEvent(document: {
    orderId: string;
    environment: string;
    number: string | null;
    series: string | null;
    accessKey: string | null;
    protocol: string | null;
    xmlBase64: string | null;
  }) {
    if (!document.xmlBase64) return;
    try {
      const order = await prisma.order.findUnique({
        where: { id: document.orderId },
        select: { code: true },
      });
      const payload = buildNfcePrintPayload(document.xmlBase64, {
        orderCode: order?.code ?? null,
        environment: document.environment,
        number: document.number,
        series: document.series,
        accessKey: document.accessKey,
        protocol: document.protocol,
      });
      if (payload) {
        io.to('loja_fisica').emit('imprimir_nfce', payload);
      }
    } catch {
      // Impressão em tempo real não deve interromper o retorno fiscal.
    }
  }

  private async persistIssuanceState(
    documentId: string,
    attemptId: string,
    idempotencyKey: string,
    status: FiscalIssuanceAttemptStatus,
    data: {
      number?: string | null;
      series?: string | null;
      accessKey?: string | null;
      protocol?: string | null;
      sefazStatus?: string | null;
      sefazReason?: string | null;
      xmlBase64?: string | null;
      pdfBase64?: string | null;
      errorMessage?: string | null;
    },
    allowTerminalProjection = false,
  ) {
    return prisma.$transaction(async (tx) => {
      const completedAt = isTerminalFiscalAttemptStatus(status) ? new Date() : null;
      const mutableAttemptStatuses = allowTerminalProjection
        ? [
            FiscalIssuanceAttemptStatus.PENDING,
            FiscalIssuanceAttemptStatus.PROCESSING,
            FiscalIssuanceAttemptStatus.UNKNOWN,
          ]
        : [FiscalIssuanceAttemptStatus.PENDING, FiscalIssuanceAttemptStatus.PROCESSING];
      const attempt = await tx.fiscalIssuanceAttempt.updateMany({
        where: {
          id: attemptId,
          fiscalDocumentId: documentId,
          status: { in: mutableAttemptStatuses },
        },
        data: { status, ...data, completedAt },
      });
      if (attempt.count === 1 || allowTerminalProjection) {
        const mutableProjectionStatuses =
          status === FiscalIssuanceAttemptStatus.PROCESSING
            ? [FiscalDocumentStatus.PENDING, FiscalDocumentStatus.PROCESSING]
            : [
                FiscalDocumentStatus.PENDING,
                FiscalDocumentStatus.PROCESSING,
                FiscalDocumentStatus.UNKNOWN,
              ];
        await tx.fiscalDocument.updateMany({
          where: { id: documentId, idempotencyKey, status: { in: mutableProjectionStatuses } },
          data: { status: status as FiscalDocumentStatus, ...data },
        });
      }
      const document = await tx.fiscalDocument.findUnique({ where: { id: documentId } });
      if (!document) throw new AppError('Documento fiscal não encontrado.', 404);
      return document;
    });
  }

  private async persistCancellationResult(
    documentId: string,
    response: FiscalSituationResponse,
    mapped: ReturnType<typeof mapFiscalCancellation>,
  ) {
    const eventDate = response.data_evento ? new Date(response.data_evento) : null;
    const cancelledAt = eventDate && !Number.isNaN(eventDate.getTime()) ? eventDate : new Date();
    return prisma.fiscalDocument.update({
      where: { id: documentId },
      data: {
        status: mapped.outcome === 'CONFIRMED' ? 'CANCELLED' : 'AUTHORIZED',
        cancellationStatus: mapped.outcome,
        ...(mapped.outcome === 'REJECTED' ? { cancellationIdempotencyKey: null } : {}),
        cancellationProtocol: mapped.protocol,
        cancellationSefazStatus: mapped.code,
        cancellationSefazReason: mapped.reason,
        cancellationXmlBase64: response.xml_evento_base64 ?? null,
        cancellationPdfBase64: response.pdf_base64 ?? null,
        cancelledAt: mapped.outcome === 'CONFIRMED' ? cancelledAt : null,
      },
    });
  }

  private async audit(
    userId: string | undefined,
    action: string,
    documentId: string,
    payload: Prisma.InputJsonValue,
  ) {
    if (!userId) return;
    try {
      await prisma.auditLog.create({
        data: { userId, action, entity: 'FiscalDocument', entityId: documentId, payload },
      });
    } catch {
      // Auditing must not change an already persisted fiscal outcome.
    }
  }

  private safeFilenamePart(value: string) {
    return value.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 80) || 'documento';
  }

  private decodeFiscalFile(encoded: string, type: 'xml' | 'pdf') {
    const normalized = encoded.replace(/^data:[^;]+;base64,/, '').replace(/\s/g, '');
    if (
      normalized.length === 0 ||
      normalized.length % 4 !== 0 ||
      !/^[A-Za-z0-9+/]+={0,2}$/.test(normalized)
    ) {
      throw new AppError('Arquivo fiscal armazenado está corrompido.', 500);
    }
    const buffer = Buffer.from(normalized, 'base64');
    const canonical = buffer.toString('base64').replace(/=+$/, '');
    if (canonical !== normalized.replace(/=+$/, '')) {
      throw new AppError('Arquivo fiscal armazenado está corrompido.', 500);
    }
    if (type === 'pdf' && !buffer.subarray(0, 5).equals(Buffer.from('%PDF-'))) {
      throw new AppError('PDF fiscal armazenado está corrompido.', 500);
    }
    if (type === 'xml' && !buffer.toString('utf8').trimStart().startsWith('<')) {
      throw new AppError('XML fiscal armazenado está corrompido.', 500);
    }
    return buffer;
  }
}
