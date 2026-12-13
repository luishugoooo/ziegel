import type { HighlightColor } from '@ziegel/shared';
import { type LucideIcon, X } from 'lucide-react';
import { type ReactNode, useEffect, useRef } from 'react';

export const colors = {
  amber: '#e4a629',
  ziegel: '#cc5944',
  sage: '#68935a',
  slate: '#527ea6',
};
export function Tool({
  icon: Icon,
  label,
  active,
  onClick,
  disabled,
}: {
  icon: LucideIcon;
  label: string;
  active?: boolean;
  onClick: () => void;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      className="tool"
      aria-label={label}
      title={label}
      aria-pressed={active}
      disabled={disabled}
      onClick={onClick}
    >
      <Icon size={20} strokeWidth={1.7} />
    </button>
  );
}
export function Swatches({
  color,
  choose,
}: {
  color: HighlightColor;
  choose: (color: HighlightColor) => void;
}) {
  return (
    <div className="row swatches">
      {(Object.keys(colors) as HighlightColor[]).map((c) => (
        <button
          type="button"
          aria-label={c}
          key={c}
          aria-pressed={color === c}
          onClick={() => choose(c)}
        >
          <span style={{ backgroundColor: colors[c] }} />
        </button>
      ))}
    </div>
  );
}
export function Dialog({
  title,
  close,
  children,
}: {
  title: string;
  close: () => void;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const modal = ref.current;
    if (!modal) return;
    modal.showModal();
    const field = modal.querySelector<HTMLElement>(
      'form input:not([type=hidden]):not([disabled]):not([readonly]), form textarea:not([disabled]):not([readonly])',
    );
    (field ?? modal).focus({ preventScroll: true });
    return () => modal.close();
  }, []);
  return (
    <dialog ref={ref} tabIndex={-1} onCancel={close}>
      <header>
        <strong>{title}</strong>
        <Tool label="Close" icon={X} onClick={close} />
      </header>
      {children}
    </dialog>
  );
}
export function NameDialog({
  title,
  close,
  save,
}: {
  title: string;
  close: () => void;
  save: (name: string) => void;
}) {
  return (
    <Dialog title={title} close={close}>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          const name = String(new FormData(e.currentTarget).get('name')).trim();
          if (name) {
            save(name);
            close();
          }
        }}
      >
        <input
          name="name"
          aria-label="Name"
          placeholder="Name"
          required
          maxLength={180}
        />
        <button type="submit" className="primary">
          Create
        </button>
      </form>
    </Dialog>
  );
}
