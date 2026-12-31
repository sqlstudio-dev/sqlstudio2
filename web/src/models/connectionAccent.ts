/** The number of connection accents; console.css defines a colour for each `data-accent`, in both themes. */
export const CONNECTION_ACCENTS = 8;

/** A stable accent for a saved connection, derived from its id. Two connections can share one, so it only adds to the name. */
export function connectionAccent(connectionId: string): number {
  let hash = 0;
  for (let index = 0; index < connectionId.length; index += 1) hash = (Math.imul(hash, 31) + connectionId.charCodeAt(index)) >>> 0;
  return hash % CONNECTION_ACCENTS;
}
