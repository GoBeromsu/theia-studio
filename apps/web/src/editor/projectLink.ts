/** Resolve only ids returned by our own local projects API; the URL is never a file path or remote endpoint. */
export function pickWorkspaceProject(rows: readonly { id: string }[], query: string, last: string | null) {
  const asked = new URLSearchParams(query).get('project');
  return rows.find(row => row.id === asked)?.id ?? rows.find(row => row.id === last)?.id ?? rows[0]?.id;
}
export function workspaceProjectUrl(href: string, id: string): string {
  const u = new URL(href);
  u.searchParams.set('project', id);
  return u.pathname + u.search + u.hash;
}
