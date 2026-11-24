export type OperationalWorkerSnapshot = {
  enabled: boolean;
  started: boolean;
  active: boolean;
  nextRunAt: string | null;
};

export function fiscalWorkerOperationalStatus(snapshot: OperationalWorkerSnapshot) {
  if (!snapshot.enabled) return { ready: true, status: 'disabled' as const };
  if (snapshot.started && (snapshot.active || snapshot.nextRunAt !== null)) {
    return { ready: true, status: 'ok' as const };
  }
  return { ready: false, status: 'not-running' as const };
}

export async function promiseWithTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('Operation timed out.')), timeoutMs);
        timer.unref();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
