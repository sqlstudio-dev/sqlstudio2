import { useRef } from 'react';

/** A column edge in a header: drag, or focus it and use the arrow keys, to change the column's width. */
export function ColumnResizer({ label, width, onResize, max = 600, onReset }: {
  label: string; width: number; onResize: (width: number) => void; max?: number; onReset?: () => void;
}) {
  const start = useRef<{ x: number; width: number } | null>(null);
  return <span className="column-resizer" role="separator" aria-orientation="vertical" aria-label={`Resize ${label}`} tabIndex={0}
    aria-valuenow={width} aria-valuemin={60} aria-valuemax={max}
    title={onReset ? 'Drag to resize · Double-click to reset' : undefined}
    onDoubleClick={onReset}
    onLostPointerCapture={() => { start.current = null; }}
    onPointerDown={(event) => { if (event.button !== 0) return; event.preventDefault(); start.current = { x: event.clientX, width }; event.currentTarget.setPointerCapture(event.pointerId); }}
    onPointerMove={(event) => { if (start.current) onResize(start.current.width + event.clientX - start.current.x); }}
    onPointerUp={(event) => { start.current = null; event.currentTarget.releasePointerCapture(event.pointerId); }}
    onKeyDown={(event) => {
      if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
      event.preventDefault();
      event.stopPropagation();
      onResize(width + (event.key === 'ArrowLeft' ? -10 : 10));
    }} />;
}
