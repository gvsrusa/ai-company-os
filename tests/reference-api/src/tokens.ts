/** DI tokens. Explicit tokens keep injection independent of emitDecoratorMetadata. */
export const DB = Symbol('DB');
export const ENV = Symbol('ENV');
export const VERIFIER = Symbol('VERIFIER');
export const LOGGER = Symbol('LOGGER');
export const TENANT_CREATE_LIMITER = Symbol('TENANT_CREATE_LIMITER');
export const POOL_HEARTBEAT_LIMITER = Symbol('POOL_HEARTBEAT_LIMITER');
export const CURSORS = Symbol('CURSORS');
export const TEMPORAL = Symbol('TEMPORAL');
/** Builds the GitHub adapter for a resolved token (the provider seam; ADR-0032 fix round 1). */
export const GITHUB_CLIENT = Symbol('GITHUB_CLIENT');
export const SIGNAL_WEBHOOK_LIMITER = Symbol('SIGNAL_WEBHOOK_LIMITER');
/** The tenant secret store (ADR-0047): resolves env:/vault: references; keyring null = off. */
export const SECRET_STORE = Symbol('SECRET_STORE');
