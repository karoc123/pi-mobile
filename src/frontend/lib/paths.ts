/** Repository-relative path helpers; `.` is the repository root. */

export function parentPath(relativePath: string) {
  const parts = relativePath.split('/').filter(Boolean);
  parts.pop();
  return parts.length === 0 || relativePath === '.' ? '.' : parts.join('/');
}

export function joinPath(basePath: string, childPath: string) {
  const child = childPath.replace(/^\/+/, '');
  return basePath === '.' || basePath === '' ? child : `${basePath.replace(/\/+$/, '')}/${child}`;
}

export function fileName(relativePath: string) {
  return relativePath.split('/').filter(Boolean).pop() ?? relativePath;
}

/** Default duplicate target: `-copy` before the last extension (`a.test.ts` → `a.test-copy.ts`). */
export function withCopySuffix(relativePath: string) {
  const name = fileName(relativePath);
  const dot = name.lastIndexOf('.');
  const copy = dot <= 0 ? `${name}-copy` : `${name.slice(0, dot)}-copy${name.slice(dot)}`;
  return joinPath(parentPath(relativePath), copy);
}
