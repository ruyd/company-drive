// Drive paths are R2 keys like "Sales/Q1 plan.docx". Folders are key prefixes ending in "/".

// Prefixes the drive keeps for itself (versions, system files). Users can't read or write them
// through the API, and listings hide them.
export const RESERVED_PREFIXES = ['_versions/', '_system/', '.r2-explorer/'];

// Files macOS and Windows litter into shared folders. Listings hide them and the API refuses them.
export function isHelperFile(name: string): boolean {
  return (
    name === '.DS_Store' || name.startsWith('._') || name === 'Thumbs.db' || name === 'desktop.ini' ||
    name.startsWith('.~lock.') || name.startsWith('~$') // office lock files
  );
}

export function isHidden(path: string): boolean {
  if (RESERVED_PREFIXES.some((p) => path.startsWith(p))) return true;
  return path.split('/').some((part) => isHelperFile(part));
}

// Returns the cleaned path, or null if it isn't a valid file path for a user.
export function cleanFilePath(input: unknown): string | null {
  if (typeof input !== 'string') return null;
  const path = input.trim().replace(/^\/+/, '');
  if (!path || path.endsWith('/') || path.length > 1024) return null;
  const parts = path.split('/');
  if (parts.some((p) => p === '' || p === '.' || p === '..')) return null;
  if (isHidden(path)) return null;
  return path;
}

// Returns a folder prefix ("" for the root, else ending in "/"), or null if invalid.
export function cleanPrefix(input: string | null): string | null {
  if (!input) return '';
  let prefix = input.trim().replace(/^\/+/, '');
  if (!prefix) return '';
  if (!prefix.endsWith('/')) prefix += '/';
  const parts = prefix.slice(0, -1).split('/');
  if (parts.some((p) => p === '' || p === '.' || p === '..')) return null;
  if (isHidden(prefix)) return null;
  return prefix;
}

export function encodeKey(path: string): string {
  return path.split('/').map(encodeURIComponent).join('/');
}
