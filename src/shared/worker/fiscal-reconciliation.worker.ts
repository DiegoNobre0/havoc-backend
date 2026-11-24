import { randomUUID } from 'node:crypto';
import { prisma } from '../../database/prisma.js';
import { env } from '../../env/index.js';
import {
  classifyFiscalReconciliation,
  fiscalCancellationReconciliationStatuses,
  fiscalIssuanceReconciliationStatuses,
  fiscalReconciliationErrorOutcome,
  fiscalReconciliationScheduleConditions,
  nextFiscalReconciliationAt,
  safeFiscalReconciliationDocumentLog,
} from '../../modules/fiscal/fiscal-reconciliation.utils.js';
import { FiscalService } from '../../modules/fiscal/fiscal.service.js';
import { logger } from '../logger.js';

export type FiscalReconciliationCycleStats = {
  scanned: number;
  claimed: number;
  resolved: number;
  inconclusive: number;
  failed: number;
  contended: number;
  duration: number;
};

const candidateSelect = {
  id: true,
  orderId: true,
  status: true,
  cancellationStatus: true,
  reconciliationAttempts: true,
} as const;

export class FiscalReconciliationWorker {
  private timer: NodeJS.Timeout | null = null;
  private activeCycle: Promise<FiscalReconciliationCycleStats> | null = null;
  private started = false;
  private nextRunAt: Date | null = null;
  private lastCycleStartedAt: Date | null = null;
  private lastCycleCompletedAt: Date | null = null;
  private lastSuccessfulCycleAt: Date | null = null;
  private consecutiveFailedCycles = 0;
  private lastStats: FiscalReconciliationCycleStats | null = null;

  start() {
    if (!env.FISCAL_RECONCILIATION_ENABLED) {
      logger.warn('Fiscal reconciliation worker is disabled');
      return;
    }
    if (this.started) return;
    this.started = true;
    this.schedule(0);
  }

  async stop() {
    this.started = false;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.nextRunAt = null;
    await this.activeCycle;
  }

  snapshot() {
    return {
      enabled: env.FISCAL_RECONCILIATION_ENABLED,
      started: this.started,
      active: this.activeCycle !== null,
      nextRunAt: this.nextRunAt?.toISOString() ?? null,
      lastCycleStartedAt: this.lastCycleStartedAt?.toISOString() ?? null,
      lastCycleCompletedAt: this.lastCycleCompletedAt?.toISOString() ?? null,
      lastSuccessfulCycleAt: this.lastSuccessfulCycleAt?.toISOString() ?? null,
      consecutiveFailedCycles: this.consecutiveFailedCycles,
      lastStats: this.lastStats ? { ...this.lastStats } : null,
    };
  }

  async runCycle() {
    if (this.activeCycle) return this.activeCycle;
    const cycle = this.executeCycle();
    this.activeCycle = cycle;
    try {
      return await cycle;
    } finally {
      if (this.activeCycle === cycle) this.activeCycle = null;
    }
  }

  private schedule(delay: number) {
    if (!this.started) return;
    this.nextRunAt = new Date(Date.now() + delay);
    this.timer = setTimeout(async () => {
      this.timer = null;
      this.nextRunAt = null;
      try {
        await this.runCycle();
      } finally {
        this.schedule(env.FISCAL_RECONCILIATION_INTERVAL_MS);
      }
    }, delay);
    this.timer.unref();
  }

