import { afterEach, describe, expect, it } from 'vitest';
import { resumeSyncsForTests, stopAndDrainSyncs, syncCompany } from './sync.js';

afterEach(() => resumeSyncsForTests());

describe('sync shutdown', () => {
  it('refuses new syncs once draining has started', async () => {
    await stopAndDrainSyncs();
    await expect(syncCompany('company-1', 'webhook')).resolves.toEqual({
      ok: false,
      message: 'Server is shutting down; sync skipped.',
    });
  });
});
