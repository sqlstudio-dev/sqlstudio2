import { useEffect, useId, useLayoutEffect, useRef, useState, type PointerEvent, type ReactNode } from 'react';
import { Copy, Square, X } from 'lucide-react';

interface Rect { left: number; top: number; width: number; height: number }
const edges = ['n', 'ne', 'e', 'se', 's', 'sw', 'w', 'nw'] as const;
type Handle = typeof edges[number] | 'move';
interface Drag { handle: Handle; start: Rect; x: number; y: number; pointer: number }
const storageKey = 'sqlstudio.diagnostics.size';
const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));
const viewport = (): Rect => ({ left: 0, top: 0, width: window.innerWidth, height: window.innerHeight });

function fit(rect: Rect, screen: Rect): Rect {
  const width = clamp(rect.width, 620, screen.width);
  const height = clamp(rect.height, 420, screen.height);
  return { width, height, left: clamp(rect.left, 0, screen.width - width), top: clamp(rect.top, 0, screen.height - height) };
}

function initialRect(): Rect {
  const screen = viewport();
  const width = clamp(screen.width - 80, 620, 1120);
  const height = clamp(screen.height - 80, 420, 800);
  const centered = (w: number, h: number) => ({
    width: w, height: h, left: Math.round((screen.width - w) / 2), top: Math.round((screen.height - h) / 2),
  });
  try {
    const saved = JSON.parse(localStorage.getItem(storageKey) ?? 'null');
    if (Number.isFinite(saved?.width) && Number.isFinite(saved.height) && saved.width > 0 && saved.height > 0) {
      const rect = centered(saved.width, saved.height);
      if (Number.isFinite(saved.left) && Number.isFinite(saved.top)) {
        rect.left = saved.left;
        rect.top = saved.top;
      }
      return rect;
    }
  } catch { /* Optional local preferences. */ }
  return centered(width, height);
}

function dragged({ handle, start, x, y }: Drag, event: PointerEvent, screen: Rect): Rect {
  const dx = Math.round(event.clientX - x);
  const dy = Math.round(event.clientY - y);
  if (handle === 'move') return fit({ ...start, left: start.left + dx, top: start.top + dy }, screen);

  let { left, top } = start;
  let right = left + start.width;
  let bottom = top + start.height;
  if (handle.includes('w')) left = clamp(left + dx, 0, Math.max(0, right - 620));
  if (handle.includes('e')) right = clamp(right + dx, left + 620, screen.width);
  if (handle.includes('n')) top = clamp(top + dy, 0, Math.max(0, bottom - 420));
  if (handle.includes('s')) bottom = clamp(bottom + dy, top + 420, screen.height);
  return { left, top, width: right - left, height: bottom - top };
}

export function DiagnosticsWindow({ children, footer, onClose }: {
  children: ReactNode; footer: ReactNode; onClose: () => void;
}) {
  const titleId = useId();
  const panel = useRef<HTMLDivElement>(null);
  const drag = useRef<Drag | null>(null);
  const [normal, setNormal] = useState(initialRect);
  const [screen, setScreen] = useState(viewport);
  const [maximized, maximize] = useState(false);
  const rect = maximized ? screen : fit(normal, screen);
  const toggle = () => maximize(value => !value);

  useLayoutEffect(() => {
    const previous = document.activeElement;
    const element = panel.current;
    element?.focus({ preventScroll: true });
    const resize = () => { drag.current = null; setScreen(viewport()); };
    window.addEventListener('resize', resize);
    return () => {
      window.removeEventListener('resize', resize);
      if (element?.contains(document.activeElement) && previous instanceof HTMLElement) previous.focus();
    };
  }, []);

  useEffect(() => {
    if (drag.current) return;
    try { localStorage.setItem(storageKey, JSON.stringify(normal)); } catch { /* Storage is optional. */ }
  }, [normal]);

  function begin(event: PointerEvent<HTMLElement>, handle: Handle) {
    if (maximized || event.button !== 0 || drag.current || (event.target instanceof Element && event.target.closest('button'))) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    drag.current = { handle, start: rect, x: event.clientX, y: event.clientY, pointer: event.pointerId };
    panel.current?.focus({ preventScroll: true });
  }

  function finish(event: PointerEvent) {
    if (drag.current?.pointer !== event.pointerId) return;
    drag.current = null;
    setNormal(current => ({ ...current }));
  }

  return <div ref={panel} role="dialog" aria-labelledby={titleId} tabIndex={-1}
    className={`modal-panel diagnostics${maximized ? ' maximized' : ''}`} style={rect}
    onKeyDown={event => {
      if (event.key === 'Escape' && !event.defaultPrevented) { event.stopPropagation(); onClose(); }
    }}
    onPointerMove={event => {
      if (drag.current?.pointer === event.pointerId) setNormal(dragged(drag.current, event, screen));
    }}
    onPointerUp={finish} onPointerCancel={finish} onLostPointerCapture={finish}>
    <header className="modal-header" onPointerDown={event => begin(event, 'move')}
      onDoubleClick={event => { if (!(event.target instanceof Element && event.target.closest('button'))) toggle(); }}>
      <h2 id={titleId}>Diagnostics</h2>
      <button type="button" className="icon-button" aria-label={maximized ? 'Restore' : 'Maximize'}
        title={maximized ? 'Restore' : 'Maximize'} onClick={toggle}>
        {maximized ? <Copy size={14} /> : <Square size={14} />}
      </button>
      <button type="button" className="icon-button" data-modal-close aria-label="Close dialog" title="Close" onClick={onClose}>
        <X size={16} />
      </button>
    </header>
    <div className="modal-body">{children}</div>
    <footer className="modal-footer">{footer}</footer>
    {!maximized && edges.map(edge => <span key={edge} aria-hidden="true" data-edge={edge}
      className="diag-edge" onPointerDown={event => begin(event, edge)} />)}
  </div>;
}
