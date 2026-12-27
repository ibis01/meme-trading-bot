import { describeLatency, localFixtureUrl, resolveProfile } from '../integration/fixtures/fictionalLoadHarness';

describe('fictional load fixture boundaries',()=>{
  it('computes nearest-rank percentiles without inventing empty samples',()=>{
    expect(describeLatency([])).toEqual({samples:0,p50:null,p95:null,p99:null,max:null});
    expect(describeLatency([10,1,9,2,8,3,7,4,6,5])).toEqual({samples:10,p50:5,p95:10,p99:10,max:10});
  });
  it.each(['postgresql://example.invalid/postgres','postgresql://127.0.0.1/production','postgresql://127.0.0.1/postgres?host=example.invalid','https://127.0.0.1/postgres'])('refuses non-fixture DB URL %s',value=>{
    expect(()=>localFixtureUrl(value,'postgres')).toThrow('LOAD_INVARIANT');
  });
  it('accepts only the named loopback scratch admin/test namespaces',()=>{
    expect(localFixtureUrl('postgresql://localhost:5432/postgres','postgres').hostname).toBe('127.0.0.1');
    expect(localFixtureUrl('postgresql://127.0.0.1:5432/meme_bot_test','meme_bot_test').hostname).toBe('127.0.0.1');
  });
  it('keeps all profiles hard-bounded and defers unproven 64-way and 10k replay',()=>{
    for(const profile of ['smoke','bounded'] as const) {
      const bounds=resolveProfile(profile);
      expect(bounds.maxCommands).toBeLessThanOrEqual(500);
      expect(bounds.maxDurationMs).toBeLessThanOrEqual(90000);
      expect(bounds.maxObservedJournal).toBeLessThanOrEqual(32);
      expect(bounds.poolMax).toBeLessThanOrEqual(8);
      expect(bounds.concurrency).not.toContain(64);
      expect(bounds.replayJournalSizes).not.toContain(10000);
    }
  });
});
