import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { safeRelativeRemotePath } from '../domain/paths';

/** The folder inside the cache where edited cached copies are kept. Cache cleanup never touches it. */
export const KEPT_EDITS_FOLDER = 'Kept edits';
const INDEX_FILE = '.cache-index.json';

/**
 * Names the plugin uses at the top of the cache folder, matched without regard to letter case (macOS and Windows
 * disks ignore it). A storage folder with such a name gets " (storage)" added; adding it to names that already
 * end in " (storage)" too keeps two different storage folders from ever sharing one cache folder.
 */
const RESERVED_TOP_NAME = new RegExp(`^(${KEPT_EDITS_FOLDER}|\\.cache-index\\.json|\\.download-.*)( \\(storage\\))*$`, 'i');

interface CacheEntry {
  cachedAt: string;
  cachePath: string;
  /** The cached file's size, modified time and SHA-256 when the plugin wrote it: any difference means it was edited. */
  mtimeMs?: number;
  remoteTime: string;
  sha256?: string;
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
    // A storage folder or file that happens to use one of the plugin's own names must not land on it.
    if (RESERVED_TOP_NAME.test(parts[0])) parts[0] = `${parts[0]} (storage)`;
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
      sha256: fileSha256(cachePath),
    };
    this.writeIndex(index);
  }

  /**
   * True when the cached file may hold edits the plugin didn't write: its size, modified time or contents differ
   * from what the plugin recorded. With no baseline (no record, or a record from before 0.4.0), the answer is yes:
   * keeping a copy too many is better than losing someone's work.
   */
  editedSinceRecorded(remotePath: string, cachePath: string): boolean {
    const entry = this.readIndex()[remotePath];
    if (!entry || entry.size === undefined || entry.mtimeMs === undefined || !entry.sha256) return true;
    const stat = fs.statSync(cachePath);
    if (stat.size !== entry.size || stat.mtimeMs !== entry.mtimeMs) return true;
    return fileSha256(cachePath) !== entry.sha256;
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
    this.assertClearOfKeptEdits(oldCachePath);
    this.assertClearOfKeptEdits(newCachePath);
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
        if (name.toLowerCase() !== KEPT_EDITS_FOLDER.toLowerCase() && name !== INDEX_FILE) {
          fs.rmSync(path.join(target, name), { recursive: true, force: true });
        }
      }
    } else {
      this.assertClearOfKeptEdits(target);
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
    return path.join(this.cacheRoot(), INDEX_FILE);
  }

  /**
   * Refuses to move or delete a cache path that is, holds, or sits inside the kept-edits folder once letter case
   * and links are resolved: a last guard so that no storage folder's cleanup can reach someone's kept edits.
   */
  private assertClearOfKeptEdits(target: string): void {
    const kept = realOrResolved(this.keptEditsRoot()).toLowerCase();
    const real = realOrResolved(target).toLowerCase();
    if (real === kept || real.startsWith(`${kept}${path.sep}`) || kept.startsWith(`${real}${path.sep}`)) {
      throw new Error(`Refusing to change the cache's ${KEPT_EDITS_FOLDER} folder: ${path.relative(this.vaultPath, target)}`);
    }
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

  /** Writes the index through a temporary file and a rename, refusing an index that is a link to elsewhere. */
  writeIndex(index: CacheIndex): void {
    const indexPath = this.indexPath();
    this.assertInsideCache(indexPath);
    if (fs.existsSync(indexPath) && fs.lstatSync(indexPath).isSymbolicLink()) {
      throw new Error(`Refusing to write the cache index through a link: ${path.relative(this.vaultPath, indexPath)}`);
    }
    const temp = `${indexPath}.${process.pid}.tmp`;
    fs.writeFileSync(temp, JSON.stringify(index, null, 2));
    fs.renameSync(temp, indexPath);
  }
}

/** The file's real path with its on-disk letter case, or, for a path that doesn't exist yet, the path resolved. */
function realOrResolved(filePath: string): string {
  try {
    return fs.realpathSync.native(filePath);
  } catch {
    return path.resolve(filePath);
  }
}

function fileSha256(filePath: string): string {
  const hash = createHash('sha256');
  const fd = fs.openSync(filePath, 'r');
  try {
    const buffer = Buffer.alloc(1024 * 1024);
    let read: number;
    while ((read = fs.readSync(fd, buffer, 0, buffer.length, null)) > 0) hash.update(buffer.subarray(0, read));
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest('hex');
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
