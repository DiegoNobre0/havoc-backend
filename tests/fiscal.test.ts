import assert from 'node:assert/strict';
import test from 'node:test';
import { buildNfcePrintPayload } from '../src/modules/fiscal/fiscal-print.utils.js';
import {
  allocateDiscount,
  allocateShipping,
  isValidCpf,
  mapFiscalPayments,
  validateFiscalProduct,
} from '../src/modules/fiscal/fiscal.utils.js';
import {
  fiscalCancellationSchema,
  mapFiscalCancellation,
  mapFiscalConsultation,
  resolveCancellationIdempotencyKey,
} from '../src/modules/fiscal/fiscal.post-issuance.js';
import {
  fiscalDocumentsQuerySchema,
  fiscalSummaryQuerySchema,
} from '../src/modules/fiscal/fiscal.schemas.js';
import {
  buildFiscalSummary,
  extractExternalCompanyId,
  extractNewCompanyVersionId,
  fiscalAttemptListSelect,
  fiscalDocumentListSelect,
  hashFiscalRequest,
  isTerminalFiscalAttemptStatus,
  normalizeFiscalIdempotencyKey,
  selectFiscalIdentity,
  toFiscalAttemptListItem,
  toFiscalDocumentListItem,
} from '../src/modules/fiscal/fiscal.service.js';
import {
  buildFiscalCompanyVersionIdempotencyKey,
  type FiscalSettingsMultipart,
} from '../src/modules/fiscal/fiscal.multipart.js';
import { fiscalClassificationSchema } from '../src/modules/catalog/catalog.schemas.js';
import { FiscalDocumentStatus, FiscalIssuanceAttemptStatus, Prisma } from '@prisma/client';
import {
  assertOrderFiscalTransitionAllowed,
  isOrderFiscalTransitionBlocked,
} from '../src/modules/orders/orders.service.js';

function fiscalSettingsInput(
  fields: Array<[string, string]>,
  certificate = Buffer.from('certificate-one'),
): FiscalSettingsMultipart {
  return {
    environment: 'PRODUCAO',
    fields: new Map(fields),
    certificate: {
      fieldname: 'certificado',
      filename: 'company.pfx',
      mimetype: 'application/x-pkcs12',
      buffer: certificate,
    },
  };
}

test('builds deterministic opaque company version idempotency keys', () => {
  const first = fiscalSettingsInput([
    ['senha_certificado', 'highly-secret-password'],
    ['razao_social', 'Empresa Teste'],
  ]);
  const reordered = fiscalSettingsInput([
    ['razao_social', 'Empresa Teste'],
    ['senha_certificado', 'highly-secret-password'],
  ]);
  const key = buildFiscalCompanyVersionIdempotencyKey('company-v1', first);

  assert.equal(key, buildFiscalCompanyVersionIdempotencyKey('company-v1', reordered));
  assert.ok(key.length <= 128);
  assert.doesNotMatch(key, /highly-secret-password|Empresa Teste|certificate-one/);
});

test('changes the company version key for every version input dimension', () => {
  const base = fiscalSettingsInput([['senha_certificado', 'secret-a']]);
  const baseKey = buildFiscalCompanyVersionIdempotencyKey('company-v1', base);
  const changedEnvironment = { ...base, environment: 'HOMOLOGACAO' as const };

  assert.notEqual(baseKey, buildFiscalCompanyVersionIdempotencyKey('company-v2', base));
  assert.notEqual(
    baseKey,
    buildFiscalCompanyVersionIdempotencyKey('company-v1', changedEnvironment),
  );
  assert.notEqual(
    baseKey,
    buildFiscalCompanyVersionIdempotencyKey(
      'company-v1',
      fiscalSettingsInput([['senha_certificado', 'secret-b']]),
    ),
  );
  assert.notEqual(
    baseKey,
    buildFiscalCompanyVersionIdempotencyKey(
      'company-v1',
      fiscalSettingsInput([['senha_certificado', 'secret-a']], Buffer.from('certificate-two')),
    ),
  );
});

