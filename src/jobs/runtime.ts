import type { Logger } from '../shared/logger.js';
import type { JobHandlers, JobScheduler } from './job-scheduler.js';
import { TimerJobScheduler } from './timer-scheduler.js';

export interface JobRuntime {
  scheduler: JobScheduler;
  /** Começa a executar os jobs (só depois de o cliente Discord estar pronto). */
  start(handlers: JobHandlers): void;
  /** Para o /health; null = não há serviço externo a verificar. */
  ping: (() => Promise<boolean>) | null;
  close(): Promise<void>;
}

/**
 * 'memory' (padrão): temporizadores no próprio processo, sem Redis — o mais barato.
 * 'redis': fila BullMQ (só faz sentido com vários processos; carregada sob demanda).
 */
export async function createJobRuntime(
  mode: 'memory' | 'redis',
  redisUrl: string | undefined,
  logger: Logger,
): Promise<JobRuntime> {
  if (mode === 'memory') {
    const scheduler = new TimerJobScheduler({ logger });
    return { scheduler, start: (h) => scheduler.start(h), ping: null, close: () => scheduler.close() };
  }
  if (!redisUrl) throw new Error('JOB_QUEUE=redis exige REDIS_URL');
  const [{ Redis }, { redisOptions }, { BullMqJobScheduler }] = await Promise.all([
    import('ioredis'),
    import('../shared/redis-options.js'),
    import('./bullmq-scheduler.js'),
  ]);
  const connection = new Redis(redisUrl, redisOptions(redisUrl));
  const scheduler = new BullMqJobScheduler(connection);
  let worker: { close(): Promise<void> } | undefined;
  return {
    scheduler,
    start: (h) => {
      worker = scheduler.startWorker(connection, h, logger);
    },
    ping: () =>
      connection
        .ping()
        .then((r) => r === 'PONG')
        .catch(() => false),
    close: async () => {
      await worker?.close().catch(() => undefined);
      await scheduler.close().catch(() => undefined);
      await connection.quit().catch(() => undefined);
    },
  };
}
