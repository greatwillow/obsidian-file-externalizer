import path from 'node:path';
import { ContextType } from '../constants';

export function normalizeRemoteFolder(folderPath: string, remoteRoot: string): string {
  const normalized = String(folderPath || '').trim().replace(/\/+$/g, '');
  const root = remoteRoot.replace(/\/+$/g, '');
  if (!root) return normalized;
  if (!normalized || normalized === root) return root;
  if (!normalized.startsWith(`${root}/`)) return root;
  return normalized;
}

export function joinRemotePath(parentPath: string, childName: string): string {
  const cleanChild = String(childName || '').trim().replace(/^\/+|\/+$/g, '');
  if (!cleanChild) return parentPath;
  return `${parentPath.replace(/\/+$/g, '')}/${cleanChild}`;
}

export function parentRemotePath(currentPath: string, remoteRoot: string): string {
  const root = remoteRoot.replace(/\/+$/g, '');
  if (currentPath === root) return root;
  const parent = currentPath.replace(/\/+$/g, '').replace(/\/[^/]+$/, '');
  return parent && parent.startsWith(root) ? parent : root;
}

export function pathName(folderPath: string, remoteRoot: string): string {
  const normalized = normalizeRemoteFolder(folderPath, remoteRoot);
  if (normalized === remoteRoot) return 'External Files';
  return normalized.split('/').filter(Boolean).pop() || normalized;
}

export function isRemoteRoot(folderPath: string, remoteRoot: string): boolean {
  return normalizeRemoteFolder(folderPath, remoteRoot) === remoteRoot;
}

export function descendantOrSame(candidate: string, base: string): boolean {
  return candidate === base || String(candidate || '').startsWith(`${base}/`);
}

/**
 * Replaces whole-path occurrences of `oldPath` (and paths beneath it) in `text`.
 * A sibling that only shares a prefix, like `Legal Ops` when renaming `Legal`, is left alone.
 */
export function replacePathPrefix(text: string, oldPath: string, newPath: string): string {
  if (!oldPath) return String(text || '');
  // Spaces are valid inside folder names, so a following space is not treated as a path boundary.
  const pattern = new RegExp(`${escapeRegExp(oldPath)}(?=$|[/"'\`)\\]|>,;\\t\\r\\n])`, 'gm');
  return String(text || '').replace(pattern, () => newPath);
}

/**
 * The path a note stores: relative to the remote root, so a note reads the same on every computer
 * even when each person reaches the shared storage through a different root.
 * A path outside the root is kept whole.
 */
export function toNoteRemotePath(fullPath: string, remoteRoot: string): string {
  const value = String(fullPath || '').trim().replace(/\/+$/g, '');
  const root = remoteRoot.replace(/\/+$/g, '');
  if (!root) return value;
  if (value === root) return '';
  if (value.startsWith(`${root}/`)) return value.slice(root.length + 1);
  return value;
}

/**
 * The frontmatter field that marks a note's `remote_path` and `storage_folder` as relative to the remote root.
 * Notes written before 0.4.0 don't have it: their paths are full paths and are used exactly as written.
 * The marker, not the shape of a path, decides, so no root or folder name can make one look like the other.
 */
export const RELATIVE_PATHS_FIELD = 'paths_relative_to_remote_root';

export function notePathsAreRelative(frontmatter: Record<string, string>): boolean {
  // Any spelling YAML reads as true.
  return /^true$/i.test(frontmatter[RELATIVE_PATHS_FIELD] ?? '');
}

/** True when a note's paths are relative but this computer has no remote root to resolve them against. */
export function needsRemoteRoot(relative: boolean, remoteRoot: string): boolean {
  return relative && !remoteRoot.replace(/\/+$/g, '');
}

/**
 * The full path for a path read from a note. A full path from an older note is used as it is.
 * A relative path can't be resolved without a remote root: then this returns an empty string,
 * and callers check needsRemoteRoot first when they need to tell the person.
 */
export function resolveNoteRemotePath(storedPath: string, remoteRoot: string, relative: boolean): string {
  const value = String(storedPath || '').trim().replace(/\/+$/g, '');
  if (!relative) return value;
  const root = remoteRoot.replace(/\/+$/g, '');
  if (!root) return '';
  if (!value) return root;
  return joinRemotePath(root, value);
}

export function relativeRemotePath(remotePath: string, remoteRoot: string): string {
  return normalizeRemoteFolder(remotePath, remoteRoot).slice(remoteRoot.length).replace(/^\//, '');
}

export function safeRelativeRemotePath(remotePath: string, remoteRoot: string): string {
  const root = remoteRoot.replace(/\/+$/g, '');
  // Only the root itself, not a sibling that shares its start (`/my-files/Team Archive` with root `/my-files/Team`).
  const rootPattern = root ? new RegExp(`^${escapeRegExp(root)}(?=/|$)/?`) : null;
  return String(remotePath || '')
    .replace(rootPattern || /^/, '')
    .replace(/^\/+/, '')
    .split('/')
    // `.` and `..` would climb out of the cache folder: a path in a note comes from whoever wrote the note.
    .map((part) => (part === '.' || part === '..' ? '_' : part.replace(/[\\:*?"<>|]/g, '-')))
    .join('/');
}

export function deriveContextType(remoteFolder: string, remoteRoot: string, contextTypes: string[]): ContextType {
  const first = normalizeRemoteFolder(remoteFolder, remoteRoot)
    .slice(remoteRoot.length)
    .split('/')
    .filter(Boolean)[0];
  return contextTypes.includes(first) ? first as ContextType : 'General';
}

export function deriveContextName(remoteFolder: string, remoteRoot: string): string {
  const parts = normalizeRemoteFolder(remoteFolder, remoteRoot)
    .slice(remoteRoot.length)
    .split('/')
    .filter(Boolean);
  if (parts.length >= 2) return parts[1];
  if (parts.length === 1 && parts[0] !== 'General') return parts[0];
  return 'General';
}

export function toPosixPath(filePath: string): string {
  return filePath.split(path.sep).join('/');
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
