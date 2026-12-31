import { useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import { Check } from 'lucide-react';
import { ShortcutText } from './ui/ShortcutText';

export type MenuItem = { label: string; command: string; shortcut?: string; check?: boolean } | 'separator';
export interface Menu { label: string; items: MenuItem[] }
/** What a command can do right now; the menu shows it and runs it. */
export interface CommandState { enabled: boolean; checked?: boolean; run: () => void }
export type Commands = Readonly<Record<string, CommandState>>;

/** One drop-down list. Arrow keys move through its enabled items; Left and Right move to the neighbouring menus. */
function MenuList({ menu, commands, onDone, onLeft, onRight }: { menu: Menu; commands: Commands; onDone: () => void; onLeft: () => void; onRight: () => void }) {
  const list = useRef<HTMLUListElement>(null);
  useEffect(() => { list.current?.querySelector<HTMLElement>('[role^="menuitem"]:not([aria-disabled="true"])')?.focus(); }, []);
  const move = (event: ReactKeyboardEvent, delta: number) => {
    const items = [...list.current!.querySelectorAll<HTMLElement>('[role^="menuitem"]:not([aria-disabled="true"])')];
    const at = items.indexOf(document.activeElement as HTMLElement);
    items[(at + delta + items.length) % items.length]?.focus();
    event.preventDefault();
  };
  return <ul ref={list} role="menu" aria-label={menu.label} className="menu-list" onKeyDown={event => {
    if (event.key === 'ArrowDown') move(event, 1);
    else if (event.key === 'ArrowUp') move(event, -1);
    else if (event.key === 'ArrowLeft') { event.preventDefault(); onLeft(); }
    else if (event.key === 'ArrowRight') { event.preventDefault(); onRight(); }
  }}>
    {menu.items.map((item, index) => {
      if (item === 'separator') return <li key={`separator-${index}`} role="separator" className="menu-separator" />;
      const state = commands[item.command];
      const enabled = state?.enabled ?? false;
      return <li key={item.command}>
        <button type="button" role={item.check ? 'menuitemcheckbox' : 'menuitem'} aria-checked={item.check ? state?.checked === true : undefined}
          aria-disabled={!enabled} tabIndex={-1} className="menu-item" onClick={() => { if (enabled && state) { onDone(); state.run(); } }}>
          <span className="menu-check">{item.check && state?.checked && <Check size={13} aria-hidden="true" />}</span>
          <span className="menu-label">{item.label}</span>
          {item.shortcut && <kbd><ShortcutText keys={item.shortcut} /></kbd>}
        </button>
      </li>;
    })}
  </ul>;
}

/** The application menu bar. A menu opens by click, Enter, Space or Down; hovering moves between open menus. */
export function MenuBar({ menus, commands }: { menus: readonly Menu[]; commands: Commands }) {
  const [open, setOpen] = useState<number>();
  const bar = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (open === undefined) return undefined;
    const close = (event: PointerEvent) => { if (!bar.current?.contains(event.target as Node)) setOpen(undefined); };
    document.addEventListener('pointerdown', close, true);
    return () => document.removeEventListener('pointerdown', close, true);
  }, [open]);
  const top = (index: number) => bar.current?.querySelectorAll<HTMLElement>(':scope > div > [role="menuitem"]')[index];
  const wrap = (index: number) => (index + menus.length) % menus.length;
  const close = (focusIndex?: number) => {
    setOpen(undefined);
    if (focusIndex !== undefined) top(focusIndex)?.focus();
  };

  return <div ref={bar} role="menubar" aria-label="Application menu" className="menu-bar" onKeyDown={event => {
    if (event.key === 'Escape' && open !== undefined) { event.preventDefault(); close(open); }
    else if (event.key === 'Tab' && open !== undefined) setOpen(undefined);
  }}>
    {menus.map((menu, index) => <div key={menu.label} className="menu-root">
      <button type="button" role="menuitem" aria-haspopup="menu" aria-expanded={open === index} tabIndex={index === 0 ? 0 : -1}
        className={`menu-title${open === index ? ' open' : ''}`}
        onClick={() => setOpen(open === index ? undefined : index)}
        onMouseEnter={() => { if (open !== undefined) setOpen(index); }}
        onKeyDown={event => {
          if (event.key === 'ArrowDown' || event.key === 'Enter' || event.key === ' ') { event.preventDefault(); setOpen(index); }
          else if (event.key === 'ArrowRight' || event.key === 'ArrowLeft') {
            event.preventDefault();
            const next = wrap(index + (event.key === 'ArrowRight' ? 1 : -1));
            top(next)?.focus();
            if (open !== undefined) setOpen(next);
          }
        }}>{menu.label}</button>
      {open === index && <MenuList key={menu.label} menu={menu} commands={commands} onDone={() => close(index)}
        onLeft={() => setOpen(wrap(index - 1))} onRight={() => setOpen(wrap(index + 1))} />}
    </div>)}
  </div>;
}