test('requires a company id in the fiscal API response before settings can advance', () => {
  assert.equal(extractExternalCompanyId({ empresa: { id: 'company-v2' } }), 'company-v2');
  assert.equal(extractExternalCompanyId({ empresa: {} }), null);
  assert.equal(extractExternalCompanyId({}), null);
  assert.equal(
    extractNewCompanyVersionId({ empresa: { id: 'company-v2' } }, 'company-v1'),
    'company-v2',
  );
  assert.equal(extractNewCompanyVersionId({ empresa: { id: 'company-v1' } }, 'company-v1'), null);
  assert.equal(extractNewCompanyVersionId({ id: 'company-v2' }, 'company-v1'), null);
  assert.equal(extractNewCompanyVersionId({}, 'company-v1'), null);
});

test('selects the frozen document identity instead of current settings on replay', () => {
  const frozen = { externalCompanyId: 'company-v1', environment: 'HOMOLOGACAO' as const };
  const current = { externalCompanyId: 'company-v2', environment: 'PRODUCAO' as const };

  assert.deepEqual(selectFiscalIdentity(frozen, current), frozen);
  assert.deepEqual(selectFiscalIdentity(null, current), current);
  assert.equal(selectFiscalIdentity(null, null), null);
});

test('validates required retry keys with the issuance key grammar', () => {
  assert.equal(normalizeFiscalIdempotencyKey(' retry:order-1.2 ', true), 'retry:order-1.2');
  assert.throws(() => normalizeFiscalIdempotencyKey(undefined, true), /obrigatório/);
  assert.throws(() => normalizeFiscalIdempotencyKey('invalid key', true), /inválido/);
  assert.throws(() => normalizeFiscalIdempotencyKey('x'.repeat(129), true), /inválido/);
});

test('hashes only the effective fiscal request deterministically with SHA-256', () => {
  const payload = {
    empresa_id: 'company-v1',
    itens: [{ codigo: 'SKU-1', quantidade: 2 }],
    idempotencyKey: 'attempt-1',
  };
  const hash = hashFiscalRequest(payload);
  assert.match(hash, /^[0-9a-f]{64}$/);
  assert.equal(hash, hashFiscalRequest(payload));
  assert.equal(hash, hashFiscalRequest({ ...payload, idempotencyKey: 'attempt-2' }));
  assert.notEqual(hash, hashFiscalRequest({ ...payload, empresa_id: 'company-v2' }));
  assert.doesNotMatch(hash, /company|SKU/);
});

test('treats UNKNOWN as terminal history while never treating processing as terminal', () => {
  assert.equal(isTerminalFiscalAttemptStatus(FiscalIssuanceAttemptStatus.UNKNOWN), true);
  assert.equal(isTerminalFiscalAttemptStatus(FiscalIssuanceAttemptStatus.REJECTED), true);
  assert.equal(isTerminalFiscalAttemptStatus(FiscalIssuanceAttemptStatus.PROCESSING), false);
  assert.equal(isTerminalFiscalAttemptStatus(FiscalIssuanceAttemptStatus.PENDING), false);
});

test('allocates an order discount proportionally with exact cents', () => {
  const allocation = allocateDiscount([333, 333, 334], 101);
  assert.deepEqual(allocation, [34, 33, 34]);
  assert.equal(
    allocation.reduce((sum, value) => sum + value, 0),
    101,
  );
});

test('allocates an order shipping fee proportionally with exact cents', () => {
  const allocation = allocateShipping([2500, 7500], 1001);
  assert.deepEqual(allocation, [250, 751]);
  assert.equal(
    allocation.reduce((sum, value) => sum + value, 0),
    1001,
  );
  assert.deepEqual(allocateShipping([2500, 7500], 0), [0, 0]);
});

