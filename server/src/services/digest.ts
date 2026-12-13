// Daily digest content, scoped per recipient. Each user hears only about the
// companies they can open: their memberships, or every company for an
// instance admin (who implicitly holds the admin role everywhere). Users who
// opted out (account menu) get nothing. The Slack webhook is configured by an
// instance admin for the whole instance, so it still covers every company.

import { connectionHealthDigestLines } from './connectionHealth.js';

type DigestCompany = Parameters<typeof connectionHealthDigestLines>[0][number] & { id: string };

export interface DigestRecipient {
  isInstanceAdmin: boolean;
  companyIds: ReadonlySet<string>;
}

export function digestLines(
  companies: readonly DigestCompany[],
  pendingByCompany: ReadonlyMap<string, number>,
): string[] {
  const lines = connectionHealthDigestLines([...companies]);
  for (const c of companies) {
    const count = pendingByCompany.get(c.id) ?? 0;
    if (count > 0) lines.push(`${count} transaction${count === 1 ? '' : 's'} waiting in ${c.nickname}`);
  }
  return lines;
}

export function digestText(
  lines: readonly string[],
  url: string,
  options: { email: boolean },
): string | null {
  if (lines.length === 0) return null;
  const text = `${lines.join('\n')}\n\nCategorize them: ${url}`;
  return options.email ? `${text}\n\nTo stop these emails, turn off "Daily digest email" in your account menu (your initials, top right).` : text;
}

export function companiesFor<T extends { id: string }>(
  recipient: DigestRecipient,
  companies: readonly T[],
): T[] {
  if (recipient.isInstanceAdmin) return [...companies];
  return companies.filter((c) => recipient.companyIds.has(c.id));
}
