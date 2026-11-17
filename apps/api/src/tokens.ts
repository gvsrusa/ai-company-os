/** DI tokens. Explicit tokens keep injection independent of emitDecoratorMetadata. */
export const DB = Symbol('DB');
export const ENV = Symbol('ENV');
export const VERIFIER = Symbol('VERIFIER');
export const LOGGER = Symbol('LOGGER');
export const TENANT_CREATE_LIMITER = Symbol('TENANT_CREATE_LIMITER');
export const CURSORS = Symbol('CURSORS');
export const TEMPORAL = Symbol('TEMPORAL');