test('allocates a full discount without exceeding any line', () => {
  assert.deepEqual(allocateDiscount([1, 2, 7], 10), [1, 2, 7]);
  assert.throws(() => allocateDiscount([100], 101), /desconto fiscal é inválido/);
});

test('maps fiscal payment codes, card integration and total cash change', () => {
  const result = mapFiscalPayments([
    {
      method: 'CASH',
      amountCents: 2500,
      amountTenderedCents: 3000,
      changeCents: 500,
      installments: 1,
    },
    { method: 'CREDIT_CARD', amountCents: 7500, changeCents: 0, installments: 3 },
    { method: 'DEBIT_CARD', amountCents: 1000, changeCents: 0, installments: 1 },
    { method: 'PIX', amountCents: 2000, changeCents: 0, installments: 1 },
  ]);
  assert.equal(result.changeCents, 500);
  assert.deepEqual(result.payments, [
    { forma: '01', valor: '30.00' },
    { forma: '03', valor: '75.00', integracao: 2 },
    { forma: '04', valor: '10.00', integracao: 2 },
    { forma: '17', valor: '20.00', integracao: 2 },
  ]);
});

test('rejects change on non-cash fiscal payments', () => {
  assert.throws(
    () => mapFiscalPayments([{ method: 'PIX', amountCents: 100, changeCents: 1, installments: 1 }]),
    /Troco somente/,
  );
});

test('rejects inconsistent cash tendered and change values', () => {
  assert.throws(
    () =>
      mapFiscalPayments([
        {
          method: 'CASH',
          amountCents: 7550,
          amountTenderedCents: 10000,
          changeCents: 2400,
          installments: 1,
        },
      ]),
    /valor recebido e troco/i,
  );
});

test('validates all required product fiscal fields only at issuance', () => {
  assert.doesNotThrow(() =>
    validateFiscalProduct({
      name: 'Produto completo',
      status: 'CONFIRMED',
      profile: 'CSOSN_102',
      ncm: '21069030',
      cest: null,
      cfop: '5102',
      origin: 0,
      csosn: '102',
      pisCst: '49',
      cofinsCst: '49',
      taxableUnit: 'UN',
    }),
  );
  assert.throws(
    () =>
      validateFiscalProduct({
        name: 'Produto incompleto',
        status: 'PENDING',
        profile: null,
        ncm: '123',
        cest: null,
        cfop: null,
        origin: null,
        csosn: null,
        pisCst: null,
        cofinsCst: null,
        taxableUnit: null,
      }),
    /Produto incompleto.*classificação fiscal confirmada.*NCM.*CFOP.*origem.*perfil fiscal.*PIS.*COFINS.*unidade tributável/,
  );
});

test('supports confirmed CSOSN 400 and 500 profiles without enabling issuance', () => {
  const base = {
    name: 'Produto classificado',
    status: 'CONFIRMED',
    ncm: '21069030',
    cfop: '5102',
    origin: 0,
    pisCst: '49',
    cofinsCst: '49',
    taxableUnit: 'UN',
  };
  assert.doesNotThrow(() =>
    validateFiscalProduct({ ...base, profile: 'CSOSN_400', csosn: '400', cest: null }),
  );
  assert.doesNotThrow(() =>
    validateFiscalProduct({ ...base, profile: 'CSOSN_500', csosn: '500', cest: '2806100' }),
  );
  assert.throws(
    () => validateFiscalProduct({ ...base, profile: 'CSOSN_500', csosn: '500', cest: null }),
    /CEST com 7 dígitos/,
  );
});

