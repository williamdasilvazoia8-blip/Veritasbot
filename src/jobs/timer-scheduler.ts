import type { Logger } from '../shared/logger.js';
import type { JobHandlers, JobName, JobPayloads, JobScheduler } from './job-scheduler.js';

/** setTimeout aceita no máximo ~24,8 dias; atrasos maiores são encadeados. */
const MAX_TIMEOUT_MS = 2 ** 31 - 1;

interface Pending {
  name: JobName;
  runAt: Date;
  data: unknown;
  timer?: NodeJS.Timeout;
}

/**
 * Agendador dentro do próprio processo, sem Redis. Seguro porque o PostgreSQL é a fonte
 * da verdade: ao arrancar (e a cada 10 min) a reconciliação volta a agendar todos os mutes
 * e agendamentos pendentes a partir do banco, e cada handler revalida o estado e é
 * idempotente. Exige um único processo do bot (o que já é obrigatório: dois responderiam
 * em dobro a cada mensagem).
 *
 * Mesmas tentativas que a fila BullMQ usava: 4, com espera exponencial a partir de 5 s.
 */
export class TimerJobScheduler implements JobScheduler {
  private readonly pending = new Map<string, Pending>();
  private readonly running = new Set<Promise<void>>();
  private handlers?: JobHandlers;
  private closed = false;

  constructor(
    private readonly opts: {
      logger?: Logger;
      attempts?: number;
      backoffMs?: number;
      now?: () => number;
    } = {},
  ) {}

  private now(): number {
    return this.opts.now?.() ?? Date.now();
  }

  async schedule<N extends JobName>(
    name: N,
    jobId: string,
    runAt: Date,
    data: JobPayloads[N],
  ): Promise<void> {
    if (this.closed) return;
    const existing = this.pending.get(jobId);
    if (existing?.timer) clearTimeout(existing.timer);
    const job: Pending = { name, runAt, data };
    this.pending.set(jobId, job);
    this.arm(jobId, job);
  }

  async cancel(jobId: string): Promise<void> {
    const job = this.pending.get(jobId);
    if (job?.timer) clearTimeout(job.timer);
    this.pending.delete(jobId);
  }

  /** Começa a executar (até aqui os jobs vencidos esperam: o cliente Discord ainda não está pronto). */
  start(handlers: JobHandlers): void {
    this.handlers = handlers;
    for (const [id, job] of this.pending) if (!job.timer) this.arm(id, job);
  }

  /** Quantos jobs estão à espera (para logs e testes). */
  get size(): number {
    return this.pending.size;
  }

  private arm(jobId: string, job: Pending): void {
    if (!this.handlers || this.closed) return;
    const delay = Math.max(0, job.runAt.getTime() - this.now());
    job.timer = setTimeout(
      () => {
        if (this.pending.get(jobId) !== job) return;
        if (delay > MAX_TIMEOUT_MS) return this.arm(jobId, job); // ainda não venceu: reencadeia
        this.pending.delete(jobId);
        const run = this.run(jobId, job).finally(() => this.running.delete(run));
        this.running.add(run);
      },
      Math.min(delay, MAX_TIMEOUT_MS),
    );
    job.timer.unref?.();
  }

  private async run(jobId: string, job: Pending): Promise<void> {
    const handler = this.handlers?.[job.name] as ((d: unknown) => Promise<void>) | undefined;
    if (!handler) return;
    const attempts = this.opts.attempts ?? 4;
    for (let attempt = 1; attempt <= attempts; attempt++) {
      try {
        await handler(job.data);
        return;
      } catch (err) {
        this.opts.logger?.warn({ jobId, name: job.name, attempt, err: (err as Error).message }, 'Job falhou');
        // Um novo agendamento do mesmo job (ex.: reconciliação) substitui as tentativas restantes.
        if (attempt === attempts || this.closed || this.pending.has(jobId)) return;
        const wait = (this.opts.backoffMs ?? 5_000) * 2 ** (attempt - 1);
        await new Promise((r) => setTimeout(r, wait).unref?.());
      }
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    for (const job of this.pending.values()) if (job.timer) clearTimeout(job.timer);
    this.pending.clear();
    await Promise.allSettled([...this.running]);
  }
}
