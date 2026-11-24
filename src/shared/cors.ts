export interface CorsOriginOptions {
  nodeEnv: string;
  corsAllowedOrigins?: string | undefined;
  storefrontUrl?: string | undefined;
}

function normalizeOriginEntry(entry: string): string | null {
  const trimmed = entry.trim();
  if (!trimmed) return null;
  try {
    return new URL(trimmed).origin;
  } catch {
    return trimmed.replace(/\/+$/, '');
  }
}

export function resolveCorsOrigin(options: CorsOriginOptions): boolean | string[] {
  const origins = new Set<string>();

  if (options.corsAllowedOrigins) {
    for (const part of options.corsAllowedOrigins.split(',')) {
      const normalized = normalizeOriginEntry(part);
      if (normalized) origins.add(normalized);
    }
  }

  if (options.nodeEnv === 'production') {
    if (options.storefrontUrl) {
      try {
        origins.add(new URL(options.storefrontUrl).origin);
      } catch {
        // Ignore invalid storefront URL; env validation guards production config.
      }
    }
    return origins.size > 0 ? Array.from(origins) : false;
  }

  return origins.size > 0 ? Array.from(origins) : true;
}
