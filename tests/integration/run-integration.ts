import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const databaseUrl =
  process.env.TEST_DATABASE_URL ??
  'postgresql://havoc_test:havoc_test@127.0.0.1:55433/havoc_test?schema=public';
const redisUrl = process.env.TEST_REDIS_URL ?? 'redis://127.0.0.1:56380';
const databaseName = new URL(databaseUrl).pathname.replace(/^\//, '');

if (!databaseName.endsWith('_test')) {
  throw new Error(`Banco de integração inseguro: "${databaseName}" deve terminar com _test.`);
}
if (process.env.DATABASE_URL && databaseUrl === process.env.DATABASE_URL) {
  throw new Error('TEST_DATABASE_URL não pode ser igual a DATABASE_URL.');
}
if (process.env.NODE_ENV === 'production') {
  throw new Error('Testes de integração não podem executar com NODE_ENV=production.');
}

const composeArgs = ['compose', '-f', 'docker-compose.test.yml'];
const environment = {
  ...process.env,
  NODE_ENV: 'test',
  DATABASE_URL: databaseUrl,
  REDIS_URL: redisUrl,
  JWT_SECRET: 'integration-tests-only-secret',
  FISCAL_EMISSION_ENABLED: 'false',
  DFE_SYNC_ENABLED: 'false',
  FISCAL_RECONCILIATION_ENABLED: 'false',
};

function run(executable: string, args: string[], env = process.env) {
  const result = spawnSync(executable, args, { cwd: root, env, stdio: 'inherit' });
  if (result.status !== 0) {
    throw new Error(
      `Comando falhou (${result.status}): ${executable} ${args.join(' ')}${result.error ? `: ${result.error.message}` : ''}`,
    );
  }
}

console.log(`Banco de integração isolado: ${databaseName} em ${new URL(databaseUrl).host}`);

try {
  run('docker', [...composeArgs, 'up', '-d', '--wait']);
  run(
    process.execPath,
    [join(root, 'node_modules', 'prisma', 'build', 'index.js'), 'migrate', 'deploy'],
    environment,
  );
  const files = readdirSync(dirname(fileURLToPath(import.meta.url)))
    .filter((file) => file.endsWith('.integration.test.ts'))
    .sort()
    .map((file) => join('tests', 'integration', file));
  run(
    process.execPath,
    [
      join(root, 'node_modules', 'tsx', 'dist', 'cli.mjs'),
      '--test',
      '--test-concurrency=1',
      ...files,
    ],
    environment,
  );
} finally {
  run('docker', [...composeArgs, 'down', '--volumes', '--remove-orphans']);
}
