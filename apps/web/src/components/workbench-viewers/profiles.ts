import type { WorkbenchViewerProfile } from '@aicos/contracts';

/** The viewers a source can be read with, from its path (run-file write) or type (artifact). */
export function profilesFor(
  path: string | null | undefined,
  mime: string | null | undefined,
): WorkbenchViewerProfile[] {
  if (mime?.startsWith('text/html')) return ['html-excerpt-v1'];
  const ext = path?.toLowerCase().match(/\.([a-z0-9]+)$/)?.[1];
  switch (ext) {
    case 'math':
    case 'tex':
    case 'latex':
      return ['math-v1'];
    case 'mmd':
    case 'mermaid':
      return ['mermaid-v1'];
    case 'wavedrom':
    case 'wavejson':
    case 'json':
      return ['wavedrom-v1'];
    case 'md':
    case 'markdown':
      return ['math-v1', 'mermaid-v1', 'wavedrom-v1'];
    default:
      return [];
  }
}

export const PROFILE_NAME: Record<WorkbenchViewerProfile, string> = {
  'math-v1': 'Math',
  'mermaid-v1': 'Mermaid diagram',
  'wavedrom-v1': 'WaveDrom timing',
  'html-excerpt-v1': 'HTML text',
};

/** Why a source or block is shown as source, in words. */
export const REASON: Record<string, string> = {
  not_viewer_source: 'This file is not one this viewer reads.',
  no_viewer_content: 'There is nothing for this viewer in the file.',
  not_html: 'Only HTML evidence can be excerpted.',
  invalid_syntax: 'The source has a syntax error.',
  invalid_wavejson: 'The source is not valid WaveJSON.',
  unsupported_command: 'The source uses a command this viewer does not draw.',
  unsupported_syntax: 'The source uses syntax this viewer does not draw.',
  command_not_qualified:
    'The source uses a command that could reach outside the document, so it is not drawn.',
  diagram_type_not_qualified: 'This diagram type is not qualified for drawing yet.',
  exceeds_limits: 'The source is larger than this viewer draws.',
  type_mismatch: 'The bytes do not match their declared type.',
  invalid_encoding: 'The bytes are not valid UTF-8 text.',
  renderer_retired: 'This viewer build was retired. Nothing from it is shown.',
  access_lost: 'You may no longer read this evidence.',
  external_source: 'The evidence is outside the platform; nothing remote is fetched.',
};

export const reasonText = (reason: string | null, detail?: string | null) =>
  `${(reason && REASON[reason]) ?? 'This could not be drawn.'}${detail ? ` (${detail})` : ''}`;
