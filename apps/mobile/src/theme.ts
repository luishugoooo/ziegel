import type { HighlightColor } from '@ziegel/shared';
import { useColorScheme } from 'react-native';

export interface ZiegelTheme {
  dark: boolean;
  background: string;
  sidebar: string;
  card: string;
  popover: string;
  foreground: string;
  mutedForeground: string;
  primary: string;
  primaryForeground: string;
  link: string;
  accent: string;
  border: string;
  input: string;
  destructive: string;
  destructiveForeground: string;
  overlay: string;
  highlights: Record<HighlightColor, string>;
}

export const lightTheme: ZiegelTheme = {
  dark: false,
  background: '#fbf9f5',
  sidebar: '#f5f0e9',
  card: '#fdfbf8',
  popover: '#fefdfb',
  foreground: '#251c16',
  mutedForeground: '#70655d',
  primary: '#a74430',
  primaryForeground: '#fbf9f5',
  link: '#96412f',
  accent: '#ece4d9',
  border: '#dfd7cc',
  input: '#d8cfc3',
  destructive: '#c03728',
  destructiveForeground: '#fbf9f5',
  overlay: 'rgba(20, 15, 11, 0.28)',
  highlights: {
    amber: '#e4a736',
    ziegel: '#cc5d46',
    sage: '#7aa56d',
    slate: '#688eb7',
  },
};

export const darkTheme: ZiegelTheme = {
  dark: true,
  background: '#1c1612',
  sidebar: '#15100d',
  card: '#241d18',
  popover: '#29211c',
  foreground: '#e7e0d6',
  mutedForeground: '#a69d92',
  primary: '#d87b66',
  primaryForeground: '#1c1612',
  link: '#df947d',
  accent: '#302721',
  border: '#362d27',
  input: '#433831',
  destructive: '#e06354',
  destructiveForeground: '#1c1612',
  overlay: 'rgba(0, 0, 0, 0.54)',
  highlights: {
    amber: '#ebb853',
    ziegel: '#de7863',
    sage: '#95bd89',
    slate: '#8ab1d6',
  },
};

export function useTheme(): ZiegelTheme {
  return useColorScheme() === 'dark' ? darkTheme : lightTheme;
}
