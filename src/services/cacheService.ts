import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { safeRelativeRemotePath } from '../domain/paths';
import { CacheLocationError } from '../platform/cacheLocation';

/** The folder inside the cache where edited cached copies are kept. Cache cleanup never touches it. */
export const KEPT_EDITS_FOLDER = 'Kept edits';
/** Where a file goes when nothing else could be done with it. */
const RECOVERED_FOLDER = 'Recovered';
const INDEX_FILE = '.cache-index.json';
/**
 * A file the plugin writes in a cache folder it made. Its absence in a folder that already holds files means the
 * folder isn't the plugin's, and nothing is written there.
 */
const OWNER_FILE = '.file-externalizer-cache';
/** Only the person's own account can open the cache folder; other accounts on the computer can't read its files. */
const PRIVATE_FOLDER = 0o700;
const SYSTEM_FILES = new Set(['.ds_store', 'thumbs.db', 'desktop.ini', '.localized']);

/**
 * Names the plugin uses at the top of the cache folder, matched without regard to letter case (macOS and Windows
 * disks ignore it). A storage folder with such a name gets " (storage)" added; adding it to names that already
 * end in " (storage)" too keeps two different storage folders from ever sharing one cache folder.
 */
const RESERVED_TOP_NAME = new RegExp(
  `^(${KEPT_EDITS_FOLDER}|${RECOVERED_FOLDER}|\\.cache-index\\.json.*|\\.download-.*|\\.file-externalizer-cache)( \\(storage\\))*$`, 'i',
);

interface CacheEntry {
  cachedAt: string;
  /** Where the file is, relative to the cache folder. */
  cachePath: string;
  /** The cached file's size, modified time and SHA-256 when the plugin wrote it: any difference means it was edited. */
  mtimeMs?: number;
  remoteTime: string;
  sha256?: string;
  size?: number;
}

type CacheIndex = Record<string, CacheEntry>;

export interface VaultCacheMove {
  /** Files that couldn't be compared with a file already in the new cache, and so went to the kept-edits folder. */
  kept: number;
  /** Links and other things the move doesn't follow, left in the old folder. */
  leftBehind: number;
  moved: number;
}

/**
 * The cache of downloaded files for one vault on this computer: the files, the index that records what each one
 * is, and the kept-edits folder. It lives outside the vault (see platform/cacheLocation), so nothing in it is ever
 * committed or synced to teammates.
 */
export class CacheService {
  private readonly root: string;
  private claimed = false;

