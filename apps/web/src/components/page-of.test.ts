import { expect, test } from 'vitest';
import { pageOf } from './page-of';

test('pageOf slices and clamps', () => {
  const items = Array.from({ length: 45 }, (_, i) => i);
  expect(pageOf(items, 1, 20)).toMatchObject({ pages: 3, current: 1, start: 0 });
  expect(pageOf(items, 3, 20).items).toEqual([40, 41, 42, 43, 44]);
  // A page past the end (the list shrank under a filter) shows the last page.
  expect(pageOf(items.slice(0, 5), 3, 20)).toMatchObject({ current: 1, items: [0, 1, 2, 3, 4] });
  expect(pageOf([], 2, 20)).toMatchObject({ pages: 1, current: 1, items: [] });
});
