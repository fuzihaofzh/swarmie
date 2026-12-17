// Replace only the slots shared by both lists. Archived sessions, other
// servers, and tabs in other split groups retain their positions.
export function mergeTabOrder(current: string[], requested: string[]): string[] {
  const present = new Set(current);
  const ordered = new Set(requested.filter((id) => present.has(id)));
  const ids = [...ordered];
  let index = 0;
  return current.map((id) => ordered.has(id) ? ids[index++] : id);
}
