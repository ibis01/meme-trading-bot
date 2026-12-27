export interface RedisLike {
  set(
    key: string,
    value: string,
    mode: 'PX',
    ttlMs: number,
    flag: 'NX',
  ): Promise<'OK' | null>;
  del(key: string): Promise<number>;
  /**
   * MB-00C-R1 (C-05 item 4): a NON-MUTATING probe — 1 when the key exists,
   * 0 otherwise. The attempt-recovery pass uses it to skip attempts that are
   * ACTIVELY EXECUTING (their idempotency lock is still held) instead of
   * racing the live worker.
   */
  exists(key: string): Promise<number>;
}

export class IdempotencyService {
  constructor(
    private readonly redis: RedisLike,
    private readonly ttlMs: number = 24 * 60 * 60 * 1000,
  ) {}

  private key(id: string): string {
    return `idem:${id}`;
  }

  async acquire(tradeRequestId: string): Promise<boolean> {
    const result = await this.redis.set(
      this.key(tradeRequestId),
      '1',
      'PX',
      this.ttlMs,
      'NX',
    );
    return result === 'OK';
  }

  async release(tradeRequestId: string): Promise<void> {
    await this.redis.del(this.key(tradeRequestId));
  }

  /**
   * MB-00C-R1 (C-05 item 4): does the idempotency lock for this trade
   * request currently EXIST (i.e. an execution for it is actively in
   * flight)? Read-only — never acquires, never releases. A crashed worker's
   * lock survives until its TTL expires; during that window the recovery
   * pass deliberately leaves the attempt untouched (bounded delay, no
   * correctness loss — the attempt stays an unresolved, gate-blocking
   * obligation).
   */
  async isLocked(tradeRequestId: string): Promise<boolean> {
    const n = await this.redis.exists(this.key(tradeRequestId));
    return n > 0;
  }
}

export function newTradeRequestId(): string {
  return `tr_${crypto.randomUUID()}`;
}