  private async executeCycle(): Promise<FiscalReconciliationCycleStats> {
    const cycleStartedAt = Date.now();
    this.lastCycleStartedAt = new Date(cycleStartedAt);
    const stats: FiscalReconciliationCycleStats = {
      scanned: 0,
      claimed: 0,
      resolved: 0,
      inconclusive: 0,
      failed: 0,
      contended: 0,
      duration: 0,
    };
    const now = new Date();
    const minimumUpdatedAt = new Date(now.getTime() - env.FISCAL_RECONCILIATION_MIN_AGE_MS);

    try {
      const candidates = await prisma.fiscalDocument.findMany({
        where: {
          updatedAt: { lte: minimumUpdatedAt },
          AND: [
            { OR: fiscalReconciliationScheduleConditions(now) },
            {
              OR: [{ reconciliationClaimToken: null }, { reconciliationClaimUntil: { lte: now } }],
            },
            {
              OR: [
                { status: { in: [...fiscalIssuanceReconciliationStatuses] } },
                {
                  cancellationStatus: {
                    in: [...fiscalCancellationReconciliationStatuses],
                  },
                },
              ],
            },
          ],
        },
        orderBy: [{ nextReconciliationAt: 'asc' }, { id: 'asc' }],
        take: env.FISCAL_RECONCILIATION_BATCH_SIZE,
        select: candidateSelect,
      });
      stats.scanned = candidates.length;

      for (const candidate of candidates) {
        await this.processCandidate(candidate, minimumUpdatedAt, stats);
      }
    } catch {
      stats.failed += 1;
    } finally {
      stats.duration = Date.now() - cycleStartedAt;
      const completedAt = new Date();
      this.lastCycleCompletedAt = completedAt;
      this.lastStats = { ...stats };
      if (stats.failed > 0) this.consecutiveFailedCycles += 1;
      else {
        this.consecutiveFailedCycles = 0;
        this.lastSuccessfulCycleAt = completedAt;
      }
      const cycleLog = {
        scanned: stats.scanned,
        claimed: stats.claimed,
        resolved: stats.resolved,
        inconclusive: stats.inconclusive,
        failed: stats.failed,
        contended: stats.contended,
        duration: stats.duration,
      };
      if (stats.failed > 0) logger.error(cycleLog, 'Fiscal reconciliation cycle completed');
      else logger.info(cycleLog, 'Fiscal reconciliation cycle completed');
    }

    return stats;
  }

