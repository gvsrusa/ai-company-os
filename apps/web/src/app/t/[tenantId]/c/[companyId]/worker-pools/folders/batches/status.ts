import type { FileBatchCheck, FileBatchReceiptStatus, FileBatchStatus } from '@aicos/contracts';

/** ADR-0226: batch states as StatusBadge props (word plus glyph; never colour alone). */
export const BATCH_STATUS: Record<FileBatchStatus, { status: string; text: string }> = {
  staging: { status: 'running', text: 'Staging' },
  staged: { status: 'in_review', text: 'Ready for review' },
  stage_failed: { status: 'failed', text: 'Staging failed' },
  publishing: { status: 'running', text: 'Publishing' },
  reconciling: { status: 'running', text: 'Reconciling' },
  published: { status: 'succeeded', text: 'Published' },
  partial: { status: 'blocked', text: 'Partly published' },
  reconciliation_required: { status: 'failed', text: 'Needs reconciliation' },
  discarded: { status: 'revoked', text: 'Discarded' },
};

export const CHECK: Record<FileBatchCheck, { status: string; text: string }> = {
  ready: { status: 'approved', text: 'Ready' },
  overwrite: { status: 'pending', text: 'Overwrites a file' },
  delete: { status: 'pending', text: 'Deletes a file' },
  collision: { status: 'failed', text: 'Collision' },
  source_missing: { status: 'failed', text: 'Source missing' },
  refused: { status: 'failed', text: 'Refused' },
  unsupported: { status: 'failed', text: 'Unsupported' },
};

export const RECEIPT: Record<FileBatchReceiptStatus, { status: string; text: string }> = {
  pending: { status: 'pending', text: 'Not reported' },
  applied: { status: 'succeeded', text: 'Applied' },
  untouched: { status: 'revoked', text: 'Untouched' },
  changed_source: { status: 'failed', text: 'Source changed' },
  changed_destination: { status: 'failed', text: 'Destination changed' },
  refused: { status: 'failed', text: 'Refused' },
  needs_inspection: { status: 'failed', text: 'Needs inspection' },
};

export const PUBLISHABLE = new Set<FileBatchCheck>(['ready', 'overwrite', 'delete']);
