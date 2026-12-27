interface Span { left: number; right: number }

/** How far a row must scroll sideways to show an item; negative is left. */
export function scrollToShow(row: Span, item: Span): number {
  if (item.left <= row.left && item.right >= row.right) return 0;
  if (item.left < row.left) return item.left - row.left;
  if (item.right > row.right) return item.right - row.right;
  return 0;
}

/** Keep the matching item in view as the row or its items change size. Returns the cleanup. */
export function keepInView(row: HTMLElement, selector: string): () => void {
  const show = (): void => {
    const item = row.querySelector(selector);
    if (item) row.scrollBy({ left: scrollToShow(row.getBoundingClientRect(), item.getBoundingClientRect()) });
  };
  show();
  const ro = new ResizeObserver(show);
  ro.observe(row);
  for (const item of row.children) ro.observe(item);
  return () => ro.disconnect();
}
