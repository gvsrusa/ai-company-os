// @ts-check
import js from '@eslint/js';
import tseslint from 'typescript-eslint';
import globals from 'globals';
import reactHooks from 'eslint-plugin-react-hooks';
import nextPlugin from '@next/eslint-plugin-next';

/** SAD §17.1 dependency rules, enforced at lint time (ADR-021). */
const boundary = (patterns) => ({
  'no-restricted-imports': [
    'error',
    { patterns: patterns.map((p) => ({ group: [p.group], message: p.message })) },
  ],
});

export default tseslint.config(
  {
    ignores: [
      'target/**',
      '.claude/**',
      '**/dist/**',
      '**/.next/**',
      '**/node_modules/**',
      'coverage/**',
      'playwright-report/**',
      'test-results/**',
      'test-results-r*/**',
      '**/next-env.d.ts',
      // Static design mockups (browser scripts, not product code).
      'docs/design/**/*.{js,cjs,mjs}',
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.strict,
  {
    languageOptions: { globals: { ...globals.node } },
    rules: {
      '@typescript-eslint/no-explicit-any': 'error',
      '@typescript-eslint/consistent-type-imports': 'error',
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_' }],
      '@typescript-eslint/no-extraneous-class': 'off',
    },
  },
  {
    // Tests assert on rows they just created; a failed assertion is the desired outcome.
    files: ['tests/**', '**/*.test.ts', '**/*.spec.ts'],
    rules: { '@typescript-eslint/no-non-null-assertion': 'off' },
  },
  {
    files: ['packages/domain/src/**'],
    rules: boundary([
      { group: '@aicos/*', message: 'domain must not depend on other packages (SAD §17.1).' },
      { group: '@nestjs/*', message: 'domain is framework-free.' },
      { group: 'next*', message: 'domain is framework-free.' },
      { group: 'kysely', message: 'domain is persistence-free.' },
      { group: 'pg', message: 'domain is persistence-free.' },
    ]),
  },
  {
    files: ['packages/authz/src/**', 'packages/contracts/src/**'],
    rules: boundary([
      { group: '@aicos/database', message: 'authz/contracts must not depend on persistence.' },
      { group: '@nestjs/*', message: 'shared packages are framework-free.' },
      { group: 'kysely', message: 'no persistence here.' },
      { group: 'pg', message: 'no persistence here.' },
    ]),
  },
  {
    files: ['packages/database/src/**'],
    rules: boundary([
      { group: '@nestjs/*', message: 'database is web-framework-free.' },
      { group: 'next*', message: 'database is web-framework-free.' },
    ]),
  },
  {
    files: ['apps/web/**/*.{ts,tsx}'],
    plugins: { 'react-hooks': reactHooks, '@next/next': nextPlugin },
    settings: { next: { rootDir: 'apps/web' } },
    languageOptions: { globals: { ...globals.browser } },
    rules: {
      ...reactHooks.configs.recommended.rules,
      ...nextPlugin.configs.recommended.rules,
      ...nextPlugin.configs['core-web-vitals'].rules,
    },
  },
  {
    files: ['apps/web/**'],
    rules: boundary([
      {
        group: '@aicos/database',
        message: 'web has no direct database access (SAD §17.1); call the API.',
      },
      { group: 'kysely', message: 'web has no direct database access.' },
      { group: 'pg', message: 'web has no direct database access.' },
      {
        group: '@aicos/authz',
        message: 'authorization is decided by the API, never the web tier.',
      },
    ]),
  },
);
