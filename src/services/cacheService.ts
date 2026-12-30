import fs from 'node:fs';
import path from 'node:path';
import { safeRelativeRemotePath } from '../domain/paths';

/** The folder inside the cache where edited cached copies are kept. Cache cleanup never touches it. */
export const KEPT_EDITS_FOLDER = 'Kept edits';

interface CacheEntry {
  cachedAt: string;
  cachePath: string;
  /** The cached file's size and modified time when the plugin wrote it: any difference means it was edited. */
  mtimeMs?: number;
  remoteTime: string;
  size?: number;
}

type CacheIndex = Record<string, CacheEntry>;

export class CacheService {
  constructor(
    private readonly vaultPath: string,
    private readonly cacheFolder: string,
    private readonly remoteRoot: string,
  ) {}

  cachePathForRemote(remotePath: string): string {
    const parts = safeRelativeRemotePath(remotePath, this.remoteRoot).split('/');
    // A storage folder that happens to be called "Kept edits" must not land in the kept-edits folder.
    if (parts[0] === KEPT_EDITS_FOLDER) parts[0] = `${KEPT_EDITS_FOLDER} (storage)`;
    return path.join(this.cacheRoot(), ...parts);
  }

  seedFromLocalFile(localPath: string, remotePath: string, remoteTime: string): void {
    const cachePath = this.cachePathForRemote(remotePath);
    this.assertInsideCache(cachePath);
    fs.mkdirSync(path.dirname(cachePath), { recursive: true });
    fs.copyFileSync(localPath, cachePath);
    this.recordEntry(remotePath, cachePath, remoteTime);
  }

  /** Records a file the plugin just wrote into the cache, with the baseline that later edit checks compare against. */
  recordEntry(remotePath: string, cachePath: string, remoteTime: string): void {
    const stat = fs.statSync(cachePath);
    const index = this.readIndex();
    index[remotePath] = {
      cachePath: path.relative(this.vaultPath, cachePath),
      remoteTime,
      cachedAt: new Date().toISOString(),
      size: stat.size,
      mtimeMs: stat.mtimeMs,
    };
    this.writeIndex(index);
  }

  /**
   * True when the cached file may hold edits the plugin didn't write. With no record of it, the answer is yes:
   * keeping a copy too many is better than losing someone's work.
   */
  editedSinceRecorded(remotePath: string, cachePath: string): boolean {
    const entry = this.readIndex()[remotePath];
    if (!entry) return true;
    const stat = fs.statSync(cachePath);
    if (entry.size !== undefined && entry.mtimeMs !== undefined) {
      return stat.size !== entry.size || stat.mtimeMs !== entry.mtimeMs;
    }
    // Entries from before 0.4.0 have no baseline: compare with when the file was cached.
    const cachedAtMs = Date.parse(entry.cachedAt);
    return Number.isNaN(cachedAtMs) || stat.mtimeMs > cachedAtMs + 2000;
  }

  /**
   * Moves a cached file into the kept-edits folder, at the same place under it as in the cache, named
   * "<name> (local copy YYYY-MM-DD HHmm).<ext>" in local time. Returns its new path.
   */
  keepEditedCopy(cachePath: string): string {
    this.assertInsideCache(cachePath);
    const relative = path.relative(this.cacheRoot(), cachePath);
    const ext = path.extname(relative);
    const base = path.join(this.keptEditsRoot(), relative.slice(0, relative.length - ext.length));
    const stamp = localStamp(new Date());
    let target = `${base} (local copy ${stamp})${ext}`;
    for (let n = 2; fs.existsSync(target); n += 1) target = `${base} (local copy ${stamp} ${n})${ext}`;
    this.assertInsideCache(target);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.renameSync(cachePath, target);
    return target;
  }

  /** Puts a downloaded file in place at its cache path, replacing what is there. */
  install(downloadedPath: string, cachePath: string): void {
    this.assertInsideCache(cachePath);
    fs.mkdirSync(path.dirname(cachePath), { recursive: true });
    fs.renameSync(downloadedPath, cachePath);
  }

