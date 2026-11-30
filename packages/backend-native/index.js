import { createRequire } from 'node:module';

const binding = createRequire(import.meta.url)('./dist/backend.node');
export const {
  NativeModelTransport,
  loadPushVapid,
  pushEndpointDigest,
  pushDeliveryState,
  encryptPushPayload,
  serializeModelRequest,
  signWorkEnvelope,
  verifyWorkEnvelope,
  sandboxTestOutcome,
  workspaceRevision,
  workspaceLineDiff,
  workspaceFileRevision,
  workspaceTreeRevision,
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
