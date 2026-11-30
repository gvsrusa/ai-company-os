/**
 * Plain-language field errors (docs/design/project-workspace.md §6). The API reports validation
 * failures with the schema library's own wording ("Too small: expected string to have >=1
 * characters"); people should read what to do instead. Shared by server actions and client fields,
 * so this module has no 'use client' / server-only imports.
 */

/** Marker for "nothing entered"; fields replace it with "Enter a <label>." */
export const REQUIRED_MESSAGE = 'This field is required.';

/** An empty list: right for checkboxes; a textarea (one item per line) says so instead. */
export const AT_LEAST_ONE = 'Choose or add at least one.';

/** A list-field message as it reads under a textarea, where each line is one item. */
export const textareaMessage = (message: string) =>
  message === AT_LEAST_ONE ? 'Add at least one line.' : message;

const RULES: [RegExp, (m: RegExpMatchArray) => string][] = [
  [/^Too small: expected string to have >=1 characters?$/, () => REQUIRED_MESSAGE],
  [/^Invalid input: expected \w+, received undefined$/, () => REQUIRED_MESSAGE],
  [
    /^Too small: expected string to have >=(\d+) characters?$/,
    (m) => `Use at least ${m[1]} characters.`,
  ],
  [
    /^Too big: expected string to have <=(\d+) characters?$/,
    (m) => `Use at most ${m[1]} characters.`,
  ],
  [/^Too small: expected number to be >=(\S+)$/, (m) => `Enter a number of at least ${m[1]}.`],
  [/^Too big: expected number to be <=(\S+)$/, (m) => `Enter a number of at most ${m[1]}.`],
  [/^Invalid (option|UUID|uuid)\b/, () => 'Choose one of the options.'],
  [
    /^must be 3-63 chars: lowercase letters, digits, hyphen; not starting with hyphen$/,
    () => 'Use 3 to 63 lowercase letters, numbers or hyphens, not starting with a hyphen.',
  ],
  [/^Too small: expected array to have >=1 items?$/, () => AT_LEAST_ONE],
  [/^Too small: expected array to have >=(\d+) items?$/, (m) => `Choose or add at least ${m[1]}.`],
  [
    /^must be an http\(s\) URL without credentials, query or fragment$/,
    () => 'Enter an https address without a username, password, query or #fragment.',
  ],
  [
    /^must be https:\/\/github\.com\/<owner>\/<repository> or file:\/\/\/<path>$/,
    () => 'Enter a GitHub address like https://github.com/acme/commerce-api.',
  ],
  [
    /^must be (\d+)-(\d+) chars: lowercase\b.*$/,
    (m) => `Use ${m[1]} to ${m[2]} lowercase letters, numbers or hyphens.`,
  ],
  [/^Invalid input\b/, () => 'Enter a valid value.'],
];

/** The API's validation message in words a person can act on; unknown messages pass through. */
export function plainMessage(message: string): string {
  for (const [re, to] of RULES) {
    const m = message.match(re);
    if (m) return to(m);
  }
  return message;
}

/** "Enter a title." / "Enter an organization name." / "Enter a URL name." */
export function requiredMessage(label: string): string {
  const acronym = /^[A-Z]{2}/.test(label);
  const noun = acronym ? label : label.charAt(0).toLowerCase() + label.slice(1);
  // Mass nouns and phrases ("Content", "Who it is for") take no article: name the field instead.
  if (UNCOUNTABLE.test(noun)) return `Fill in “${label}”.`;
  return `Enter ${/^[aeiou]/i.test(noun) && !acronym ? 'an' : 'a'} ${noun}.`;
}
const UNCOUNTABLE =
  /^(content|instructions|evidence|information|guidance|who|what|why|when|where|how)\b/i;