  /**
   * Refuses a path that isn't inside the cache folder once symbolic links are followed, so that a link inside
   * the cache, or a path from a note, can't make the plugin move or replace a file somewhere else.
   */
  assertInsideCache(filePath: string): void {
    fs.mkdirSync(this.cacheRoot(), { recursive: true });
    const root = fs.realpathSync(this.cacheRoot());
    let existing = path.resolve(filePath);
    const rest: string[] = [];
    while (!fs.existsSync(existing)) {
      rest.unshift(path.basename(existing));
      existing = path.dirname(existing);
    }
    const real = path.join(fs.realpathSync(existing), ...rest);
    if (real !== root && !real.startsWith(`${root}${path.sep}`)) {
      throw new Error(`Refusing to write outside the cache folder: ${path.relative(this.vaultPath, filePath)}`);
    }
  }

  keptEditsRoot(): string {
    return path.join(this.cacheRoot(), KEPT_EDITS_FOLDER);
  }

  has(remotePath: string): boolean {
    return fs.existsSync(this.cachePathForRemote(remotePath));
  }

  remapFolder(oldPath: string, newPath: string): void {
    const oldCachePath = this.cachePathForRemote(oldPath);
    const newCachePath = this.cachePathForRemote(newPath);
    mergeMovePath(oldCachePath, newCachePath);
    removeEmptyParents(path.dirname(oldCachePath), this.cacheRoot());

    const index = this.readIndex();
    const next: CacheIndex = {};
    for (const [key, value] of Object.entries(index)) {
      if (key === oldPath || key.startsWith(`${oldPath}/`)) {
        const newKey = key.replace(oldPath, newPath);
        next[newKey] = {
          ...value,
          cachePath: path.relative(this.vaultPath, this.cachePathForRemote(newKey)),
        };
      } else {
        next[key] = value;
      }
    }
    this.writeIndex(next);
  }

  removeFolder(folderPath: string): void {
    const target = this.cachePathForRemote(folderPath);
    if (path.resolve(target) === path.resolve(this.cacheRoot())) {
      // The whole cache: clear it, but keep the kept edits and the index (pruned below).
      for (const name of fs.existsSync(target) ? fs.readdirSync(target) : []) {
        if (name !== KEPT_EDITS_FOLDER && name !== path.basename(this.indexPath())) {
          fs.rmSync(path.join(target, name), { recursive: true, force: true });
        }
      }
    } else {
      fs.rmSync(target, { recursive: true, force: true });
    }
    removeEmptyParents(path.dirname(target), this.cacheRoot());

    const index = this.readIndex();
    const next: CacheIndex = {};
    for (const [key, value] of Object.entries(index)) {
      if (key !== folderPath && !key.startsWith(`${folderPath}/`)) next[key] = value;
    }
    this.writeIndex(next);
  }

  cacheRoot(): string {
    return path.join(this.vaultPath, this.cacheFolder);
  }

  indexPath(): string {
    return path.join(this.cacheRoot(), '.cache-index.json');
  }

  readIndex(): CacheIndex {
    const indexPath = this.indexPath();
    if (!fs.existsSync(indexPath)) return {};
    try {
      return JSON.parse(fs.readFileSync(indexPath, 'utf8')) as CacheIndex;
    } catch {
      return {};
    }
  }

  writeIndex(index: CacheIndex): void {
    fs.mkdirSync(path.dirname(this.indexPath()), { recursive: true });
    fs.writeFileSync(this.indexPath(), JSON.stringify(index, null, 2));
  }
}

function localStamp(date: Date): string {
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}${pad(date.getMinutes())}`;
}

function mergeMovePath(fromPath: string, toPath: string): void {
  if (!fs.existsSync(fromPath)) return;
  if (!fs.existsSync(toPath)) {
    fs.mkdirSync(path.dirname(toPath), { recursive: true });
    fs.renameSync(fromPath, toPath);
    return;
  }
  const stat = fs.statSync(fromPath);
  if (stat.isDirectory()) {
    fs.mkdirSync(toPath, { recursive: true });
    for (const name of fs.readdirSync(fromPath)) {
      mergeMovePath(path.join(fromPath, name), path.join(toPath, name));
    }
    fs.rmSync(fromPath, { recursive: true, force: true });
  } else {
    fs.mkdirSync(path.dirname(toPath), { recursive: true });
    fs.rmSync(toPath, { force: true });
    fs.renameSync(fromPath, toPath);
  }
}

function removeEmptyParents(startPath: string, stopPath: string): void {
  let current = startPath;
  const stop = path.resolve(stopPath);
  while (path.resolve(current).startsWith(stop) && path.resolve(current) !== stop) {
    try {
      if (fs.existsSync(current) && fs.readdirSync(current).length === 0) fs.rmdirSync(current);
      else return;
    } catch {
      return;
    }
    current = path.dirname(current);
  }
}
