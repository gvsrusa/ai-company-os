import { describe, expect, it } from 'vitest';
import {
  HtmlBlocksPage,
  HtmlExcerptAttach,
  HtmlExcerptPreviewRequest,
  MATH_TAGS,
  MathNode,
  ViewerBlock,
  ViewerModel,
  WorkbenchViewerPage,
} from './index.js';

const id = () => crypto.randomUUID();
const digest = `sha256:${'a'.repeat(64)}`;

describe('workbench viewer contracts (Cowork 22e)', () => {
  it('accepts only whitelisted MathML elements and attributes', () => {
    const tree = {
      t: 'math',
      a: { display: 'block' },
      k: [
        {
          t: 'mfrac',
          k: [
            { t: 'mn', c: '1' },
            { t: 'mi', c: 'x' },
          ],
        },
      ],
    };
    expect(MathNode.safeParse(tree).success).toBe(true);
    for (const bad of [
      { t: 'script', c: 'alert(1)' },
      { t: 'mi', c: 'x', a: { href: 'javascript:alert(1)' } },
      { t: 'mi', c: 'x', a: { style: 'color:red' } },
      { t: 'mi', c: 'x', a: { width: 'url(x)' } },
      { t: 'mrow', k: [{ t: 'foreignObject' }] },
    ]) {
      expect(MathNode.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    }
    expect(MATH_TAGS).not.toContain('semantics');
  });

  it('a rendered block has a model and a text alternative; a fallback keeps its source', () => {
    const base = {
      viewer: 'mermaid',
      block: 0,
      origin: { kind: 'block', line: 3 },
      source: 'graph TD\nA-->B',
      reason: null,
      detail: null,
      fidelityLoss: [],
    };
    const node = { id: 'A', label: 'A', shape: 'rect', x: 0, y: 0, w: 40, h: 20 };
    const model = {
      kind: 'flowchart',
      direction: 'TD',
      width: 100,
      height: 100,
      nodes: [node],
      edges: [
        {
          from: 'A',
          to: 'A',
          label: null,
          style: 'solid',
          arrow: true,
          points: [
            [0, 0],
            [1, 1],
          ],
          labelAt: null,
        },
      ],
    };
    expect(ViewerModel.safeParse(model).success).toBe(true);
    expect(
      ViewerBlock.safeParse({ ...base, state: 'rendered', model, alt: 'Flowchart: A' }).success,
    ).toBe(true);
    expect(ViewerBlock.safeParse({ ...base, state: 'rendered', model, alt: null }).success).toBe(
      false,
    );
    expect(
      ViewerBlock.safeParse({
        ...base,
        state: 'fallback',
        reason: 'diagram_type_not_qualified',
        model: null,
        alt: null,
      }).success,
    ).toBe(true);
    expect(ViewerModel.safeParse({ ...model, nodes: [{ ...node, onclick: 'x()' }] }).success).toBe(
      false,
    );
  });

  it('an HTML page carries numbered text blocks, never a viewer block', () => {
    const html = {
      first: 0,
      total: 1,
      blocks: [{ index: 0, tag: 'p', text: 'x', truncated: false }],
    };
    expect(HtmlBlocksPage.safeParse(html).success).toBe(true);
    const page = { derivativeId: id(), page: 0, sha256: digest, truncated: false };
    expect(
      WorkbenchViewerPage.safeParse({ ...page, profile: 'html-excerpt-v1', html, block: null })
        .success,
    ).toBe(true);
    expect(
      WorkbenchViewerPage.safeParse({ ...page, profile: 'math-v1', html, block: null }).success,
    ).toBe(false);
  });

  it('the client sends a range and a destination, never text or HTML', () => {
    const destination = { kind: 'session', sessionId: id() };
    expect(
      HtmlExcerptPreviewRequest.safeParse({ range: { start: 2, end: 4 }, destination }).success,
    ).toBe(true);
    for (const bad of [
      { range: { start: 4, end: 2 }, destination },
      { range: { start: 0, end: 50 }, destination },
      { range: { start: 0, end: 1 }, destination, excerpt: 'my text' },
      { range: { start: 0, end: 1 }, destination: { ...destination, tenantId: id() } },
    ]) {
      expect(HtmlExcerptPreviewRequest.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    }
    const attach = {
      clientRequestId: id(),
      taskId: id(),
      selection: { position: 0, criterion: 'Totals match', taskVersion: 2, evidenceId: id() },
      range: { start: 0, end: 0 },
      recipientRevision: 0,
      expiresAt: new Date().toISOString(),
      disclosureDigest: digest,
    };
    expect(HtmlExcerptAttach.safeParse(attach).success).toBe(true);
    expect(HtmlExcerptAttach.safeParse({ ...attach, html: '<p>x</p>' }).success).toBe(false);
    expect(
      HtmlExcerptAttach.safeParse({
        ...attach,
        selection: { ...attach.selection, companyId: id() },
      }).success,
    ).toBe(false);
  });
});