test('validates fiscal classification workflow before persisting a profile', () => {
  const valid = fiscalClassificationSchema.safeParse({
    status: 'CONFIRMED',
    profile: 'CSOSN_102',
    ncm: '21069030',
    cfop: '5102',
    origin: 0,
    pisCst: '49',
    cofinsCst: '49',
    taxableUnit: 'un',
  });
  assert.equal(valid.success, true);
  if (valid.success) assert.equal(valid.data.taxableUnit, 'UN');

  assert.equal(
    fiscalClassificationSchema.safeParse({
      status: 'CONFIRMED',
      profile: 'CSOSN_500',
      ncm: '21069030',
      cfop: '5405',
      origin: 0,
      pisCst: '49',
      cofinsCst: '49',
      taxableUnit: 'UN',
    }).success,
    false,
  );
  assert.equal(fiscalClassificationSchema.safeParse({ status: 'BLOCKED' }).success, false);
  assert.equal(
    fiscalClassificationSchema.safeParse({
      status: 'BLOCKED',
      blockedReason: 'Aguardando validação do contador',
    }).success,
    true,
  );
});

test('validates recipient CPF digits', () => {
  assert.equal(isValidCpf('529.982.247-25'), true);
  assert.equal(isValidCpf('111.111.111-11'), false);
  assert.equal(isValidCpf('529.982.247-24'), false);
});

test('maps consultation conservatively without inventing a rejection', () => {
  assert.deepEqual(mapFiscalConsultation({ cStat: 100, protocolo: 123 }), {
    outcome: 'AUTHORIZED',
    status: 'AUTHORIZED',
    cancellationStatus: undefined,
    code: '100',
    reason: null,
    protocol: '123',
    eventProtocol: null,
    eventDate: null,
  });
  assert.equal(mapFiscalConsultation({ cStat: 101 }).cancellationStatus, 'CONFIRMED');
  assert.equal(mapFiscalConsultation({ cStat: 135 }).cancellationStatus, 'CONFIRMED');
  assert.equal(mapFiscalConsultation({ cStat: 155 }).cancellationStatus, 'CONFIRMED');
  const inconclusive = mapFiscalConsultation({ cStat: 217, xMotivo: 'NFC-e não consta' });
  assert.equal(inconclusive.outcome, 'INCONCLUSIVE');
  assert.equal(inconclusive.status, undefined);
  assert.equal(inconclusive.cancellationStatus, undefined);
});

test('maps cancellation confirmation, deterministic rejection and uncertainty', () => {
  assert.equal(mapFiscalCancellation({ cStat: 135 }, 200).outcome, 'CONFIRMED');
  assert.equal(
    mapFiscalCancellation({ success: true, requires_reconciliation: false }, 200).outcome,
    'CONFIRMED',
  );
  assert.equal(mapFiscalCancellation({ cStat: 420 }, 422).outcome, 'REJECTED');
  assert.equal(mapFiscalCancellation({ requires_reconciliation: true }, 502).outcome, 'UNKNOWN');
});

test('validates cancellation justification after trimming', () => {
  assert.equal(
    fiscalCancellationSchema.parse({ justification: '  Erro de venda confirmado  ' }).justification,
    'Erro de venda confirmado',
  );
  assert.equal(fiscalCancellationSchema.safeParse({ justification: 'muito curta' }).success, false);
  assert.equal(
    fiscalCancellationSchema.safeParse({ justification: 'x'.repeat(256) }).success,
    false,
  );
});

test('keeps cancellation idempotency stable and validates optional keys', () => {
  assert.equal(resolveCancellationIdempotencyKey('doc-1', null), 'nfce-cancel:doc-1');
  assert.equal(resolveCancellationIdempotencyKey('doc-1', null, ' client:key '), 'client:key');
  assert.equal(
    resolveCancellationIdempotencyKey('doc-1', 'persisted:key', 'different:key'),
    'persisted:key',
  );
  assert.throws(() => resolveCancellationIdempotencyKey('doc-1', null, 'invalid key'));
});

