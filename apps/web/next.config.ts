import type { NextConfig } from 'next';

const isDev = process.env.NODE_ENV !== 'production';
// Sign-out posts to /auth/logout, which redirects to the IdP's end-session endpoint;
// form-action applies across redirects, so the IdP origin must be allowed.
// NOTE: headers() is evaluated at BUILD time; OIDC_ISSUER must be set when running `next build`
// (the build script loads the same .env as dev/start). Fail the build rather than ship a CSP
// that silently breaks sign-out.
if (process.env.NODE_ENV === 'production' && !process.env.OIDC_ISSUER) {
  throw new Error('OIDC_ISSUER must be set at build time (CSP form-action).');
}
const idpOrigin = process.env.OIDC_ISSUER ? new URL(process.env.OIDC_ISSUER).origin : '';

// ponytail: static CSP with 'unsafe-inline' for Next's bootstrap scripts; move to per-request
// nonces (proxy.ts) before handling untrusted rich content.
const csp = [
  "default-src 'self'",
  `script-src 'self' 'unsafe-inline'${isDev ? " 'unsafe-eval'" : ''}`,
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "font-src 'self'",
  `connect-src 'self'${isDev ? ' ws:' : ''}`,
  "frame-ancestors 'none'",
  "base-uri 'self'",
  `form-action 'self' ${idpOrigin}`.trim(),
  "object-src 'none'",
].join('; ');

const config: NextConfig = {
  // The floating dev badge covers page content in reviews and screenshots.
  devIndicators: false,
  poweredByHeader: false,
  reactStrictMode: true,
  async headers() {
    return [
      {
        source: '/:path*',
        headers: [
          { key: 'Content-Security-Policy', value: csp },
          { key: 'X-Content-Type-Options', value: 'nosniff' },
          { key: 'Referrer-Policy', value: 'no-referrer' },
          { key: 'X-Frame-Options', value: 'DENY' },
          { key: 'Permissions-Policy', value: 'camera=(), microphone=(self), geolocation=()' },
          ...(process.env.APP_BASE_URL?.startsWith('https://')
            ? [{ key: 'Strict-Transport-Security', value: 'max-age=31536000; includeSubDomains' }]
            : []),
        ],
      },
    ];
  },
};

export default config;
