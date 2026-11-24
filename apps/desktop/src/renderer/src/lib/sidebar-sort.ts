export const sidebarSortOptions = {
  ascending: 'Name (A–Z)',
  descending: 'Name (Z–A)',
  recent: 'Recently updated',
} as const;

export type SidebarSort = keyof typeof sidebarSortOptions;

export function isSidebarSort(value: string | null): value is SidebarSort {
  return value !== null && Object.hasOwn(sidebarSortOptions, value);
}

const names = new Intl.Collator(undefined, {
  numeric: true,
  sensitivity: 'base',
});

export function compareSidebarEntries(
  sort: SidebarSort,
  leftName: string,
  rightName: string,
  leftUpdated?: string,
  rightUpdated?: string,
): number {
  if (sort === 'recent') {
    const dateOrder = (rightUpdated ?? '').localeCompare(leftUpdated ?? '');
    if (dateOrder) return dateOrder;
  }
  const nameOrder = names.compare(leftName, rightName);
  return sort === 'descending' ? -nameOrder : nameOrder;
}