  constructor(cacheRoot: string, private readonly remoteRoot: string) {
    this.root = path.resolve(cacheRoot);
  }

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
      const sha256 = await fileSha256(copy);
      // Registering a file over one already cached at that path keeps the old copy if it was edited.
      await this.replace(remotePath, cachePath, copy, tempDir);
      await this.recordEntry(remotePath, cachePath, remoteTime, sha256);
    } finally {
      this.removeTempDir(tempDir);
    }
  }

  /** Records a file the plugin just wrote into the cache, with the baseline that later edit checks compare against. */
  /**
   * sha256 must be the fingerprint of the file as the plugin wrote it, taken before it was put at cachePath, so an
   * edit saved right after can't become the baseline.
   */
  async recordEntry(remotePath: string, cachePath: string, remoteTime: string, sha256: string): Promise<void> {
    const stat = fs.statSync(cachePath);
    const index = this.readIndex();
    index[remotePath] = {
      cachePath: this.relative(cachePath),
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

  /** The file's SHA-256, read in a stream. */
  fingerprint(filePath: string): Promise<string> {
    return fileSha256(filePath);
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
    const target = this.keptCopyPath(cachePath);
    fs.renameSync(filePath, target);
    return target;
  }

  /** A free path in the kept-edits folder for a copy of the file at cachePath, with its folders created. */
  private keptCopyPath(cachePath: string): string {
    const relative = this.relative(cachePath);
    const ext = path.extname(relative);
    const base = path.join(this.keptEditsRoot(), relative.slice(0, relative.length - ext.length));
    const stamp = localStamp(new Date());
    let target = `${base} (local copy ${stamp})${ext}`;
    for (let n = 2; fs.existsSync(target); n += 1) target = `${base} (local copy ${stamp} ${n})${ext}`;
    this.assertInsideCache(target);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    return target;
  }

  /**
   * Takes a cached file off its path, then deletes it if it is provably the unedited copy the plugin wrote, or
   * moves it to the kept-edits folder. Checking the file only after it has left the path means a save that
   * replaces the file meanwhile is never the file deleted: the new file is simply left where it is.
   */
  private async discardUnlessEdited(entry: CacheEntry | undefined, file: string): Promise<void> {
    const tempDir = this.makeTempDir();
    const staged = path.join(tempDir, `previous-${randomUUID()}`);
    try {
      fs.renameSync(file, staged);
      try {
        if (await editedSince(entry, staged)) this.keepEditedCopy(staged, file);
      } catch (error) {
        this.rescue(staged, file);
        throw error;
      }
    } finally {
      this.removeTempDir(tempDir);
    }
  }

  /**
   * Puts a moved-aside file somewhere that survives the caller deleting its temporary folder: back at its cache
   * path if that is free, else beside it as "<name> (recovered <id>).<ext>", else, if that name is too long or
   * can't be made, as "Recovered/<id><ext>" at the top of the cache, a short name that always fits. Never throws,
   * so it can't hide the error that made it necessary.
   */
  private rescue(movedAside: string, cachePath: string): void {
    const ext = path.extname(cachePath).slice(0, 16);
    const id = randomUUID().slice(0, 8);
    const candidates = [
      cachePath,
      `${cachePath.slice(0, cachePath.length - path.extname(cachePath).length)} (recovered ${id})${path.extname(cachePath)}`,
      path.join(this.root, RECOVERED_FOLDER, `${id}${ext}`),
    ];
    for (const target of candidates) {
      try {
        this.assertInsideCache(target);
        fs.mkdirSync(path.dirname(target), { recursive: true, mode: PRIVATE_FOLDER });
        moveWithoutReplacing(movedAside, target);
        return;
      } catch {
        // Try the next place.
      }
    }
  }

  /**
   * Deletes a temporary folder, unless a moved-aside file is still in it: that can only happen when every attempt
   * to keep or put back an edited copy failed, and then the folder stays as the last copy of those edits.
   */
  removeTempDir(tempDir: string): void {
    const stranded = fs.existsSync(tempDir) && fs.readdirSync(tempDir).some((name) => name.startsWith('previous-'));
    if (!stranded) {
      fs.rmSync(tempDir, { recursive: true, force: true });
      return;
    }
    for (const name of fs.readdirSync(tempDir)) {
      if (!name.startsWith('previous-')) fs.rmSync(path.join(tempDir, name), { recursive: true, force: true });
    }
    console.warn('File Externalizer kept an edited copy it could not save elsewhere in a .download- folder in its cache folder.');
  }

  /** A new folder for downloads and copies, beside the cached files so moving out of it never crosses disks. */
  makeTempDir(): string {
    this.claimFolder();
    return fs.mkdtempSync(path.join(this.cacheRoot(), '.download-'));
  }

  /**
   * Refuses a path that isn't inside the cache folder once symbolic links are followed, so that a link inside
   * the cache, or a path from a note, can't make the plugin move or replace a file somewhere else.
   */
  assertInsideCache(filePath: string): void {
    this.claimFolder();
    const root = fs.realpathSync(this.cacheRoot());
    let existing = path.resolve(filePath);
    const rest: string[] = [];
    while (!fs.existsSync(existing)) {
      rest.unshift(path.basename(existing));
      existing = path.dirname(existing);
    }
    const real = path.join(fs.realpathSync(existing), ...rest);
    if (real !== root && !real.startsWith(`${root}${path.sep}`)) {
      throw new Error('Refusing to write outside the cache folder.');
    }
  }

  /**
   * Makes the cache folder the plugin's, or confirms it is: a new or empty folder is created private to this
   * account and marked as the plugin's; a folder that already holds files without the mark is refused, so a
   * mistyped location or a folder that now points somewhere else never has its files moved or replaced.
   */
  private claimFolder(): void {
    if (this.claimed) return;
    fs.mkdirSync(this.root, { recursive: true, mode: PRIVATE_FOLDER });
    const marker = path.join(this.root, OWNER_FILE);
    if (!fs.existsSync(marker)) {
      // Files the system adds on its own don't make a folder someone else's.
      const others = fs.readdirSync(this.root).filter((name) => !SYSTEM_FILES.has(name.toLowerCase()));
      if (others.length > 0) {
        throw new CacheLocationError('The cache location already holds other files. Choose an empty folder, or leave it empty for the default.');
      }
      fs.writeFileSync(marker, 'File Externalizer keeps downloaded files here. Safe to delete; they download again when opened.\n', { flag: 'wx', mode: 0o600 });
      // A folder that already existed keeps its own permissions; make it private like one the plugin creates.
      if (process.platform !== 'win32') fs.chmodSync(this.root, PRIVATE_FOLDER);
    }
    this.claimed = true;
  }

  keptEditsRoot(): string {
    return path.join(this.cacheRoot(), KEPT_EDITS_FOLDER);
  }

  has(remotePath: string): boolean {
    return fs.existsSync(this.cachePathForRemote(remotePath));
  }

  /**
   * Moves the cached files of a renamed storage folder. Only files the index records under that folder are moved,
   * from where the index says they are, so kept edits and anything else in the cache stay where they are. A file
   * already at a destination is replaced only when it is provably an unedited copy the plugin wrote; otherwise it
   * is kept. The index is updated entry by entry, so entries other operations record meanwhile survive.
   */
  async remapFolder(oldPath: string, newPath: string): Promise<void> {
    const snapshot = this.readIndex();
    for (const [key, entry] of Object.entries(snapshot)) {
      if (key !== oldPath && !key.startsWith(`${oldPath}/`)) continue;
      const newKey = newPath + key.slice(oldPath.length);
      const from = path.join(this.root, entry.cachePath);
      const to = this.cachePathForRemote(newKey);
      this.assertInsideCache(from);
      this.assertInsideCache(to);
      let moved = false;
      if (fs.existsSync(from)) {
        let source = from;
        if (sameFile(from, to)) {
          // Only the letter case changed, on a disk that ignores it: move through a temporary name first.
          source = `${from}.${randomUUID()}`;
          fs.renameSync(from, source);
        } else if (fs.existsSync(to)) {
          await this.discardUnlessEdited(this.readIndex()[newKey], to);
        }
        fs.mkdirSync(path.dirname(to), { recursive: true });
        // Never replaces: a file that appears at the destination meanwhile is kept, then the move retried.
        try {
          for (;;) {
            try {
              moveWithoutReplacing(source, to);
              break;
            } catch (error) {
              if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
              this.keepEditedCopy(to);
            }
          }
        } catch (error) {
          if (source !== from) this.rescue(source, from);
          throw error;
        }
        moved = true;
        removeEmptyParents(path.dirname(from), this.root);
      }
      this.updateIndex((index) => {
        delete index[key];
        // A rename keeps the size, modified time and contents, so the recorded baseline still holds.
        if (moved) index[newKey] = { ...entry, cachePath: this.relative(to) };
        else if (index[newKey] && !fs.existsSync(path.join(this.root, index[newKey].cachePath))) delete index[newKey];
      });
    }
  }

  /**
   * Clears the cached files of a trashed storage folder. Only files the index records under that folder are
   * touched: each is deleted when it is provably an unedited copy, and moved to the kept-edits folder otherwise
   * (including files cached before 0.4.0, which have no record to prove it). Nothing else in the cache is deleted.
   */
  async removeFolder(folderPath: string): Promise<void> {
    const snapshot = this.readIndex();
    for (const [key, entry] of Object.entries(snapshot)) {
      if (key !== folderPath && !key.startsWith(`${folderPath}/`)) continue;
      const file = path.join(this.root, entry.cachePath);
      this.assertInsideCache(file);
      if (fs.existsSync(file)) {
        await this.discardUnlessEdited(entry, file);
        removeEmptyParents(path.dirname(file), this.root);
      }
      this.updateIndex((index) => { delete index[key]; });
    }
  }

  /**
   * Moves the files a cache folder kept inside the vault by an earlier version into this cache: each file its old
   * index records, and the old kept-edits folder. Nothing else is touched, so notes or attachments that happen to
   * share that folder stay in the vault. Moved files come with their index entries but without a baseline, so the
   * plugin never deletes one as provably unedited; a file that would land on one already here goes to the kept-edits
   * folder. Links are never followed. The old folder is removed once it is empty.
   */
  async adoptVaultCache(oldRoot: string, vaultRelativeFolder: string): Promise<VaultCacheMove | null> {
    if (!fs.existsSync(oldRoot)) return null;
    const result: VaultCacheMove = { kept: 0, leftBehind: 0, moved: 0 };
    if (!fs.lstatSync(oldRoot).isDirectory()) return result;

    const oldIndexPath = path.join(oldRoot, INDEX_FILE);
    let oldIndex: CacheIndex | null = null;
    try {
      if (fs.lstatSync(oldIndexPath).isFile()) {
        const parsed: unknown = JSON.parse(fs.readFileSync(oldIndexPath, 'utf8'));
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) oldIndex = parsed as CacheIndex;
      }
    } catch {
      oldIndex = null;
    }
    // Without a readable index of the plugin's, nothing marks this folder as the plugin's: leave it alone.
    if (!oldIndex) return result;

    const files: Array<{ key: string | null; entry: CacheEntry | null; relative: string }> = [];
    for (const [key, entry] of Object.entries(oldIndex)) {
      const relative = path.relative(vaultRelativeFolder, String(entry?.cachePath ?? ''));
      if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) continue;
      files.push({ key, entry, relative });
    }
    const oldKept = path.join(oldRoot, KEPT_EDITS_FOLDER);
    const walkKept = (dir: string): void => {
      for (const name of fs.readdirSync(dir)) {
        const child = path.join(dir, name);
        const stat = fs.lstatSync(child);
        if (stat.isDirectory()) walkKept(child);
        else if (stat.isFile()) files.push({ key: null, entry: null, relative: path.relative(oldRoot, child) });
      }
    };
    const keptIsFolder = fs.existsSync(oldKept) && fs.lstatSync(oldKept).isDirectory();
    const indexed = new Set(files.map((file) => file.relative));
    if (keptIsFolder) walkKept(oldKept);
    // A file the index records under a storage folder named "Kept edits" is a cached file, not a kept edit.
    for (let i = files.length - 1; i >= 0; i -= 1) if (!files[i].key && indexed.has(files[i].relative)) files.splice(i, 1);

    const adopted: CacheIndex = {};
    try {
      for (const file of files) {
        const from = path.join(oldRoot, file.relative);
        if (!onlyRealFolders(oldRoot, from) || !fs.existsSync(from) || !fs.lstatSync(from).isFile()) continue;
        const isKept = !file.key;
        const to = isKept ? path.join(this.root, file.relative) : this.cachePathForRemote(file.key as string);
        this.assertInsideCache(to);
        fs.mkdirSync(path.dirname(to), { recursive: true, mode: PRIVATE_FOLDER });
        if (fs.existsSync(to)) {
          moveFile(from, isKept ? uniquePath(to) : this.keptCopyPath(to));
          result.kept += 1;
        } else {
          moveFile(from, to);
          result.moved += 1;
          if (file.key && file.entry) {
            // No baseline: an index from the vault can't vouch for what the file holds.
            adopted[file.key] = { cachePath: this.relative(to), remoteTime: file.entry.remoteTime, cachedAt: file.entry.cachedAt };
          }
        }
        removeEmptyParents(path.dirname(from), oldRoot);
      }
    } finally {
      this.updateIndex((index) => {
        for (const [key, entry] of Object.entries(adopted)) if (!index[key]) index[key] = entry;
      });
    }

    if (keptIsFolder && fs.existsSync(oldKept)) removeEmptyFolders(oldKept);
    // Every file the old index records has been dealt with, so the index goes even if other things stay: the move
    // then never runs again for this folder.
    fs.rmSync(oldIndexPath, { force: true });
    const rest = fs.readdirSync(oldRoot);
    result.leftBehind = rest.length;
    if (rest.length === 0) fs.rmdirSync(oldRoot);
    return result;
  }

  cacheRoot(): string {
    return this.root;
  }

  /** A path inside the cache, relative to the cache folder, as the index stores it. */
  private relative(filePath: string): string {
    return path.relative(this.root, filePath);
  }

  /** Changes the index as it is now on disk, so entries other operations wrote meanwhile are kept. */
  private updateIndex(change: (index: CacheIndex) => void): void {
    const index = this.readIndex();
    change(index);
    this.writeIndex(index);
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
      throw new Error('Refusing to write the cache index through a link.');
    }
    const temp = `${indexPath}.${randomUUID()}.tmp`;
    const fd = fs.openSync(temp, 'wx', 0o600);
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

