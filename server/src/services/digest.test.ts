import { describe, expect, it } from 'vitest';
import { companiesFor, digestLines, digestText } from './digest.js';

function company(id: string, nickname: string, failing = false) {
  return {
    id,
    nickname,
    syncMode: 'polling',
    pollIntervalMin: 10,
    lastSyncedAt: new Date('2026-12-13T08:00:00Z'),
    lastSyncAttemptAt: new Date('2026-12-13T08:00:00Z'),
    syncFailureCount: failing ? 12 : 0,
    syncFailingSince: failing ? new Date('2026-12-12T08:00:00Z') : null,
    lastSyncErrorCode: failing ? 'AUTH_REVOKED' : null,
    disconnectedAt: null,
  };
}

const acme = company('c-acme', 'Acme');
const beta = company('c-beta', 'Beta Books', true);
const all = [acme, beta];
const pending = new Map([['c-acme', 3], ['c-beta', 1]]);

describe('digest scoping', () => {
  it('gives a member only the companies they belong to', () => {
    const mine = companiesFor({ isInstanceAdmin: false, companyIds: new Set(['c-acme']) }, all);
    const lines = digestLines(mine, pending);
    expect(lines).toEqual(['3 transactions waiting in Acme']);
    expect(lines.join('\n')).not.toContain('Beta Books');
  });

  it('gives an instance admin every company, including connection problems', () => {
    const lines = digestLines(companiesFor({ isInstanceAdmin: true, companyIds: new Set() }, all), pending);
    expect(lines.some((l) => l.startsWith('QuickBooks connection for Beta Books'))).toBe(true);
    expect(lines).toContain('3 transactions waiting in Acme');
    expect(lines).toContain('1 transaction waiting in Beta Books');
  });

  it('sends nothing to a user with no companies or nothing to report', () => {
    const none = companiesFor({ isInstanceAdmin: false, companyIds: new Set() }, all);
    expect(digestText(digestLines(none, pending), 'https://recat.example', { email: true })).toBeNull();
    expect(digestText(digestLines([acme], new Map()), 'https://recat.example', { email: true })).toBeNull();
  });

  it('adds the opt-out hint to emails only', () => {
    const lines = ['3 transactions waiting in Acme'];
    expect(digestText(lines, 'https://recat.example', { email: true })).toContain('turn off "Daily digest email" in your account menu');
    expect(digestText(lines, 'https://recat.example', { email: false })).toBe(
      '3 transactions waiting in Acme\n\nCategorize them: https://recat.example',
    );
  });
});
