import { readFileSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { expect, it } from 'vitest';

const src = fileURLToPath(new URL('../../', import.meta.url));

it('uses full-page navigation for /auth/ routes so Next.js cannot prefetch Keycloak', () => {
  const violations: string[] = [];
  for (const entry of readdirSync(src, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || !/\.tsx?$/.test(entry.name)) continue;
    const path = join(entry.parentPath, entry.name);
    const source = readFileSync(path, 'utf8');
    if (!source.includes('Link')) continue;
    const file = ts.createSourceFile(path, source, ts.ScriptTarget.Latest);

    function visit(node: ts.Node): void {
      if (
        (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) &&
        ts.isIdentifier(node.tagName) &&
        node.tagName.text === 'Link'
      ) {
        for (const prop of node.attributes.properties) {
          if (!ts.isJsxAttribute(prop) || prop.name.getText(file) !== 'href') continue;
          const value = prop.initializer;
          const href = value && ts.isJsxExpression(value) ? value.expression : value;
          if (href && ts.isStringLiteralLike(href) && href.text.startsWith('/auth/')) {
            const { line } = file.getLineAndCharacterOfPosition(prop.getStart(file));
            violations.push(`${relative(src, path)}:${line + 1} links to ${href.text}`);
          }
        }
      }
      ts.forEachChild(node, visit);
    }

    visit(file);
  }
  expect(violations).toEqual([]);
});
