export interface SelectablePaletteItem {
  value: string;
  disabled?: boolean;
}

export function firstEnabledPaletteIndex(
  items: readonly SelectablePaletteItem[],
): number {
  return items.findIndex((item) => !item.disabled);
}

export function resolvePaletteSelection(
  items: readonly SelectablePaletteItem[],
  currentValue: string,
  options: { searchChanged: boolean; userNavigated: boolean },
): string {
  const firstIndex = firstEnabledPaletteIndex(items);
  const firstEnabled = firstIndex >= 0 ? items[firstIndex].value : '';
  if (options.searchChanged || !options.userNavigated || !currentValue) {
    return firstEnabled;
  }
  const stillSelectable = items.some(
    (item) => item.value === currentValue && !item.disabled,
  );
  return stillSelectable ? currentValue : firstEnabled;
}
