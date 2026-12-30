import { createHash, randomUUID } from 'node:crypto';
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
const RESERVED_TOP_NAME = new RegExp(`^(${KEPT_EDITS_FOLDER}|\\.cache-index\\.json.*|\\.download-.*)( \\(storage\\))*$`, 'i');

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

  async seedFromLocalFile(localPath: string, remotePath: string, remoteTime: string): Promise<void> {
    const cachePath = this.cachePathForRemote(remotePath);
    this.assertInsideCache(cachePath);
    fs.mkdirSync(path.dirname(cachePath), { recursive: true });
    const tempDir = this.makeTempDir();
    try {
      const copy = path.join(tempDir, path.basename(cachePath));
      fs.copyFileSync(localPath, copy);
      // Registering a file over one already cached at that path keeps the old copy if it was edited.
      await this.replace(remotePath, cachePath, copy, tempDir);
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
    await this.recordEntry(remotePath, cachePath, remoteTime);
  }

  /** Records a file the plugin just wrote into the cache, with the baseline that later edit checks compare against. */
  async recordEntry(remotePath: string, cachePath: string, remoteTime: string): Promise<void> {
    const stat = fs.statSync(cachePath);
    const sha256 = await fileSha256(cachePath);
    const index = this.readIndex();
    index[remotePath] = {
      cachePath: path.relative(this.vaultPath, cachePath),
      remoteTime,
      cachedAt: new Date().toISOString(),
      size: stat.size,
      mtimeMs: stat.mtimeMs,
      sha256,
    };
    this.writeIndex(index);
  }

  /**
   * True when the cached file may hold edits the plugin didn't write: its size, modified time or contents differ
   * from what the plugin recorded. With no baseline (no record, or a record from before 0.4.0), the answer is yes:
   * keeping a copy too many is better than losing someone's work.
   */
  async editedSinceRecorded(remotePath: string, filePath: string): Promise<boolean> {
    return editedSince(this.readIndex()[remotePath], filePath);
  }

  /**
   * Puts a newly written file (downloaded or copied, inside tempDir) at its cache path. Whatever was at that path is
   * first moved into tempDir, so the edit check reads exactly the file being replaced, and an editor that saves by
   * writing a new file can't slip a save past it. The old file goes to the kept-edits folder unless it is provably
   * what the plugin wrote; a file that appears at the path meanwhile is kept too. Returns the kept copy's path, if any.
   */
  async replace(remotePath: string, cachePath: string, newFile: string, tempDir: string): Promise<string | null> {
    this.assertInsideCache(cachePath);
    let kept: string | null = null;
    if (fs.existsSync(cachePath)) {
      const previous = path.join(tempDir, `previous-${randomUUID()}`);
      fs.renameSync(cachePath, previous);
      try {
        if (await this.editedSinceRecorded(remotePath, previous)) kept = this.keepEditedCopy(previous, cachePath);
      } catch (error) {
        // The caller deletes tempDir, so the moved-aside file must leave it before the error goes on.
        this.rescue(previous, cachePath);
        throw error;
      }
    }
    fs.mkdirSync(path.dirname(cachePath), { recursive: true });
    // Never replaces: if something appeared at the path after the move above, it is kept, then the install retried.
    for (;;) {
      try {
        installWithoutReplacing(newFile, cachePath);
        return kept;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        // Report the first kept copy if there are two; both stay in the kept-edits folder.
        kept = kept ?? this.keepEditedCopy(cachePath, cachePath);
        if (fs.existsSync(cachePath)) this.keepEditedCopy(cachePath, cachePath);
      }
    }
  }

  /**
   * Moves a file into the kept-edits folder, at the place under it that cachePath has in the cache, named
   * "<name> (local copy YYYY-MM-DD HHmm).<ext>" in local time. Returns its new path.
   */
  keepEditedCopy(filePath: string, cachePath: string = filePath): string {
    this.assertInsideCache(filePath);
    const relative = path.relative(this.cacheRoot(), cachePath);
    const ext = path.extname(relative);
    const base = path.join(this.keptEditsRoot(), relative.slice(0, relative.length - ext.length));
    const stamp = localStamp(new Date());
    let target = `${base} (local copy ${stamp})${ext}`;
    for (let n = 2; fs.existsSync(target); n += 1) target = `${base} (local copy ${stamp} ${n})${ext}`;
    this.assertInsideCache(target);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.renameSync(filePath, target);
    return target;
  }

  /**
   * Puts a moved-aside file somewhere that survives: back at its cache path if that is free, otherwise beside it as
   * "<name> (recovered <id>).<ext>". Never throws, so it can't hide the error that made it necessary.
   */
  private rescue(movedAside: string, cachePath: string): void {
    try {
      if (!fs.existsSync(cachePath)) {
        fs.renameSync(movedAside, cachePath);
        return;
      }
      const ext = path.extname(cachePath);
      fs.renameSync(movedAside, `${cachePath.slice(0, cachePath.length - ext.length)} (recovered ${randomUUID().slice(0, 8)})${ext}`);
    } catch {
      // Left in place; the error that brought us here is reported.
    }
  }

  /** A new folder for downloads and copies, beside the cached files so moving out of it never crosses disks. */
  makeTempDir(): string {
    fs.mkdirSync(this.cacheRoot(), { recursive: true });
    return fs.mkdtempSync(path.join(this.cacheRoot(), '.download-'));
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

  /**
   * Moves the cached files of a renamed storage folder. Only files the index records under that folder are moved,
   * from where the index says they are, so files cached by an older version under another layout, kept edits and
   * anything else in the cache stay where they are. A file already at a destination is replaced only when it is
   * provably an unedited copy the plugin wrote; otherwise it is kept.
   */
  async remapFolder(oldPath: string, newPath: string): Promise<void> {
    const index = this.readIndex();
    const moves: Array<{ entry: CacheEntry; from: string; key: string; to: string }> = [];
    for (const [key, entry] of Object.entries(index)) {
      if (key !== oldPath && !key.startsWith(`${oldPath}/`)) continue;
      const newKey = newPath + key.slice(oldPath.length);
      moves.push({ entry, from: path.join(this.vaultPath, entry.cachePath), key: newKey, to: this.cachePathForRemote(newKey) });
      delete index[key];
    }
    for (const move of moves) {
      this.assertInsideCache(move.from);
      this.assertInsideCache(move.to);
      if (!fs.existsSync(move.from)) continue;
      if (fs.existsSync(move.to)) {
        if (await editedSince(index[move.key], move.to)) this.keepEditedCopy(move.to);
        else fs.rmSync(move.to, { force: true });
      }
      fs.mkdirSync(path.dirname(move.to), { recursive: true });
      fs.renameSync(move.from, move.to);
      // A rename keeps the size, modified time and contents, so the recorded baseline still holds.
      index[move.key] = { ...move.entry, cachePath: path.relative(this.vaultPath, move.to) };
      removeEmptyParents(path.dirname(move.from), this.cacheRoot());
    }
    this.writeIndex(index);
  }

  /**
   * Clears the cached files of a trashed storage folder. Only files the index records under that folder are
   * touched: each is deleted when it is provably an unedited copy, and moved to the kept-edits folder otherwise
   * (including files cached before 0.4.0, which have no record to prove it). Nothing else in the cache is deleted.
   */
  async removeFolder(folderPath: string): Promise<void> {
    const index = this.readIndex();
    for (const [key, entry] of Object.entries(index)) {
      if (key !== folderPath && !key.startsWith(`${folderPath}/`)) continue;
      const file = path.join(this.vaultPath, entry.cachePath);
      this.assertInsideCache(file);
      if (fs.existsSync(file)) {
        if (await editedSince(entry, file)) this.keepEditedCopy(file);
        else fs.rmSync(file, { force: true });
        removeEmptyParents(path.dirname(file), this.cacheRoot());
      }
      delete index[key];
    }
    this.writeIndex(index);
  }

  cacheRoot(): string {
    return path.join(this.vaultPath, this.cacheFolder);
  }

  indexPath(): string {
    return path.join(this.cacheRoot(), INDEX_FILE);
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

  /**
   * Writes the index through a new temporary file and a rename, refusing an index that is a link to elsewhere.
   * The temporary file has an unguessable name and is created only if nothing is there, so it is never written
   * through a link either.
   */
  writeIndex(index: CacheIndex): void {
    const indexPath = this.indexPath();
    this.assertInsideCache(indexPath);
    if (fs.existsSync(indexPath) && fs.lstatSync(indexPath).isSymbolicLink()) {
      throw new Error(`Refusing to write the cache index through a link: ${path.relative(this.vaultPath, indexPath)}`);
    }
    const temp = `${indexPath}.${randomUUID()}.tmp`;
    const fd = fs.openSync(temp, 'wx');
    try {
      fs.writeFileSync(fd, JSON.stringify(index, null, 2));
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(temp, indexPath);
  }
}

/**
 * True when the file may hold edits the plugin didn't write: its size, modified time or contents differ from the
 * recorded baseline. With no baseline (no record, or a record from before 0.4.0), the answer is yes: keeping a copy
 * too many is better than losing someone's work.
 */
async function editedSince(entry: CacheEntry | undefined, filePath: string): Promise<boolean> {
  if (!entry || entry.size === undefined || entry.mtimeMs === undefined || !entry.sha256) return true;
  const stat = fs.statSync(filePath);
  if (stat.size !== entry.size || stat.mtimeMs !== entry.mtimeMs) return true;
  return (await fileSha256(filePath)) !== entry.sha256;
}

/** Reads the file in a stream, so hashing a large file doesn't freeze Obsidian. */
function fileSha256(filePath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256');
    fs.createReadStream(filePath)
      .on('error', reject)
      .on('data', (chunk) => hash.update(chunk))
      .on('end', () => resolve(hash.digest('hex')));
  });
}

/**
 * Puts a file at a path that must be free, failing with EEXIST otherwise: a hard link where the disk supports
 * them, else an exclusive copy. Never replaces what is at the path.
 */
function installWithoutReplacing(source: string, destination: string): void {
  try {
    fs.linkSync(source, destination);
    return;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'EEXIST') throw error;
  }
  fs.copyFileSync(source, destination, fs.constants.COPYFILE_EXCL);
}

function localStamp(date: Date): string {
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}${pad(date.getMinutes())}`;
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
