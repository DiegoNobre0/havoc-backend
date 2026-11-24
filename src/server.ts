import { app } from './app.js';
import { env } from './env/index.js';
import { logger } from './shared/logger.js';
import '../src/integrations/IA/chatbot.worker.js';
import './shared/worker/payment.queue.js';
import { productLabelQueue } from './shared/worker/product-label.queue.js';
import { productLabelRecoveryTask } from './shared/worker/product-label.recovery.js';
import { productLabelWorker } from './shared/worker/product-label.worker.js';
import { fiscalReconciliationWorker } from './shared/worker/fiscal-reconciliation.worker.js';
// Ativa o agendador de tarefas automático
import './shared/worker/recovery.cron.js';
import { setupSocket } from './shared/socket/socket.js';
// Importa o worker do chatbot para que ele comece a processar os jobs da fila
async function bootstrap() {
  setupSocket(app.server, {
    verifyJwtToken: (token) =>
      app.jwt.verify<{ sub: string; role: 'ADMIN' | 'OPERADOR' | 'VISUALIZADOR' }>(token),
  });

  try {
    await app.listen({ port: env.PORT, host: '0.0.0.0' });
    fiscalReconciliationWorker.start();
    logger.info(`Servidor rodando na porta ${env.PORT}`);
    logger.info(`Documentacao disponivel em http://localhost:${env.PORT}/docs`);
  } catch (err) {
    app.log.error(err);
    process.exit(1);
  }
}

bootstrap();

// --- Graceful Shutdown ---
const signals = ['SIGINT', 'SIGTERM'];
let shutdownPromise: Promise<void> | null = null;

function shutdown(signal: string) {
  if (shutdownPromise) return shutdownPromise;
  shutdownPromise = (async () => {
    logger.info(`\n${signal} recebido. Desligando graciosamente...`);

    try {
      await fiscalReconciliationWorker.stop();
      productLabelRecoveryTask.stop();
      await productLabelWorker.close();
      await productLabelQueue.close();
      await app.close();
      logger.info('Servidor encerrado com sucesso.');
      process.exit(0);
    } catch (err) {
      logger.error({ err }, 'Erro ao encerrar a aplicação.');
      process.exit(1);
    }
  })();
  return shutdownPromise;
}

signals.forEach((signal) => {
  process.on(signal, () => {
    void shutdown(signal);
  });
});