test('validates and normalizes fiscal operational query parameters', () => {
  assert.deepEqual(
    fiscalDocumentsQuerySchema.parse({
      page: '2',
      limit: '50',
      search: '  HAV-42  ',
      status: 'AUTHORIZED',
      environment: 'PRODUCAO',
      startDate: '2026-11-01T00:00:00-03:00',
      endDate: '2026-11-17T23:59:59-03:00',
    }),
    {
      page: 2,
      limit: 50,
      search: 'HAV-42',
      status: 'AUTHORIZED',
      environment: 'PRODUCAO',
      startDate: '2026-11-01T00:00:00-03:00',
      endDate: '2026-11-17T23:59:59-03:00',
    },
  );
  assert.equal(fiscalDocumentsQuerySchema.safeParse({ limit: 101 }).success, false);
  assert.equal(fiscalDocumentsQuerySchema.safeParse({ status: 'INVALID' }).success, false);
  assert.equal(fiscalSummaryQuerySchema.safeParse({ startDate: '17/11/2026' }).success, false);
  assert.equal(
    fiscalSummaryQuerySchema.safeParse({
      startDate: '2026-11-18T00:00:00Z',
      endDate: '2026-11-17T00:00:00Z',
    }).success,
    false,
  );
});

test('fiscal list select excludes integration identity and idempotency secrets', () => {
  const selectedFields = Object.keys(fiscalDocumentListSelect);
  for (const forbidden of [
    'externalCompanyId',
    'idempotencyKey',
    'cancellationIdempotencyKey',
    'reconciliationAttempts',
    'nextReconciliationAt',
    'reconciliationClaimToken',
    'reconciliationClaimUntil',
  ]) {
    assert.equal(selectedFields.includes(forbidden), false, forbidden);
  }
  assert.deepEqual(Object.keys(fiscalDocumentListSelect.order.select), [
    'id',
    'code',
    'customerName',
    'customerCpf',
    'total',
    'createdAt',
    'channel',
  ]);
});

test('fiscal list serialization exposes file availability without Base64 payloads', () => {
  const item = toFiscalDocumentListItem({
    id: 'document-1',
    orderId: 'order-1',
    model: 65,
    environment: 'PRODUCAO',
    status: 'AUTHORIZED',
    number: '10',
    series: '1',
    accessKey: '1'.repeat(44),
    protocol: '123',
    sefazStatus: '100',
    sefazReason: 'Autorizado',
    errorMessage: null,
    xmlBase64: 'PHhtbD4=',
    pdfBase64: 'JVBERg==',
    cancellationStatus: null,
    cancellationReason: null,
    cancellationProtocol: null,
    cancellationSefazStatus: null,
    cancellationSefazReason: null,
    cancellationXmlBase64: null,
    cancellationPdfBase64: null,
    cancelledAt: null,
    lastReconciledAt: null,
    createdAt: new Date('2026-11-17T10:00:00Z'),
    updatedAt: new Date('2026-11-17T10:00:00Z'),
    order: {
      id: 'order-1',
      code: 'HAV-1',
      customerName: 'Maria',
      customerCpf: null,
      total: new Prisma.Decimal('100.50'),
      createdAt: new Date('2026-11-17T09:00:00Z'),
      channel: 'POS',
    },
  });
  assert.equal(item.xmlAvailable, true);
  assert.equal(item.pdfAvailable, true);
  assert.equal(item.cancellationXmlAvailable, false);
  assert.equal(item.canRetry, false);
  assert.equal(item.order.total, 100.5);
  assert.equal('xmlBase64' in item, false);
  assert.equal('pdfBase64' in item, false);
  assert.equal('cancellationXmlBase64' in item, false);
  assert.equal('cancellationPdfBase64' in item, false);
});

