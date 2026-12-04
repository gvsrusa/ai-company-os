/** Slice a list into pages; `page` is clamped so a shrinking list never shows an empty page. */
export function pageOf<T>(items: T[], page: number, size: number) {
  const pages = Math.max(1, Math.ceil(items.length / size));
  const current = Math.min(Math.max(page, 1), pages);
  const start = (current - 1) * size;
  return { pages, current, start, items: items.slice(start, start + size) };
}