/** True when both paths name one existing file, as with two spellings that differ only in letter case. */
function sameFile(a: string, b: string): boolean {
  try {
    const left = fs.statSync(a);
    const right = fs.statSync(b);
    return left.dev === right.dev && left.ino === right.ino;
  } catch {
    return false;
  }
}

/**
 * Moves a file to a path that must be free, failing with EEXIST otherwise: a hard link then removing the old name
 * where the disk supports links, else a check and a rename. Never knowingly replaces a file.
 */
function moveWithoutReplacing(from: string, to: string): void {
  try {
    fs.linkSync(from, to);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'EEXIST' || code === 'ENOENT' || code === 'EXDEV') throw error;
    // No hard links on this disk (FAT, exFAT...): an exclusive copy, which fails rather than replace a file.
    fs.copyFileSync(from, to, fs.constants.COPYFILE_EXCL);
  }
  try {
    fs.unlinkSync(from);
  } catch (error) {
    fs.rmSync(to, { force: true });
    throw error;
  }
}

/**
 * Moves a file, also to another disk. Across disks it first renames the file on its own disk, so the copy and the
 * delete both act on that one file, never on a newer file saved at the old path meanwhile.
 */
function moveFile(from: string, to: string): void {
  try {
    moveWithoutReplacing(from, to);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EXDEV') throw error;
    // A short name, so a file whose name is near the length limit can still be staged.
    const staged = path.join(path.dirname(from), `.fe-moving-${randomUUID().slice(0, 8)}`);
    fs.renameSync(from, staged);
    try {
      fs.copyFileSync(staged, to, fs.constants.COPYFILE_EXCL);
    } catch (copyError) {
      try {
        moveWithoutReplacing(staged, from);
      } catch {
        // A newer file is at the old name: the staged copy stays beside it under its short name.
      }
      throw copyError;
    }
    fs.rmSync(staged, { force: true });
  }
}

/** The path, or "<name> 2.<ext>", "<name> 3.<ext>"... whichever is free first. */
function uniquePath(target: string): string {
  const ext = path.extname(target);
  const base = target.slice(0, target.length - ext.length);
  let candidate = target;
  for (let n = 2; fs.existsSync(candidate); n += 1) candidate = `${base} ${n}${ext}`;
  return candidate;
}

/** True when no folder between root and filePath is a link, so the file really is inside root. */
function onlyRealFolders(root: string, filePath: string): boolean {
  let current = path.dirname(filePath);
  while (current.length > root.length) {
    if (!fs.existsSync(current) || fs.lstatSync(current).isSymbolicLink()) return false;
    current = path.dirname(current);
  }
  return true;
}

/** Removes the folder's empty folders, deepest first, and the folder itself if it ends up empty. */
function removeEmptyFolders(dir: string): void {
  for (const name of fs.readdirSync(dir)) {
    const child = path.join(dir, name);
    if (fs.lstatSync(child).isDirectory()) removeEmptyFolders(child);
  }
  if (fs.readdirSync(dir).length === 0) fs.rmdirSync(dir);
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
