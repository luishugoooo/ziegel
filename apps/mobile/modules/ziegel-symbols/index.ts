import { requireNativeView } from 'expo';
import type { ComponentType } from 'react';
import type { ViewProps } from 'react-native';

export interface ZiegelSymbolProps extends ViewProps {
  name: string;
  size?: number;
  weight?: 'light' | 'regular' | 'medium' | 'semibold' | 'bold';
  tintColor?: string;
}

let cached: ComponentType<ZiegelSymbolProps> | null | undefined;

export function getZiegelSymbolView(): ComponentType<ZiegelSymbolProps> | null {
  if (cached !== undefined) return cached;
  try {
    cached = requireNativeView<ZiegelSymbolProps>('ZiegelSymbols');
  } catch {
    cached = null;
  }
  return cached ?? null;
}
