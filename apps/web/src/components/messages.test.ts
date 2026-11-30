import { describe, expect, it } from 'vitest';
import {
  REQUIRED_MESSAGE,
  plainMessage,
  requiredMessage,
  textareaMessage,
  runFailureText,
} from './messages';

describe('plain-language field errors', () => {
  it('turns raw schema wording into instructions', () => {
    expect(plainMessage('Too small: expected string to have >=1 characters')).toBe(
      REQUIRED_MESSAGE,
    );
    expect(plainMessage('Too big: expected string to have <=300 characters')).toBe(
      'Use at most 300 characters.',
    );
    expect(
      plainMessage(
        'must be 3-63 chars: lowercase letters, digits, hyphen; not starting with hyphen',
      ),
    ).toBe('Use 3 to 63 lowercase letters, numbers or hyphens, not starting with a hyphen.');
    expect(plainMessage('Invalid input: expected string, received number')).toBe(
      'Enter a valid value.',
    );
  });

  it('rewrites URL rules and list minimums people can act on', () => {
    expect(plainMessage('must be an http(s) URL without credentials, query or fragment')).toBe(
      'Enter an https address without a username, password, query or #fragment.',
    );
    expect(plainMessage('must be https://github.com/<owner>/<repository> or file:///<path>')).toBe(
      'Enter a GitHub address like https://github.com/acme/commerce-api.',
    );
    const empty = plainMessage('Too small: expected array to have >=1 items');
    expect(empty).toBe('Choose or add at least one.');
    expect(textareaMessage(empty)).toBe('Add at least one line.');
    expect(textareaMessage('Use at most 3 characters.')).toBe('Use at most 3 characters.');
  });

  it('leaves messages it does not know unchanged', () => {
    expect(plainMessage('not valid JSON')).toBe('not valid JSON');
  });

  it('names the missing field', () => {
    expect(requiredMessage('Title')).toBe('Enter a title.');
    expect(requiredMessage('Organization name')).toBe('Enter an organization name.');
    expect(requiredMessage('URL name')).toBe('Enter a URL name.');
  });
});

describe('runFailureText', () => {
  it('turns model errors into plain words', () => {
    expect(runFailureText('ModelError: model endpoint unreachable: TypeError')).toBe(
      'The model endpoint could not be reached.',
    );
    expect(runFailureText('ModelError: model endpoint returned 503')).toBe(
      'The model endpoint answered with HTTP 503.',
    );
    expect(runFailureText('budget exhausted')).toBe('Budget exhausted');
    expect(
      runFailureText(
        'incomplete_model_answer: the model stopped at its output limit (finish reason "length") before finishing its answer; nothing was published',
      ),
    ).toBe(
      'The model’s answer was incomplete: the model stopped at its output limit (finish reason "length") before finishing its answer; nothing was published.',
    );
  });
  it('explains an ambiguous tool batch with its call positions (ADR-0184)', () => {
    expect(
      runFailureText(
        "ambiguous_tool_batch: the model's answer gave more than one of its 3 tool calls the same call ID (calls 1 and 3), so their results could not be told apart; none of its tool calls ran and nothing was published",
      ),
    ).toBe(
      'The model gave more than one tool call in one answer the same call ID (calls 1 and 3), so their results could not be told apart. None of its tool calls ran and nothing was published.',
    );
  });
  it('explains a provider content-filter stop (ADR-0113)', () => {
    expect(
      runFailureText(
        'content_filtered: the model provider stopped the answer with its content filter (finish reason "content_filter"); none of its tool calls ran and nothing was published',
      ),
    ).toBe(
      'The model provider’s content filter stopped the answer (finish reason "content_filter"). None of its tool calls ran and nothing was published.',
    );
    expect(
      runFailureText(
        'content_filtered: the model provider stopped the answer with its content filter (finish reason "content_filter"); nothing was published',
      ),
    ).toBe(
      'The model provider’s content filter stopped the answer (finish reason "content_filter"). Nothing was published.',
    );
  });
  it('explains a token limit crossed by an answer and a stale queued employee (ADR-0102)', () => {
    expect(
      runFailureText(
        "token_limit_exceeded: the model's answer brought the run to 12345 tokens, over its limit of 10000; none of its tool calls ran and nothing was published",
      ),
    ).toBe(
      'The model’s answer brought the run to 12,345 tokens, over its limit of 10,000. None of its tool calls ran and nothing was published.',
    );
    expect(
      runFailureText(
        'InstructionsChanged: instructions_changed: the AI employee was edited (now version 4) after this run was queued with version 3 (sha256:0123456789ab…)',
      ),
    ).toMatch(/^The AI employee was edited after this run was queued/);
  });

  it('explains a publication conflict (ADR-0122)', () => {
    expect(
      runFailureText(
        'PublicationConflict: publication_conflict: the pull request for the run branch targets another branch than the destination; nothing was recorded as published. The branch and pull request are shown with the run.',
      ),
    ).toBe(
      'Publishing stopped: the pull request for the run branch targets another branch than the destination. Nothing was recorded as published and nothing was overwritten; the branch and pull request found are shown on this page.',
    );
  });

  it('explains a repeated refusal and an oversized private model step (ADR-0137)', () => {
    expect(
      runFailureText(
        'repeated_tool_refusal: the agent repeated the same refused workspace_write call after one correction (path_refused: path .git/x is not allowed); refused at events #12, #20, #28. Nothing was published.',
      ),
    ).toMatch(/^The agent kept repeating the same workspace_write call .* Nothing was published\./);
    expect(
      runFailureText(
        'model_job_too_large: the smallest conversation this model step can send (the instructions, the run brief, any repair request and the latest turn) makes the private worker job 1300000 bytes, more than its limit of 1048576 bytes; nothing was sent to the model',
      ),
    ).toBe(
      'The smallest conversation the next model step could send was 1,300,000 bytes as a private worker job, over its limit of 1,048,576 bytes. Nothing was sent to the model and nothing was charged for that step.',
    );
  });

  it('explains an oversized hosted model step (ADR-0147)', () => {
    expect(
      runFailureText(
        'model_input_too_large: the smallest conversation this model step can send (the instructions, the run brief, any repair request and the latest turn) makes the model request 600000 bytes, more than its limit of 524288 bytes; nothing was sent to the model',
      ),
    ).toBe(
      'The smallest conversation the next model step could send was 600,000 bytes, over the platform’s model request limit of 524,288 bytes. Nothing was sent to the model and nothing was charged for that step.',
    );
  });
});
