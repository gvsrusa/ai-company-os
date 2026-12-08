/** The tools an AI employee can be granted, in people's words (AI employees page, map inspector). */
export const TOOLS = [
  { value: 'catalog_search', label: 'Search the catalog (read-only)' },
  {
    value: 'knowledge_search',
    label: 'Search company knowledge (read-only, never restricted items)',
  },
  { value: 'task_details', label: 'Read its task (read-only)' },
  { value: 'workspace_list', label: 'List repository files (sandboxed copy)' },
  { value: 'workspace_read', label: 'Read repository files (sandboxed copy)' },
  {
    value: 'workspace_write',
    label: 'Edit repository files (sandboxed copy, published as a pull request)',
  },
  { value: 'run_tests', label: 'Run tests in the isolated sandbox' },
  { value: 'submit_design_concept', label: 'Submit design concepts for review' },
  {
    value: 'request_pull_request_merge',
    label: 'Ask people to approve a pull request merge (never merges itself)',
  },
  {
    value: 'web_search',
    label: 'Search the web through an approved search connection (read-only; also grant it)',
  },
];
