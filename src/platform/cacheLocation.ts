import { createHash } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';

/** The key, in Obsidian's per-computer storage for this vault, of a cache location chosen on this computer. */
export const CACHE_LOCATION_KEY = 'file-externalizer-cache-location';

const APP_FOLDER = 'obsidian-file-externalizer';

export interface VaultIdentity {
  /** Obsidian's id for the vault, which stays the same when the vault folder moves. */
  id: string;
  name: string;
  path: string;
}

/**
 * The default cache folder for a vault on this computer: the operating system's folder for an app's own data,
 * never cleared automatically and never inside the vault, so git and vault sync can't reach it.
 * - macOS: ~/Library/Application Support/obsidian-file-externalizer/<vault>
 * - Windows: %LOCALAPPDATA%\obsidian-file-externalizer\<vault> (local, not roaming: cached files can be large)
 * - Linux and others: $XDG_DATA_HOME/obsidian-file-externalizer/<vault>, by default ~/.local/share/...
 */
export function defaultCacheRoot(
  vault: VaultIdentity,
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  home: string = os.homedir(),
): string {
  const join = platform === 'win32' ? path.win32.join : path.posix.join;
  let base: string;
  if (platform === 'darwin') base = join(home, 'Library', 'Application Support');
  else if (platform === 'win32') base = env.LOCALAPPDATA || join(home, 'AppData', 'Local');
  else base = env.XDG_DATA_HOME && path.isAbsolute(env.XDG_DATA_HOME) ? env.XDG_DATA_HOME : join(home, '.local', 'share');
  return join(base, APP_FOLDER, vaultFolderName(vault));
}

/** "<vault name> <short id>": readable in a file browser, and two vaults with one name never share a cache. */
export function vaultFolderName(vault: VaultIdentity): string {
  const id = vault.id || createHash('sha256').update(vault.path).digest('hex');
  const name = vault.name.replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_').replace(/[. ]+$/, '').trim() || 'vault';
  return `${name} ${id.slice(0, 8)}`;
}

/**
 * The cache folder to use: the one chosen on this computer if there is one, else the default. A chosen folder
 * must be an absolute path ("~" means the home folder) outside the vault.
 */
export function resolveCacheRoot(chosen: string, vault: VaultIdentity, home: string = os.homedir()): string {
  const trimmed = chosen.trim();
  if (!trimmed) return defaultCacheRoot(vault);
  const expanded = trimmed === '~' || trimmed.startsWith('~/') || trimmed.startsWith('~\\')
    ? path.join(home, trimmed.slice(1))
    : trimmed;
  if (!path.isAbsolute(expanded)) throw new Error('The cache location must be a full path, such as ~/File Externalizer Cache.');
  const resolved = path.resolve(expanded);
  if (isInside(resolved, path.resolve(vault.path)) || isInside(path.resolve(vault.path), resolved)) {
    throw new Error('The cache location must be outside the vault, so git and vault sync never pick up cached files.');
  }
  return resolved;
}

function isInside(child: string, parent: string): boolean {
  const a = child.toLowerCase();
  const b = parent.toLowerCase();
  return a === b || a.startsWith(`${b}${path.sep}`);
}
