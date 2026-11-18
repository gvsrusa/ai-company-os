/**
 * Provider-neutral external work tracker (PRD WORK-003, INT-006, INT-008; ADR-0042). The
 * platform syncs a task with one tracker item through this interface; GitHub Issues is the
 * implementation today. Jira, Linear and other trackers are added as further implementations
 * when a system and credentials are available; no adapter is faked until then.
 *
 * Item titles, bodies and labels are untrusted text from the tracker.
 */
export type TrackerItemState = 'open' | 'closed';

export interface TrackerItem {
  /** Tracker-scoped number (GitHub issue number). */
  number: number;
  url: string;
  title: string;
  body: string;
  state: TrackerItemState;
  labels: string[];
  /** ISO timestamp of the item's last change. */
  updatedAt: string;
}

export interface TrackerItemWrite {
  title: string;
  body: string;
  state: TrackerItemState;
  /** Why it closed: `completed` (accepted work) or `not_planned` (cancelled). */
  stateReason: 'completed' | 'not_planned' | null;
  labels: string[];
}

/** Where items live: a repository for GitHub Issues (a project key for Jira, a team for Linear). */
export interface TrackerContainer {
  owner: string;
  name: string;
}

export interface TrackerService {
  readonly provider: string;
  getItem(where: TrackerContainer, number: number): Promise<TrackerItem>;
  createItem(
    where: TrackerContainer,
    item: Pick<TrackerItemWrite, 'title' | 'body' | 'labels'>,
  ): Promise<TrackerItem>;
  updateItem(where: TrackerContainer, number: number, item: TrackerItemWrite): Promise<TrackerItem>;
}
