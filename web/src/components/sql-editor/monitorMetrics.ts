export type Frame = { time: number; values: Map<string, string | number | null>; restrictions: Map<string, string> };
/** `interval` series compare two samples, so the first sample alone has no value yet. */
export type Series = { label: string; unit: string; interval?: boolean; read: (now: Frame, previous?: Frame) => number | null };
export const tones: Record<string, string> = {
  'Incoming bytes': 'cyan', 'Outgoing bytes': 'violet', 'Connections': 'blue',
  'Table open cache efficiency': 'green', 'Key efficiency': 'green', Selects: 'cyan',
  Inserts: 'green', Updates: 'amber', Deletes: 'rose', 'InnoDB buffer usage': 'violet',
  'Redo log written': 'amber', 'InnoDB disk reads': 'blue', 'InnoDB disk writes': 'rose',
};
export function number(frame: Frame, key: string) {
  const raw = frame.values.get(key);
  return raw == null || !Number.isFinite(Number(raw)) ? null : Number(raw);
}
export function level(label: string, key: string, unit = ''): Series {
  return { label, unit, read: f => number(f, key) };
}
export function rate(label: string, key: string, unit: string): Series {
  return { label, unit, interval: true, read: (f, p) => {
    if (!p || f.time <= p.time) return null;
    const now = number(f, key), before = number(p, key);
    return now == null || before == null || now < before ? null : (now - before) * 1000 / (f.time - p.time);
  } };
}
export function percent(label: string, key: string, denominator: string, mode: 'free' | 'miss'): Series {
  return { label, unit: '%', read: f => {
    const a = number(f, key), b = number(f, denominator);
    if (a == null || b == null) return null;
    const total = mode === 'miss' ? a + b : b;
    return total > 0 ? 100 * (mode === 'miss' ? a : total - a) / total : null;
  } };
}
const incoming = rate('Incoming bytes', 'Incoming bytes', 'B/s'), outgoing = rate('Outgoing bytes', 'Outgoing bytes', 'B/s');
const connections = level('Connections', 'Connected threads');
const selects = rate('Selects', 'Selects', '/s');
const buffer = percent('InnoDB buffer usage', 'Free buffer pages', 'Buffer pool pages', 'free');
const reads = rate('InnoDB disk reads', 'Disk reads', '/s'), writes = rate('InnoDB disk writes', 'Disk writes', '/s');

export { incoming, outgoing, connections, selects, buffer, reads, writes };
