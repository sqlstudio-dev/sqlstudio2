import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { visibleText } from '../assistant/visibleText';

/** Agent-controlled text in a scrolling box: hidden characters are escaped, and a box that cuts it off says how much
 *  there is. `children` replaces the plain rendering of `text` (a diff); they must escape what they show. */
export function CodeBlock({ text, label, className, children }: { text: string; label?: string; className?: string; children?: ReactNode }) {
  const box = useRef<HTMLPreElement>(null);
  const [clipped, setClipped] = useState(false);
  useLayoutEffect(() => {
    const element = box.current!;
    const measure = () => setClipped(element.scrollHeight > element.clientHeight || element.scrollWidth > element.clientWidth);
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [text]);
  return <>
    <pre ref={box} dir="ltr" className={className} aria-label={label}>{children ?? visibleText(text)}</pre>
    {clipped && <p className="agent-warning">{text.split('\n').length} lines, {[...text].length} characters. Scroll to see all of it.</p>}
  </>;
}
