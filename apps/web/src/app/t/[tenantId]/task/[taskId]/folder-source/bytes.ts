/**
 * A file size for people. Shared by the server section and the client picker, so it lives outside
 * the 'use client' module: a server component cannot call a function exported from one.
 */
export const bytes = (n: number) =>
  n < 1024
    ? `${n} B`
    : n < 1048576
      ? `${(n / 1024).toFixed(1)} KB`
      : `${(n / 1048576).toFixed(1)} MB`;