/** A run's stop reason in plain words; the raw text stays on the run page's technical details. */
export function runFailureText(reason: string): string {
  const r = reason.replace(/^[A-Za-z]*Error:\s*/, '').trim();
  if (/^model endpoint unreachable/.test(r)) return 'The model endpoint could not be reached.';
  const status = /^model endpoint returned (\d{3})$/.exec(r)?.[1];
  if (status) return `The model endpoint answered with HTTP ${status}.`;
  if (/^model endpoint returned (a malformed response|no choice)/.test(r))
    return 'The model endpoint sent a response the run could not use.';
  // ADR-0097: an answer cut off at the output limit, or with neither text nor a tool call.
  const incomplete = /^incomplete_model_answer: (.+)$/.exec(r)?.[1];
  if (incomplete) return `The model’s answer was incomplete: ${incomplete.replace(/\.$/, '')}.`;
  // ADR-0113: the provider stopped the answer with its content filter.
  if (/^content_filtered: /.test(r))
    return /none of its tool calls ran/.test(r)
      ? 'The model provider’s content filter stopped the answer (finish reason "content_filter"). None of its tool calls ran and nothing was published.'
      : 'The model provider’s content filter stopped the answer (finish reason "content_filter"). Nothing was published.';
  // ADR-0184: tool calls of one answer sharing a call ID; the positions are the platform's.
  const ambiguous = /^ambiguous_tool_batch: .*?the same call ID \(([^()]+)\)/.exec(r)?.[1];
  if (ambiguous)
    return `The model gave more than one tool call in one answer the same call ID (${ambiguous}), so their results could not be told apart. None of its tool calls ran and nothing was published.`;
  // ADR-0102: an answer over the token limit, and a queued run whose employee changed.
  const overLimit =
    /^token_limit_exceeded: the model's answer brought the run to (\d+) tokens, over its limit of (\d+)/.exec(
      r,
    );
  if (overLimit)
    return `The model’s answer brought the run to ${Number(overLimit[1]).toLocaleString('en')} tokens, over its limit of ${Number(overLimit[2]).toLocaleString('en')}. None of its tool calls ran and nothing was published.`;
  // ADR-0122: a retried publication found other code on the run branch or pull request.
  const conflict =
    /^(?:PublicationConflict: )?publication_conflict: (.+?); nothing was recorded/.exec(r)?.[1];
  if (conflict)
    return `Publishing stopped: ${conflict}. Nothing was recorded as published and nothing was overwritten; the branch and pull request found are shown on this page.`;
  // ADR-0137: a refused workspace call repeated after one correction ended the run.
  const repeated =
    /^repeated_tool_refusal: the agent repeated the same refused (\S+) call after one correction/.exec(
      r,
    );
  if (repeated)
    return `The agent kept repeating the same ${repeated[1]} call that the platform refused, even after being told once that it could not succeed, so the run was stopped. Nothing was published. The refused calls are listed below; change the task or the instructions, then retry.`;
  // ADR-0137: the smallest conversation of a private model step could not fit one job.
  const tooLarge =
    /^model_job_too_large: .*?job (\d+) bytes, more than its limit of (\d+) bytes/.exec(r);
  if (tooLarge)
    return `The smallest conversation the next model step could send was ${Number(tooLarge[1]).toLocaleString('en')} bytes as a private worker job, over its limit of ${Number(tooLarge[2]).toLocaleString('en')} bytes. Nothing was sent to the model and nothing was charged for that step.`;
  // ADR-0147: the smallest conversation of a hosted model step could not fit one request.
  const inputTooLarge =
    /^model_input_too_large: .*?model request (\d+) bytes, more than its limit of (\d+) bytes/.exec(
      r,
    );
  if (inputTooLarge)
    return `The smallest conversation the next model step could send was ${Number(inputTooLarge[1]).toLocaleString('en')} bytes, over the platform’s model request limit of ${Number(inputTooLarge[2]).toLocaleString('en')} bytes. Nothing was sent to the model and nothing was charged for that step.`;
  if (/^(?:InstructionsChanged: )?instructions_changed: /.test(r))
    return 'The AI employee was edited after this run was queued, and the run kept no copy of the instructions it was authorized with. Nothing was sent to a model. Start a new run to use the current instructions.';
  return r ? r.charAt(0).toUpperCase() + r.slice(1) : reason;
}
