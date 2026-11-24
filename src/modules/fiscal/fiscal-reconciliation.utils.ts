import { AppError } from '../../shared/errors/AppError.js';

export const fiscalIssuanceReconciliationStatuses = ['PENDING', 'PROCESSING', 'UNKNOWN'] as const;
export const fiscalCancellationReconciliationStatuses = ['PROCESSING', 'UNKNOWN'] as const;
export const fiscalReconciliationInconclusiveCode = 'FISCAL_RECONCILIATION_INCONCLUSIVE';
export const fiscalApiUnavailableCode = 'FISCAL_API_UNAVAILABLE';

export type FiscalReconciliationMode = 'issuance' | 'cancellation';
export type FiscalReconciliationClassification = {
  mode: FiscalReconciliationMode;
  status: string;
};

type FiscalReconciliationState = {
  status: string;
  cancellationStatus: string | null;
};

const issuanceStatuses = new Set<string>(fiscalIssuanceReconciliationStatuses);
const cancellationStatuses = new Set<string>(fiscalCancellationReconciliationStatuses);

export function classifyFiscalReconciliation(
  document: FiscalReconciliationState,
): FiscalReconciliationClassification | null {
  if (document.cancellationStatus && cancellationStatuses.has(document.cancellationStatus)) {
    return { mode: 'cancellation', status: document.cancellationStatus };
  }
  if (issuanceStatuses.has(document.status)) {
    return { mode: 'issuance', status: document.status };
  }
  return null;
}

export function isTerminalFiscalReconciliation(document: FiscalReconciliationState) {
  return classifyFiscalReconciliation(document) === null;
}

export function fiscalReconciliationScheduleConditions(
  now: Date,
): Array<{ nextReconciliationAt: null } | { nextReconciliationAt: { lte: Date } }> {
  return [{ nextReconciliationAt: null }, { nextReconciliationAt: { lte: now } }];
}

export type FiscalRecoveryResponseOutcome =
  | 'not-found'
  | 'processing'
  | 'unknown'
  | 'fiscal-result'
  | 'unexpected';

export function classifyFiscalRecoveryResponse(
  httpStatus: number,
  body: {
    codigo?: string;
    status?: string;
    status_sefaz?: string | number;
  },
): FiscalRecoveryResponseOutcome {
  if (httpStatus === 404) {
    return body.codigo === 'EMISSION_NOT_FOUND' ? 'not-found' : 'unexpected';
  }
  if (httpStatus === 202 || body.status === 'PROCESSING') return 'processing';
  if (body.status === 'UNKNOWN') return 'unknown';
  if (body.status_sefaz !== undefined) return 'fiscal-result';
  return 'unexpected';
}

export function fiscalReconciliationErrorOutcome(error: unknown): 'inconclusive' | 'failed' {
  return error instanceof AppError && error.code === fiscalReconciliationInconclusiveCode
    ? 'inconclusive'
    : 'failed';
}

export function deterministicFiscalReconciliationJitter(documentId: string) {
  let hash = 2166136261;
  for (let index = 0; index < documentId.length; index += 1) {
    hash ^= documentId.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return 0.8 + ((hash >>> 0) / 0xffffffff) * 0.4;
}

export function fiscalReconciliationBackoffMs(
  documentId: string,
  attempt: number,
  baseMs: number,
  maxMs: number,
) {
  if (attempt < 1 || !Number.isInteger(attempt))
    throw new Error('attempt must be a positive integer');
  if (baseMs <= 0 || maxMs <= 0 || baseMs > maxMs) throw new Error('invalid backoff limits');

  const exponent = Math.min(attempt - 1, 52);
  const exponential = baseMs * 2 ** exponent;
  return Math.min(
    maxMs,
    Math.round(exponential * deterministicFiscalReconciliationJitter(documentId)),
  );
}

export function nextFiscalReconciliationAt(
  now: Date,
  documentId: string,
  attempt: number,
  baseMs: number,
  maxMs: number,
) {
  return new Date(
    now.getTime() + fiscalReconciliationBackoffMs(documentId, attempt, baseMs, maxMs),
  );
}

export function safeFiscalReconciliationDocumentLog(fields: {
  documentId: string;
  mode: FiscalReconciliationMode;
  status: string;
  outcome: 'resolved' | 'inconclusive' | 'failed' | 'contended';
  duration: number;
}) {
  return {
    documentId: fields.documentId,
    mode: fields.mode,
    status: fields.status,
    outcome: fields.outcome,
    duration: fields.duration,
  };
}