  private async processCandidate(
    candidate: {
      id: string;
      orderId: string;
      status: string;
      cancellationStatus: string | null;
      reconciliationAttempts: number;
    },
    minimumUpdatedAt: Date,
    stats: FiscalReconciliationCycleStats,
  ) {
    const startedAt = Date.now();
    const scannedClassification = classifyFiscalReconciliation(candidate);
    if (!scannedClassification) return;
    const token = randomUUID();
    const claimStartedAt = new Date();
    const claimUntil = new Date(claimStartedAt.getTime() + env.FISCAL_RECONCILIATION_LEASE_MS);
    let claimAcquired = false;

    try {
      const claim = await prisma.fiscalDocument.updateMany({
        where: {
          id: candidate.id,
          updatedAt: { lte: minimumUpdatedAt },
          AND: [
            { OR: fiscalReconciliationScheduleConditions(claimStartedAt) },
            {
              OR: [
                { reconciliationClaimToken: null },
                { reconciliationClaimUntil: { lte: claimStartedAt } },
              ],
            },
            {
              OR: [
                { status: { in: [...fiscalIssuanceReconciliationStatuses] } },
                {
                  cancellationStatus: {
                    in: [...fiscalCancellationReconciliationStatuses],
                  },
                },
              ],
            },
          ],
        },
        data: { reconciliationClaimToken: token, reconciliationClaimUntil: claimUntil },
      });
      if (claim.count !== 1) {
        stats.contended += 1;
        logger.info(
          safeFiscalReconciliationDocumentLog({
            documentId: candidate.id,
            ...scannedClassification,
            outcome: 'contended',
            duration: Date.now() - startedAt,
          }),
          'Fiscal reconciliation document completed',
        );
        return;
      }
      claimAcquired = true;
      stats.claimed += 1;

      const claimedDocument = await prisma.fiscalDocument.findFirst({
        where: { id: candidate.id, reconciliationClaimToken: token },
        select: candidateSelect,
      });
      if (!claimedDocument) {
        stats.contended += 1;
        return;
      }
      const classification = classifyFiscalReconciliation(claimedDocument);
      if (!classification) {
        const released = await prisma.fiscalDocument.updateMany({
          where: { id: candidate.id, reconciliationClaimToken: token },
          data: {
            reconciliationAttempts: 0,
            nextReconciliationAt: null,
            reconciliationClaimToken: null,
            reconciliationClaimUntil: null,
          },
        });
        if (released.count === 1) stats.resolved += 1;
        else stats.contended += 1;
        logger.info(
          safeFiscalReconciliationDocumentLog({
            documentId: candidate.id,
            ...scannedClassification,
            outcome: released.count === 1 ? 'resolved' : 'contended',
            duration: Date.now() - startedAt,
          }),
          'Fiscal reconciliation document completed',
        );
        return;
      }

      try {
        await new FiscalService().reconcile(claimedDocument.orderId);
        const current = await prisma.fiscalDocument.findUnique({
          where: { id: claimedDocument.id },
          select: candidateSelect,
        });
        if (!current) {
          stats.contended += 1;
          return;
        }
        const currentClassification = classifyFiscalReconciliation(current);
        const attempt = current.reconciliationAttempts + 1;
        const finalized = await prisma.fiscalDocument.updateMany({
          where: { id: current.id, reconciliationClaimToken: token },
          data: currentClassification
            ? {
                reconciliationAttempts: { increment: 1 },
                nextReconciliationAt: nextFiscalReconciliationAt(
                  new Date(),
                  current.id,
                  attempt,
                  env.FISCAL_RECONCILIATION_BACKOFF_BASE_MS,
                  env.FISCAL_RECONCILIATION_BACKOFF_MAX_MS,
                ),
                reconciliationClaimToken: null,
                reconciliationClaimUntil: null,
              }
            : {
                reconciliationAttempts: 0,
                nextReconciliationAt: null,
                reconciliationClaimToken: null,
                reconciliationClaimUntil: null,
              },
        });
        const outcome = currentClassification ? 'inconclusive' : 'resolved';
        if (finalized.count === 1) stats[outcome] += 1;
        else stats.contended += 1;
        logger.info(
          safeFiscalReconciliationDocumentLog({
            documentId: current.id,
            ...classification,
            outcome: finalized.count === 1 ? outcome : 'contended',
            duration: Date.now() - startedAt,
          }),
          'Fiscal reconciliation document completed',
        );
      } catch (error) {
        const errorOutcome = fiscalReconciliationErrorOutcome(error);
        const attempt = claimedDocument.reconciliationAttempts + 1;
        const released = await prisma.fiscalDocument.updateMany({
          where: { id: claimedDocument.id, reconciliationClaimToken: token },
          data: {
            reconciliationAttempts: { increment: 1 },
            nextReconciliationAt: nextFiscalReconciliationAt(
              new Date(),
              claimedDocument.id,
              attempt,
              env.FISCAL_RECONCILIATION_BACKOFF_BASE_MS,
              env.FISCAL_RECONCILIATION_BACKOFF_MAX_MS,
            ),
            reconciliationClaimToken: null,
            reconciliationClaimUntil: null,
          },
        });
        const outcome = released.count === 1 ? errorOutcome : 'contended';
        if (released.count === 1) stats[errorOutcome] += 1;
        else stats.contended += 1;
        const logFields = safeFiscalReconciliationDocumentLog({
          documentId: claimedDocument.id,
          ...classification,
          outcome,
          duration: Date.now() - startedAt,
        });
        if (errorOutcome === 'inconclusive' && released.count === 1) {
          logger.info(logFields, 'Fiscal reconciliation document completed');
        } else {
          logger.warn(logFields, 'Fiscal reconciliation document completed');
        }
      }
    } catch {
      if (claimAcquired) {
        const attempt = candidate.reconciliationAttempts + 1;
        try {
          const released = await prisma.fiscalDocument.updateMany({
            where: { id: candidate.id, reconciliationClaimToken: token },
            data: {
              reconciliationAttempts: { increment: 1 },
              nextReconciliationAt: nextFiscalReconciliationAt(
                new Date(),
                candidate.id,
                attempt,
                env.FISCAL_RECONCILIATION_BACKOFF_BASE_MS,
                env.FISCAL_RECONCILIATION_BACKOFF_MAX_MS,
              ),
              reconciliationClaimToken: null,
              reconciliationClaimUntil: null,
            },
          });
          if (released.count !== 1) stats.contended += 1;
        } catch {
          // The lease remains the final safety net if the database cannot release the claim.
        }
      }
      stats.failed += 1;
      logger.warn(
        safeFiscalReconciliationDocumentLog({
          documentId: candidate.id,
          ...scannedClassification,
          outcome: 'failed',
          duration: Date.now() - startedAt,
        }),
        'Fiscal reconciliation document completed',
      );
    }
  }
}

export const fiscalReconciliationWorker = new FiscalReconciliationWorker();
