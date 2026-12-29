import { type ClassValue, clsx } from 'clsx';
import { twMerge } from 'tailwind-merge';

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}

export const menuSurface =
  'ziegel-pop-in z-50 min-w-44 rounded-md border bg-popover p-1 text-popover-foreground shadow-popover';
export const menuItem =
  'flex h-7 shrink-0 cursor-default items-center gap-2 rounded-sm px-2 text-sm outline-none data-highlighted:bg-accent data-disabled:opacity-50';
