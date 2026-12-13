import express from 'express';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { securityHeaders } from './securityHeaders.js';

function app() {
  const a = express();
  a.use(securityHeaders);
  a.get('/', (_req, res) => res.send('<!doctype html>'));
  a.get('/download', (_req, res) => {
    res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
    res.send('file');
  });
  return a;
}

describe('securityHeaders', () => {
  it('sets the baseline headers on every response', async () => {
    const res = await request(app()).get('/');
    expect(res.headers['content-security-policy']).toContain("script-src 'self'");
    expect(res.headers['content-security-policy']).toContain("frame-ancestors 'self'");
    expect(res.headers['content-security-policy']).toContain('https://fonts.googleapis.com');
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['x-frame-options']).toBe('SAMEORIGIN');
    expect(res.headers['referrer-policy']).toBe('same-origin');
    expect(res.headers['strict-transport-security']).toBeUndefined();
  });

  it('lets a route replace the policy with a stricter one', async () => {
    const res = await request(app()).get('/download');
    expect(res.headers['content-security-policy']).toBe("default-src 'none'; sandbox");
  });
});
