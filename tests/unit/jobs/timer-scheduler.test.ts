import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TimerJobScheduler } from '../../../src/jobs/timer-scheduler.js';
import type { JobHandlers } from '../../../src/jobs/job-scheduler.js';

const handlers = () => {
  const calls: string[] = [];
  const h: JobHandlers = {
    'mute-release': async ({ actionId }) => void calls.push(`mute:${actionId}`),
    'schedule-delivery': async ({ scheduleId }) => void calls.push(`sched:${scheduleId}`),
  };
  return { calls, h };
};

describe('TimerJobScheduler (sem Redis)', () => {
  beforeEach(() => vi.useFakeTimers({ now: new Date('2026-12-01T12:00:00Z') }));
  afterEach(() => vi.useRealTimers());

  const at = (ms: number) => new Date(Date.now() + ms);

  it('só executa depois de start() e na hora marcada', async () => {
    const s = new TimerJobScheduler();
    const { calls, h } = handlers();
    await s.schedule('mute-release', 'm1', at(1000), { actionId: 'a' });
    await vi.advanceTimersByTimeAsync(5000);
    expect(calls).toEqual([]); // cliente ainda não pronto
    s.start(h);
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toEqual(['mute:a']); // vencido: corre já
    await s.schedule('schedule-delivery', 's1', at(60_000), { scheduleId: 'x', occurrenceKey: 'k' });
    await vi.advanceTimersByTimeAsync(59_000);
    expect(calls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(calls).toEqual(['mute:a', 'sched:x']);
  });

  it('o mesmo id substitui o agendamento anterior; cancel() remove', async () => {
    const s = new TimerJobScheduler();
    const { calls, h } = handlers();
    s.start(h);
    await s.schedule('mute-release', 'm1', at(1000), { actionId: 'old' });
    await s.schedule('mute-release', 'm1', at(2000), { actionId: 'new' });
    await s.schedule('mute-release', 'm2', at(1000), { actionId: 'gone' });
    await s.cancel('m2');
    await vi.advanceTimersByTimeAsync(3000);
    expect(calls).toEqual(['mute:new']);
    expect(s.size).toBe(0);
  });

  it('atrasos acima do limite do setTimeout (~24,8 dias) são encadeados', async () => {
    const s = new TimerJobScheduler();
    const { calls, h } = handlers();
    s.start(h);
    await s.schedule('mute-release', 'long', at(40 * 86_400_000), { actionId: 'l' });
    await vi.advanceTimersByTimeAsync(30 * 86_400_000);
    expect(calls).toEqual([]);
    await vi.advanceTimersByTimeAsync(10 * 86_400_000);
    expect(calls).toEqual(['mute:l']);
  });

  it('repete falhas com espera exponencial (4 tentativas, como a fila anterior)', async () => {
    const s = new TimerJobScheduler({ backoffMs: 5000 });
    let tries = 0;
    s.start({
      'mute-release': async () => {
        tries++;
        throw new Error('Discord indisponível');
      },
      'schedule-delivery': async () => undefined,
    });
    await s.schedule('mute-release', 'm', at(0), { actionId: 'a' });
    await vi.advanceTimersByTimeAsync(0);
    expect(tries).toBe(1);
    await vi.advanceTimersByTimeAsync(5000 + 10_000 + 20_000);
    expect(tries).toBe(4);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(tries).toBe(4);
  });

  it('close() para tudo', async () => {
    const s = new TimerJobScheduler();
    const { calls, h } = handlers();
    s.start(h);
    await s.schedule('mute-release', 'm', at(1000), { actionId: 'a' });
    await s.close();
    await s.schedule('mute-release', 'm2', at(1000), { actionId: 'b' });
    await vi.advanceTimersByTimeAsync(5000);
    expect(calls).toEqual([]);
  });
});