test('fiscal attempt history excludes credentials, request hashes and Base64 payloads', () => {
  const selectedFields = Object.keys(fiscalAttemptListSelect);
  for (const forbidden of [
    'idempotencyKey',
    'externalCompanyId',
    'requestHash',
    'fiscalDocumentId',
  ]) {
    assert.equal(selectedFields.includes(forbidden), false, forbidden);
  }

  const item = toFiscalAttemptListItem({
    id: 'attempt-2',
    sequence: 2,
    status: FiscalIssuanceAttemptStatus.REJECTED,
    environment: 'PRODUCAO',
    number: null,
    series: null,
    accessKey: null,
    protocol: null,
    sefazStatus: '539',
    sefazReason: 'Duplicidade',
    errorMessage: 'Duplicidade',
    xmlBase64: 'PHhtbD4=',
    pdfBase64: null,
    requestedById: 'user-1',
    requestedBy: { id: 'user-1', name: 'Operador' },
    completedAt: new Date('2026-11-18T10:00:01Z'),
    createdAt: new Date('2026-11-18T10:00:00Z'),
    updatedAt: new Date('2026-11-18T10:00:01Z'),
  });
  assert.equal(item.xmlAvailable, true);
  assert.equal(item.pdfAvailable, false);
  assert.equal('xmlBase64' in item, false);
  assert.equal('pdfBase64' in item, false);
});

test('allows retry projection only for rejected fiscal documents', () => {
  const rejected = toFiscalDocumentListItem({
    id: 'document-2',
    orderId: 'order-2',
    model: 65,
    environment: 'HOMOLOGACAO',
    status: 'REJECTED',
    number: null,
    series: null,
    accessKey: null,
    protocol: null,
    sefazStatus: '999',
    sefazReason: 'Rejeitada',
    errorMessage: 'Rejeitada',
    xmlBase64: null,
    pdfBase64: null,
    cancellationStatus: null,
    cancellationReason: null,
    cancellationProtocol: null,
    cancellationSefazStatus: null,
    cancellationSefazReason: null,
    cancellationXmlBase64: null,
    cancellationPdfBase64: null,
    cancelledAt: null,
    lastReconciledAt: null,
    createdAt: new Date('2026-11-18T10:00:00Z'),
    updatedAt: new Date('2026-11-18T10:00:01Z'),
    order: {
      id: 'order-2',
      code: 'HAV-2',
      customerName: 'João',
      customerCpf: null,
      total: new Prisma.Decimal('50.00'),
      createdAt: new Date('2026-11-18T09:00:00Z'),
      channel: 'POS',
    },
  });
  assert.equal(rejected.canRetry, true);
});

test('blocks commercial cancellation or refund while the NFC-e remains authorized', () => {
  assert.equal(isOrderFiscalTransitionBlocked('REFUNDED', 'AUTHORIZED'), true);
  assert.equal(isOrderFiscalTransitionBlocked('REFUNDED', 'CANCELLED'), false);
  assert.throws(
    () => assertOrderFiscalTransitionAllowed('CANCELLED', 'AUTHORIZED'),
    /Cancele a NFC-e autorizada/,
  );
  assert.throws(
    () => assertOrderFiscalTransitionAllowed('REFUNDED', 'AUTHORIZED'),
    /Cancele a NFC-e autorizada/,
  );
  assert.doesNotThrow(() => assertOrderFiscalTransitionAllowed('CANCELLED', 'CANCELLED'));
  assert.doesNotThrow(() => assertOrderFiscalTransitionAllowed('PROCESSING', 'AUTHORIZED'));
});

test('builds a complete fiscal summary and converts Decimal amounts', () => {
  const summary = buildFiscalSummary(
    [
      { status: FiscalDocumentStatus.AUTHORIZED, _count: { _all: 3 } },
      { status: FiscalDocumentStatus.CANCELLED, _count: { _all: 2 } },
    ],
    new Prisma.Decimal('123.45'),
    new Prisma.Decimal('20.10'),
  );
  assert.equal(summary.totalDocuments, 5);
  assert.equal(summary.counts.AUTHORIZED, 3);
  assert.equal(summary.counts.CANCELLED, 2);
  assert.equal(summary.counts.PENDING, 0);
  assert.equal(summary.counts.UNKNOWN, 0);
  assert.equal(summary.authorizedGrossAmount, 123.45);
  assert.equal(summary.cancelledGrossAmount, 20.1);
});

