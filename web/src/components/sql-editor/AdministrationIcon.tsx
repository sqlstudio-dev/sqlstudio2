import { Settings2 } from 'lucide-react';

// Drawn on the same 24-unit stroke grid as the editor toolbar.
const paths = new Map<string, string>([
  ['server-status', 'M4 3h16v6H4z M7 6h1 M3 16h4l2-4 4 9 3-6h5'],
  ['client-connections', 'M8 3h8v5H8z M12 8v4 M5 16v-4h14v4 M2 16h6v5H2z M16 16h6v5h-6z'],
  ['users-privileges', 'M13 7a4 4 0 1 1-8 0 4 4 0 0 1 8 0z M2 20v-2a7 7 0 0 1 10-6 M17 12l5 2v3q-1 3-5 5-4-2-5-5v-3z'],
  ['status-variables', 'M3 6h5m5 0h8 M3 12h11m5 0h2 M3 18h3m5 0h10 M8 4h5v4H8z M14 10h5v4h-5z M6 16h5v4H6z'],
  ['data-export', 'M3 5q0-3 6-3t6 3q0 3-6 3T3 5z M3 5v12q0 3 6 3 M15 5v5 M10 15h12m-5-5 5 5-5 5'],
  ['data-import', 'M3 5q0-3 6-3t6 3q0 3-6 3T3 5z M3 5v12q0 3 6 3 M15 5v5 M22 15H10m5-5-5 5 5 5'],
  ['startup-shutdown', 'M12 2v10 M7 5a9 9 0 1 0 10 0'],
  ['server-logs', 'M4 3h16v18H4z M7 7l2 2-2 2 M12 10h5 M7 15h10 M7 18h6'],
  ['options-file', 'M5 2h9l5 5v15H5z M14 2v6h5 M8 13h8m-5-2v4 M8 18h8m-2-2v4'],
  ['dashboard', 'M4 19a10 10 0 1 1 16 0z M12 5v2 M5 9l2 1 M19 9l-2 1 M12 15l4-5 M13 16a1 1 0 1 1-2 0 1 1 0 0 1 2 0z'],
  ['performance-reports', 'M4 2h11l5 5v15H4z M14 2v6h6 M8 18v-4m4 4v-8m4 8v-6'],
  ['performance-schema', 'M3 3h18v6H3z M6 6h1 M12 9v4 M5 17v-4h14v4 M2 17h6v4H2z M16 17h6v4h-6z'],
]);

export function AdministrationIcon({ page }: { page: string }) {
  const path = paths.get(page);
  return path
    ? <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor"
        strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={path} /></svg>
    : <Settings2 size={16} aria-hidden="true" />;
}
