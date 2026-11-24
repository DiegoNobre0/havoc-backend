import { Redis } from 'ioredis';
import { env } from '../../env/index.js';

export interface ScanDeleteRedisClient {
  scan(
    cursor: string,
    matchOption: 'MATCH',
    pattern: string,
    countOption: 'COUNT',
    count: number,
  ): Promise<[string, string[]]>;
  unlink?(...keys: string[]): Promise<number>;
  del(...keys: string[]): Promise<number>;
}

// Criamos a instância de conexão usando a URL validada do Zod
export const redis = new Redis(env.REDIS_URL, {
  maxRetriesPerRequest: null, // Configuração recomendada para usarmos com BullMQ no futuro
});

// Logs para sabermos que conectou certinho (opcional, mas ótimo para debug)
redis.on('connect', () => {
  console.log('🟢 Redis conectado com sucesso!');
});

redis.on('error', (err) => {
  console.error('🔴 Erro na conexão com o Redis:', err);
});

export async function deleteKeysByPattern(
  pattern: string,
  client: ScanDeleteRedisClient = redis,
): Promise<number> {
  let cursor = '0';
  let deletedCount = 0;

  do {
    const [nextCursor, keys] = await client.scan(cursor, 'MATCH', pattern, 'COUNT', 100);
    cursor = nextCursor;

    if (keys.length > 0) {
      if (typeof client.unlink === 'function') {
        try {
          deletedCount += await client.unlink(...keys);
        } catch {
          deletedCount += await client.del(...keys);
        }
      } else {
        deletedCount += await client.del(...keys);
      }
    }
  } while (cursor !== '0');

  return deletedCount;
}
