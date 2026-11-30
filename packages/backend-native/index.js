import { createRequire } from 'node:module';

const binding = createRequire(import.meta.url)('./dist/backend.node');
export const {
  signWorkEnvelope,
  verifyWorkEnvelope,
  sandboxTestOutcome,
  workspaceRevision,
  workspaceFileRevision,
  editWorkspaceText,
  NativeHttpMetrics,
  escapeMetricLabel,
  renderMetricGauges,
  NativeRateLimiter,
  NativeCursorCodec,
  can,
  openVault,
  sealVault,
  rewrapVault,
  stopReportOperation,
} = binding;
