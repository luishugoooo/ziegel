import type { TableAlign } from './note-table-model';

const SVG_NS = 'http://www.w3.org/2000/svg';

export function svgIcon(paths: readonly string[], size = 14): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('width', String(size));
  svg.setAttribute('height', String(size));
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.75');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  for (const d of paths) {
    const path = document.createElementNS(SVG_NS, 'path');
    path.setAttribute('d', d);
    svg.append(path);
  }
  return svg;
}

export const ICONS = {
  dotsHorizontal: ['M5 12h.01', 'M12 12h.01', 'M19 12h.01'],
  dotsVertical: ['M12 5h.01', 'M12 12h.01', 'M12 19h.01'],
  plus: ['M5 12h14', 'M12 5v14'],
  alignLeft: ['M21 6H3', 'M15 12H3', 'M17 18H3'],
  alignCenter: ['M21 6H3', 'M17 12H7', 'M19 18H5'],
  alignRight: ['M21 6H3', 'M21 12H9', 'M21 18H7'],
  arrowUp: ['M12 19V5', 'm5 12 7-7 7 7'],
  arrowDown: ['M12 5v14', 'm19 12-7 7-7-7'],
  arrowLeft: ['M19 12H5', 'm12 19-7-7 7-7'],
  arrowRight: ['M5 12h14', 'm12 5 7 7-7 7'],
  trash: [
    'M3 6h18',
    'M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6',
    'M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2',
  ],
} as const;

export interface TableMenuAction {
  kind: 'item' | 'separator' | 'align';
  label?: string;
  icon?: readonly string[];
  danger?: boolean;
  disabled?: boolean;
  align?: TableAlign;
  onAlign?: (align: TableAlign) => void;
  run?: () => void;
}

export function renderTableMenu(
  items: readonly TableMenuAction[],
  anchor: { x: number; y: number },
  closeMenu: () => void,
) {
  const menuDom = document.createElement('div');
  menuDom.className = 'note-table-menu ziegel-pop-in';
  menuDom.setAttribute('role', 'menu');
  menuDom.addEventListener('mousedown', (event) => {
    event.preventDefault();
    event.stopPropagation();
  });

  for (const item of items) {
    if (item.kind === 'separator') {
      const sep = document.createElement('div');
      sep.className = 'note-table-menu-sep';
      menuDom.append(sep);
      continue;
    }
    if (item.kind === 'align') {
      const bar = document.createElement('div');
      bar.className = 'note-table-align-row';
      const choices: {
        value: Exclude<TableAlign, null>;
        label: string;
        icon: readonly string[];
      }[] = [
        { value: 'left', label: 'Align left', icon: ICONS.alignLeft },
        { value: 'center', label: 'Align center', icon: ICONS.alignCenter },
        { value: 'right', label: 'Align right', icon: ICONS.alignRight },
      ];
      for (const choice of choices) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'note-table-align-btn';
        const isActive =
          item.align === choice.value ||
          (choice.value === 'left' && item.align === null);
        if (isActive) btn.dataset.active = 'true';
        btn.setAttribute('aria-label', choice.label);
        btn.setAttribute('role', 'menuitemradio');
        btn.setAttribute('aria-checked', String(isActive));
        btn.title = choice.label;
        btn.append(svgIcon(choice.icon, 14));
        btn.addEventListener('click', (event) => {
          event.preventDefault();
          event.stopPropagation();
          const nextAlign: TableAlign =
            item.align === choice.value ? null : choice.value;
          closeMenu();
          item.onAlign?.(nextAlign);
        });
        bar.append(btn);
      }
      menuDom.append(bar);
      continue;
    }

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.setAttribute('role', 'menuitem');
    btn.className = item.danger
      ? 'note-table-menu-item is-danger'
      : 'note-table-menu-item';
    if (item.disabled) btn.disabled = true;
    if (item.icon) btn.append(svgIcon(item.icon, 14));
    const label = document.createElement('span');
    label.textContent = item.label ?? '';
    btn.append(label);
    btn.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      if (item.disabled) return;
      closeMenu();
      item.run?.();
    });
    menuDom.append(btn);
  }

  document.body.append(menuDom);
  const rect = menuDom.getBoundingClientRect();
  const margin = 8;
  const left = Math.max(
    margin,
    Math.min(window.innerWidth - rect.width - margin, anchor.x),
  );
  const top = Math.max(
    margin,
    Math.min(window.innerHeight - rect.height - margin, anchor.y),
  );
  menuDom.style.left = `${left}px`;
  menuDom.style.top = `${top}px`;

  return menuDom;
}
