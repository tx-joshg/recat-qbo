// Baseline security headers for every response: the SPA shell, the API and
// static assets. Routes that serve untrusted content (attachment and receipt
// downloads, the magic-link page) set a stricter policy of their own, which
// replaces these because they are set later in the request.
//
// Framing is limited to the same origin rather than denied outright: the
// receipt preview embeds a same-origin PDF in a sandboxed iframe.
//
// style-src allows 'unsafe-inline' because several screens ship their hover
// and layout rules in <style> elements. Scripts stay 'self' only.
//
// HSTS is deliberately absent: many installs are served over plain HTTP on a
// LAN or loopback, and a stray HSTS header would lock them out.

import type { NextFunction, Request, Response } from 'express';

export const APP_CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
  "font-src 'self' https://fonts.gstatic.com",
  "img-src 'self' data: blob:",
  "connect-src 'self'",
  "frame-src 'self' blob:",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'self'",
].join('; ');

export function securityHeaders(_req: Request, res: Response, next: NextFunction): void {
  res.setHeader('Content-Security-Policy', APP_CONTENT_SECURITY_POLICY);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('Referrer-Policy', 'same-origin');
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  next();
}
