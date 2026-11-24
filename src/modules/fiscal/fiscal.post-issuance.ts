import { z } from 'zod';

export const fiscalCancellationSchema = z.object({
  justification: z.string().trim().min(15).max(255),
});

export type FiscalCancellationInput = z.infer<typeof fiscalCancellationSchema>;

export type FiscalSituationResponse = {
  success?: boolean;
  status_sefaz?: string | number;
  cStat?: string | number;
  motivo_sefaz?: string;
  xMotivo?: string;
  protocol?: string | number;
  protocolo?: string | number;
  event_protocol?: string | number;
  requires_reconciliation?: boolean;
  data_evento?: string;
  xml_evento_base64?: string;
  pdf_base64?: string;
};

function value(value: string | number | undefined) {
  return value === undefined ? null : String(value).trim() || null;
}

export function sefazCode(response: FiscalSituationResponse) {
  return value(response.cStat ?? response.status_sefaz);
}

export function sefazReason(response: FiscalSituationResponse) {
  return response.xMotivo?.trim() || response.motivo_sefaz?.trim() || null;
}

export function mapFiscalConsultation(response: FiscalSituationResponse) {
  const code = sefazCode(response);
  const reason = sefazReason(response);
  const protocol = value(response.protocol ?? response.protocolo);
  const eventProtocol = value(response.event_protocol);

  if (['101', '135', '155'].includes(code ?? '')) {
    return {
      outcome: 'CANCELLED' as const,
      status: 'CANCELLED' as const,
      cancellationStatus: 'CONFIRMED' as const,
      code,
      reason,
      protocol,
      eventProtocol,
      eventDate: response.data_evento ?? null,
    };
  }
  if (code === '100') {
    return {
      outcome: 'AUTHORIZED' as const,
      status: 'AUTHORIZED' as const,
      cancellationStatus: undefined,
      code,
      reason,
      protocol,
      eventProtocol,
      eventDate: response.data_evento ?? null,
    };
  }
  return {
    outcome: 'INCONCLUSIVE' as const,
    status: undefined,
    cancellationStatus: undefined,
    code,
    reason,
    protocol,
    eventProtocol,
    eventDate: response.data_evento ?? null,
  };
}

export function mapFiscalCancellation(response: FiscalSituationResponse, httpStatus: number) {
  const code = sefazCode(response);
  const reason = sefazReason(response);
  const protocol = value(response.event_protocol ?? response.protocol ?? response.protocolo);
  const confirmedCodes = new Set(['101', '135', '155']);

  if (
    confirmedCodes.has(code ?? '') ||
    (response.success === true && response.requires_reconciliation !== true)
  ) {
    return { outcome: 'CONFIRMED' as const, code, reason, protocol };
  }
  if (response.requires_reconciliation === true) {
    return { outcome: 'UNKNOWN' as const, code, reason, protocol };
  }
  if (httpStatus >= 500 && response.requires_reconciliation === false) {
    return { outcome: 'REJECTED' as const, code, reason, protocol };
  }
  if ([409, 422].includes(httpStatus) || response.success === false) {
    return { outcome: 'REJECTED' as const, code, reason, protocol };
  }
  return { outcome: 'UNKNOWN' as const, code, reason, protocol };
}

export function resolveCancellationIdempotencyKey(
  documentId: string,
  existing: string | null,
  requested?: string,
) {
  const candidate = requested?.trim();
  if (
    candidate !== undefined &&
    (!candidate || candidate.length > 128 || !/^[A-Za-z0-9._:-]+$/.test(candidate))
  ) {
    throw new Error('Header Idempotency-Key inválido.');
  }
  return existing ?? candidate ?? `nfce-cancel:${documentId}`;
}