test('extracts Havoc Suplemento NFC-e print payload with 2 copies and decoded QR code from XML', () => {
  const xml = `<?xml version="1.0" encoding="utf-8"?>
<nfeProc xmlns="http://www.portalfiscal.inf.br/nfe" versao="4.00">
  <NFe>
    <infNFe Id="NFe29261166407643000162650010000000051358599590" versao="4.00">
      <ide><tpAmb>2</tpAmb><serie>1</serie><nNF>5</nNF><dhEmi>2026-11-27T14:00:51-03:00</dhEmi></ide>
      <emit>
        <CNPJ>66407643000162</CNPJ>
        <xNome>A ALVES OLIVEIRA LTDA</xNome>
        <xFant>Havoc Suplemento</xFant>
        <enderEmit><xLgr>R FRANCISCO DRUMOND</xLgr><nro>10</nro><xBairro>CENTRO</xBairro><CEP>42800063</CEP><xMun>CAMACARI</xMun><UF>BA</UF><fone>7181713491</fone></enderEmit>
        <IE>245618626</IE>
      </emit>
      <dest><CPF>52998224725</CPF><xNome>CONSUMIDOR</xNome></dest>
      <det nItem="1"><prod><cProd>QA-1</cProd><xProd>WHEY PROTEIN 900G</xProd><qCom>1.0000</qCom><uCom>UN</uCom><vUnCom>129.9000</vUnCom><vProd>129.90</vProd></prod></det>
      <total><ICMSTot><vProd>129.90</vProd><vDesc>0.00</vDesc><vNF>129.90</vNF><vTotTrib>18.45</vTotTrib></ICMSTot></total>
      <pag><detPag><tPag>17</tPag><vPag>129.90</vPag></detPag><vTroco>0.00</vTroco></pag>
      <infAdic><infCpl>Val Aprox Tributos R$ 18,45 (Fonte: IBPT/Simples Nacional - Lei 12.741/2012).</infCpl></infAdic>
    </infNFe>
    <infNFeSupl><qrCode><![CDATA[http://hnfe.sefaz.ba.gov.br/servicos/nfce/qrcode.aspx?p=29261166407643000162650010000000051358599590|2|2&amp;hash=ABC]]></qrCode><urlChave>http://hinternet.sefaz.ba.gov.br/nfce/consulta</urlChave></infNFeSupl>
  </NFe>
  <protNFe><infProt><chNFe>29261166407643000162650010000000051358599590</chNFe><dhRecbto>2026-11-27T11:00:51-03:00</dhRecbto><nProt>329260000208619</nProt></infProt></protNFe>
</nfeProc>`;

  const payload = buildNfcePrintPayload(Buffer.from(xml, 'utf8').toString('base64'), {
    orderCode: 'HAV-PDV-1',
  });
  assert.ok(payload);
  assert.equal(payload.emitente.nome, 'Havoc Suplemento');
  assert.equal(payload.emitente.cep, '42800063');
  assert.equal(payload.numero, '5');
  assert.equal(payload.ambiente, 'HOMOLOGACAO');
  assert.equal(payload.itens[0]?.descricao, 'WHEY PROTEIN 900G');
  assert.equal(payload.quantidadeItens, 1);
  assert.equal(payload.tributosAproximados, 18.45);
  assert.match(payload.informacoesComplementares ?? '', /Lei 12\.741\/2012/);
  assert.equal(payload.urlConsulta, 'http://hinternet.sefaz.ba.gov.br/nfce/consulta');
  assert.equal(payload.pagamentos[0]?.label, 'PIX');
  assert.equal(
    payload.qrCode,
    'http://hnfe.sefaz.ba.gov.br/servicos/nfce/qrcode.aspx?p=29261166407643000162650010000000051358599590|2|2&hash=ABC',
  );
  assert.deepEqual(payload.vias, ['1ª VIA - CONSUMIDOR', '2ª VIA - ESTABELECIMENTO']);
});
