import assert from 'node:assert/strict';
import test from 'node:test';
import { AppError } from '../src/shared/errors/AppError.js';
import { fiscalWorkerOperationalStatus, promiseWithTimeout } from '../src/shared/health.js';
import {
  classifyFiscalReconciliation,
  classifyFiscalRecoveryResponse,
  deterministicFiscalReconciliationJitter,
  fiscalReconciliationBackoffMs,
  fiscalReconciliationErrorOutcome,
  fiscalReconciliationInconclusiveCode,
  fiscalReconciliationScheduleConditions,
  isTerminalFiscalReconciliation,
  nextFiscalReconciliationAt,
  safeFiscalReconciliationDocumentLog,
} from '../src/modules/fiscal/fiscal-reconciliation.utils.js';

const documentStatuses = [
  'PENDING',
  'PROCESSING',
  'UNKNOWN',
  'AUTHORIZED',
  'REJECTED',
  'CANCELLED',
  'ERROR',
];
const cancellationStatuses = [null, 'PROCESSING', 'UNKNOWN', 'CONFIRMED', 'REJECTED'];

test('classifies the complete issuance and cancellation status matrix', () => {
  for (const status of documentStatuses) {
    for (const cancellationStatus of cancellationStatuses) {
      const classification = classifyFiscalReconciliation({ status, cancellationStatus });
      if (cancellationStatus === 'PROCESSING' || cancellationStatus === 'UNKNOWN') {
        assert.deepEqual(classification, { mode: 'cancellation', status: cancellationStatus });
      } else if (['PENDING', 'PROCESSING', 'UNKNOWN'].includes(status)) {
        assert.deepEqual(classification, { mode: 'issuance', status });
      } else {
        assert.equal(classification, null);
      }
    }
  }
});

test('marks only documents without eligible issuance or cancellation as terminal', () => {
  assert.equal(
    isTerminalFiscalReconciliation({ status: 'AUTHORIZED', cancellationStatus: null }),
    true,
  );
  assert.equal(
    isTerminalFiscalReconciliation({ status: 'AUTHORIZED', cancellationStatus: 'PROCESSING' }),
    false,
  );
  assert.equal(
    isTerminalFiscalReconciliation({ status: 'UNKNOWN', cancellationStatus: 'REJECTED' }),
    false,
  );
});

test('considers unscheduled and expired schedules eligible for reconciliation', () => {
  const now = new Date('2026-11-18T12:00:00.000Z');

  assert.deepEqual(fiscalReconciliationScheduleConditions(now), [
    { nextReconciliationAt: null },
    { nextReconciliationAt: { lte: now } },
  ]);
});

test('classifies only verified fiscal status responses as normal recovery outcomes', () => {
  assert.equal(classifyFiscalRecoveryResponse(404, { codigo: 'EMISSION_NOT_FOUND' }), 'not-found');
  assert.equal(classifyFiscalRecoveryResponse(404, { codigo: 'UNEXPECTED' }), 'unexpected');
  assert.equal(classifyFiscalRecoveryResponse(202, { status: 'PROCESSING' }), 'processing');
  assert.equal(classifyFiscalRecoveryResponse(502, { status: 'UNKNOWN' }), 'unknown');
  assert.equal(classifyFiscalRecoveryResponse(200, { status_sefaz: 100 }), 'fiscal-result');
  assert.equal(classifyFiscalRecoveryResponse(502, {}), 'unexpected');
});

test('counts only the explicit reconciliation result as inconclusive', () => {
  const expected = new AppError(
    'Resultado ainda não localizado.',
    409,
    true,
    fiscalReconciliationInconclusiveCode,
  );

  assert.equal(fiscalReconciliationErrorOutcome(expected), 'inconclusive');
  assert.equal(fiscalReconciliationErrorOutcome(new AppError('Conflito comum.', 409)), 'failed');
  assert.equal(fiscalReconciliationErrorOutcome(new Error('API indisponível')), 'failed');
});

test('reports disabled and scheduled fiscal workers accurately for readiness', () => {
  assert.deepEqual(
    fiscalWorkerOperationalStatus({
      enabled: false,
      started: false,
      active: false,
      nextRunAt: null,
    }),
    { ready: true, status: 'disabled' },
  );
  assert.deepEqual(
    fiscalWorkerOperationalStatus({
      enabled: true,
      started: true,
      active: false,
      nextRunAt: '2026-11-19T12:00:00.000Z',
    }),
    { ready: true, status: 'ok' },
  );
  assert.deepEqual(
    fiscalWorkerOperationalStatus({
      enabled: true,
      started: false,
      active: false,
      nextRunAt: null,
    }),
    { ready: false, status: 'not-running' },
  );
});

test('bounds readiness dependencies with a timeout', async () => {
  await assert.rejects(promiseWithTimeout(new Promise(() => undefined), 5), /Operation timed out/);
  assert.equal(await promiseWithTimeout(Promise.resolve('ok'), 50), 'ok');
});

test('applies deterministic jitter to exponential backoff', () => {
  const documentId = 'document-123';
  const jitter = deterministicFiscalReconciliationJitter(documentId);
  assert.ok(jitter >= 0.8 && jitter <= 1.2);
  assert.equal(jitter, deterministicFiscalReconciliationJitter(documentId));
  assert.notEqual(jitter, deterministicFiscalReconciliationJitter('document-456'));

  const first = fiscalReconciliationBackoffMs(documentId, 1, 60_000, 3_600_000);
  const second = fiscalReconciliationBackoffMs(documentId, 2, 60_000, 3_600_000);
  assert.equal(first, Math.round(60_000 * jitter));
  assert.equal(second, Math.round(120_000 * jitter));
  assert.ok(second > first);
});

test('caps exponential backoff and calculates the next date from the supplied clock', () => {
  const now = new Date('2026-11-18T12:00:00.000Z');
  const capped = fiscalReconciliationBackoffMs('document-cap', 40, 60_000, 3_600_000);
  assert.equal(capped, 3_600_000);
  assert.equal(
    nextFiscalReconciliationAt(now, 'document-cap', 40, 60_000, 3_600_000).toISOString(),
    '2026-11-18T13:00:00.000Z',
  );
  assert.throws(() => fiscalReconciliationBackoffMs('id', 0, 1, 10), /positive integer/);
  assert.throws(() => fiscalReconciliationBackoffMs('id', 1, 10, 1), /invalid backoff/);
});

test('builds document logs from an explicit safe allowlist', () => {
  const unsafe = {
    documentId: 'document-1',
    mode: 'issuance' as const,
    status: 'UNKNOWN',
    outcome: 'failed' as const,
    duration: 15,
    accessKey: 'secret-access-key',
    idempotencyKey: 'secret-idempotency-key',
    customer: 'secret-customer',
    response: { xml_base64: 'secret-xml' },
  };
  const safe = safeFiscalReconciliationDocumentLog(unsafe);

  assert.deepEqual(Object.keys(safe), ['documentId', 'mode', 'status', 'outcome', 'duration']);
  assert.doesNotMatch(JSON.stringify(safe), /secret|accessKey|idempotency|customer|response/i);
});
