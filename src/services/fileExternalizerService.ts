import type { App, TFile } from 'obsidian';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { DEFAULT_SETTINGS, FileExternalizerSettings } from '../settings';
import { DocumentType } from '../constants';
import { normalizeDocumentType } from '../domain/documentType';
import {
  buildExternalFileNote,
  externalFileNoteFolder,
  markExternalFileTextMissing,
  noteFullPaths,
  updateExternalFileTextForFolderRename,
} from '../domain/externalFileNote';
import { defaultTitleForFile, normalizeUploadFilename, slugTitle } from '../domain/filename';
import { parseFrontmatter } from '../domain/frontmatter';
import {
  deriveContextName,
  deriveContextType,
  joinRemotePath,
  parentRemotePath,
  needsRemoteRoot,
  notePathsAreRelative,
  replacePathPrefix,
  toNoteRemotePath,
} from '../domain/paths';
import { getVaultPath, uniqueMarkdownPath, vaultRelativePath } from '../platform/obsidianVault';
import { ProtonDriveCliProvider } from '../providers/protonDriveCliProvider';
import { LoginResult, SetupStatus, StorageErrorKind, StorageProvider } from '../providers/storageProvider';
import { CacheService, VaultCacheMove } from './cacheService';
import { resolveCacheRoot, VaultIdentity } from '../platform/cacheLocation';

export interface RegisterFileInput {
  destinationFolder: string;
  documentType: DocumentType;
  filePath: string;
  shareLink: boolean;
  title: string;
  uploadFilename: string;
}

export interface RegisterFileResult {
  link: string;
  notePath: string;
  remotePath: string;
  storageFolder: string;
}

export interface OpenExternalFileOptions {
  /** Download again even when storage reports the same version as the cached copy. */
  forceRefresh?: boolean;
}

export interface OpenExternalFileResult {
  /** True when the cached copy was used without downloading. */
  cacheHit: boolean;
  /** Where an edited cached copy was moved (in the cache's "Kept edits" folder) before a newer version replaced it. */
  keptLocalCopy: string | null;
  opened: string;
  /** True when a cached copy existed but a newer version (or a forced refresh) replaced it. */
  refreshed: boolean;
  /** True when storage had a newer version but downloading it failed, so the cached copy was used, unchanged. */
  refreshFailed: boolean;
  /** True when storage could not be asked for the file's version, so the cached copy was used. */
  remoteCheckFailed: boolean;
  /** True when, in either case above, storage said the file is no longer there. */
  remoteMissing: boolean;
  remotePath: string;
}

const STORAGE_ERROR_TEXT: Record<StorageErrorKind, string> = {
  missing: 'not in storage',
  'signed-out': 'signed out of storage',
  unavailable: 'storage unreachable',
};

/**
 * A storage failure described only by its kind. Provider errors carry the tool's path, its arguments and the
 * storage path, so they are not passed on to notices or the console.
 */
export class StorageError extends Error {
  constructor(readonly kind: StorageErrorKind) {
    super(`Storage failed: ${STORAGE_ERROR_TEXT[kind]}.`);
    this.name = 'StorageError';
  }
}

const REMOTE_ROOT_NEEDED = 'Set Remote root in Settings → File Externalizer first: this note stores its path relative to it.';

export interface ValidationResult {
  changed: number;
  /** Notes that couldn't be checked: storage errors, and notes counted in needsRemoteRoot. */
  errors: number;
  found: number;
  missing: number;
  /** Notes with relative paths skipped because this computer has no remote root. */
  needsRemoteRoot: number;
}

export interface FileExternalizerServiceOptions {
  /** The cache location chosen on this computer (Obsidian's per-computer storage); empty for the default. */
  cacheLocation?: string;
  /** A cache folder to use as it is, skipping the checks on a chosen location. For tests. */
  cacheRoot?: string;
}

export class FileExternalizerService {
  readonly provider: StorageProvider;
  private readonly inProgress = new Map<string, Promise<unknown>>();

  constructor(
    private readonly app: App,
    private readonly settings: FileExternalizerSettings = DEFAULT_SETTINGS,
    provider?: StorageProvider,
    private readonly options: FileExternalizerServiceOptions = {},
  ) {
    this.provider = provider || new ProtonDriveCliProvider({ cliPath: settings.protonCliPath });
  }

  /** This vault's cache folder on this computer: the location chosen here, or the default. Never in the vault. */
  cacheRoot(): string {
    if (this.options.cacheRoot) return this.options.cacheRoot;
    return resolveCacheRoot(this.options.cacheLocation ?? '', vaultIdentity(this.app));
  }

  keptEditsFolder(): string {
    return this.cache().keptEditsRoot();
  }

  /**
   * Moves the cache folder versions before 0.4.0 kept inside the vault (the old "Cache folder" setting) into the
   * cache folder outside it. Returns null when there is nothing to move.
   */
  async moveVaultCache(): Promise<(VaultCacheMove & { from: string; to: string }) | null> {
    const folder = legacyCacheFolder(this.settings.cacheFolder, this.settings.externalNotesFolder);
    if (!folder) return null;
    const vaultPath = getVaultPath(this.app);
    const from = path.join(vaultPath, folder);
    // Every folder on the way must be a real folder inside the vault, never a link to somewhere else.
    let current = vaultPath;
    for (const part of folder.split('/')) {
      current = path.join(current, part);
      if (!fs.existsSync(current)) return null;
      if (fs.lstatSync(current).isSymbolicLink()) return null;
    }
    const moved = await this.cache().adoptVaultCache(from, path.normalize(folder));
    return moved && { ...moved, from: folder, to: this.cacheRoot() };
  }

  async checkSetup(): Promise<SetupStatus> {
    if (!this.provider.checkSetup) {
      return { ready: true, checks: [{ label: 'Storage provider', ok: true, detail: 'No setup checks for this provider.' }] };
    }
    return this.provider.checkSetup(this.settings.remoteRoot);
  }

  async login(onUrl?: (url: string) => void): Promise<LoginResult> {
    if (!this.provider.login) throw new Error('This storage provider has no sign-in step.');
    return this.provider.login(onUrl);
  }

  async registerFile(input: RegisterFileInput): Promise<RegisterFileResult> {
    if (!this.settings.remoteRoot) throw new Error('File Externalizer remote root is not configured.');
    const vaultPath = getVaultPath(this.app);
    const localFile = path.resolve(input.filePath);
    if (!fs.existsSync(localFile)) throw new Error(`File not found: ${localFile}`);

    const date = new Date().toISOString().slice(0, 10);
    const title = slugTitle(input.title || defaultTitleForFile(localFile));
    const uploadFilename = normalizeUploadFilename(input.uploadFilename, localFile);
    const documentType = normalizeDocumentType(input.documentType, this.settings.documentTypes);
    const remoteFolder = input.destinationFolder;
    const remotePath = joinRemotePath(remoteFolder, uploadFilename);
    // Refuses a destination whose cache path would leave the cache folder before anything is uploaded. Later cache
    // writes can still fail after the upload; the file is then in storage without a note.
    const cache = this.cache();
    cache.assertInsideCache(cache.cachePathForRemote(remotePath));

    const uploaded = await this.provider.uploadFile({
      localPath: localFile,
      remoteFolder,
      remoteName: uploadFilename,
    });

    await cache.seedFromLocalFile(localFile, remotePath, uploaded.modifiedTime);

    const noteFolder = externalFileNoteFolder(this.settings.externalNotesFolder, documentType, this.settings.documentTypes);
    await this.app.vault.createFolder(noteFolder).catch(() => undefined);
    const noteRel = await uniqueMarkdownPath(this.app, path.posix.join(noteFolder, `${title}.md`));
    const size = fs.statSync(localFile).size;
    const note = buildExternalFileNote({
      title,
      documentType,
      provider: this.settings.provider,
      remoteFolder: toNoteRemotePath(remoteFolder, this.settings.remoteRoot),
      remotePath: toNoteRemotePath(remotePath, this.settings.remoteRoot),
      shareLink: input.shareLink ? 'pending' : 'none',
      originalFilename: path.basename(localFile),
      uploadFilename,
      size,
      contextType: deriveContextType(remoteFolder, this.settings.remoteRoot, this.settings.contextTypes),
      contextName: deriveContextName(remoteFolder, this.settings.remoteRoot),
      date,
    }, this.settings.documentTypes);

    const created = await this.app.vault.create(noteRel, note);
    return {
      link: `[[${created.basename}]]`,
      notePath: path.join(vaultPath, created.path),
      remotePath,
      storageFolder: remoteFolder,
    };
  }

  /**
   * Opens a note's file from the cache, downloading it first when it is not cached or when storage
   * has a newer version. A cached copy that was edited locally is moved aside, never overwritten.
   */
  async openExternalFile(note: TFile, open = true, options: OpenExternalFileOptions = {}): Promise<OpenExternalFileResult> {
    const text = await this.app.vault.read(note);
    const fm = parseFrontmatter(text);
    if (!(fm.remote_path || fm.proton_path)) throw new Error('Active note has no remote_path property.');
    if (needsRemoteRoot(notePathsAreRelative(fm), this.settings.remoteRoot)) throw new Error(REMOTE_ROOT_NEEDED);
    const remotePath = noteFullPaths(fm, this.settings.remoteRoot).remote;
    // Opens of the same file run one after another, so one never mistakes the other's fresh download for an edit.
    return this.oneAtATime(remotePath, () => this.openRemoteFile(remotePath, open, options));
  }

  private async oneAtATime<T>(key: string, work: () => Promise<T>): Promise<T> {
    const previous = this.inProgress.get(key) ?? Promise.resolve();
    const run = previous.catch(() => undefined).then(work);
    this.inProgress.set(key, run);
    try {
      return await run;
    } finally {
      if (this.inProgress.get(key) === run) this.inProgress.delete(key);
    }
  }

  private async openRemoteFile(remotePath: string, open: boolean, options: OpenExternalFileOptions): Promise<OpenExternalFileResult> {
    const cache = this.cache();
    const cachePath = cache.cachePathForRemote(remotePath);
    const result: OpenExternalFileResult = {
      cacheHit: false,
      keptLocalCopy: null,
      opened: cachePath,
      refreshed: false,
      refreshFailed: false,
      remoteCheckFailed: false,
      remoteMissing: false,
      remotePath,
    };

    cache.assertInsideCache(cachePath);
    const cached = fs.existsSync(cachePath);
    const useCache = (why: 'check' | 'download', error: unknown): OpenExternalFileResult => {
      // Offline, signed out, or the file is gone from storage: the cached copy is still useful.
      const kind = this.errorKind(error);
      result.remoteMissing = kind === 'missing';
      // A fixed description only: provider errors carry the tool's path and the storage path.
      console.warn(`File Externalizer could not ${why === 'check' ? 'check for a newer version' : 'download the newer version'} (${STORAGE_ERROR_TEXT[kind]}); opened the cached copy.`);
      result.cacheHit = true;
      result.remoteCheckFailed = why === 'check';
      result.refreshFailed = why === 'download';
      if (open) openFile(cachePath);
      return result;
    };

    // The version in storage, read before downloading: if it changes during the download, the next open sees a
    // newer time than the one recorded and downloads again, instead of trusting bytes it can't match to a version.
    let remoteTime: string;
    try {
      remoteTime = (await this.provider.stat(remotePath)).modifiedTime;
    } catch (error) {
      if (!cached || options.forceRefresh) throw new StorageError(this.errorKind(error));
      return useCache('check', error);
    }

    if (cached) {
      const entry = cache.readIndex()[remotePath];
      if (!options.forceRefresh && entry && sameTime(entry.remoteTime, remoteTime)) {
        result.cacheHit = true;
        if (open) openFile(cachePath);
        return result;
      }
    }

    // Download beside the cache first; the cached file stays as it is until the new one is ready.
    const tempDir = cache.makeTempDir();
    try {
      let downloaded: string;
      try {
        downloaded = (await this.provider.downloadFile(remotePath, tempDir)).path;
      } catch (error) {
        if (!cached || options.forceRefresh) throw new StorageError(this.errorKind(error));
        return useCache('download', error);
      }
      // Checked now, right before replacing, so an edit saved during the download is kept too.
      result.refreshed = fs.existsSync(cachePath);
      const sha256 = await cache.fingerprint(downloaded);
      result.keptLocalCopy = await cache.replace(remotePath, cachePath, downloaded, tempDir);
      await cache.recordEntry(remotePath, cachePath, remoteTime, sha256);
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
    if (open) openFile(cachePath);
    return result;
  }

  async renameFolder(oldPath: string, newName: string): Promise<number> {
    // Without a root, notes with relative paths couldn't be matched, so storage would change and they wouldn't.
    if (!this.settings.remoteRoot) throw new Error('File Externalizer remote root is not configured.');
    await this.provider.renameFolder(oldPath, newName);
    const newPath = joinRemotePath(parentRemotePath(oldPath, this.settings.remoteRoot), newName);
    const changed = await this.updateVaultPathReferences(oldPath, newPath);
    // Storage and the notes have changed by now; a cache problem only means some files download again.
    await Promise.resolve().then(() => this.cache().remapFolder(oldPath, newPath)).catch(warnCacheCleanup);
    return changed;
  }

  async trashFolder(folderPath: string): Promise<number> {
    if (!this.settings.remoteRoot) throw new Error('File Externalizer remote root is not configured.');
    await this.provider.trashFolder(folderPath);
    // The folder is gone from storage, so its notes are marked missing even if clearing the cache fails.
    await Promise.resolve().then(() => this.cache().removeFolder(folderPath)).catch(warnCacheCleanup);
    return this.markDeletedFolderNotes(folderPath);
  }

  async updateVaultPathReferences(oldPath: string, newPath: string): Promise<number> {
    const today = new Date().toISOString().slice(0, 10);
    let changed = 0;
    for (const file of this.app.vault.getMarkdownFiles()) {
      const text = await this.app.vault.read(file);
      const fm = parseFrontmatter(text);
      // External-file notes may hold paths relative to the remote root, so they are checked even
      // when the full path does not appear in their text.
      let updated: string;
      if (fm.type === 'external-file') {
        updated = updateExternalFileTextForFolderRename(text, oldPath, newPath, today, this.settings.remoteRoot, this.settings.contextTypes);
      } else if (text.includes(oldPath)) {
        updated = replacePathPrefix(text, oldPath, newPath);
      } else {
        continue;
      }
      if (updated !== text) {
        await this.app.vault.modify(file, updated);
        changed += 1;
      }
    }
    return changed;
  }

  async markDeletedFolderNotes(folderPath: string): Promise<number> {
    const today = new Date().toISOString().slice(0, 10);
    let changed = 0;
    for (const file of this.app.vault.getMarkdownFiles()) {
      const text = await this.app.vault.read(file);
      const updated = markExternalFileTextMissing(
        text, folderPath, today, 'External storage folder moved to trash', this.settings.remoteRoot,
      );
      if (updated !== text) {
        await this.app.vault.modify(file, updated);
        changed += 1;
      }
    }
    return changed;
  }

  async validateExternalFileNotes(): Promise<ValidationResult> {
    let found = 0;
    let missing = 0;
    let errors = 0;
    let changed = 0;
    let needsRoot = 0;
    const today = new Date().toISOString().slice(0, 10);

    for (const file of this.app.vault.getMarkdownFiles()) {
      const text = await this.app.vault.read(file);
      const fm = parseFrontmatter(text);
      if (fm.type !== 'external-file' || !(fm.remote_path || fm.proton_path)) continue;
      if (needsRemoteRoot(notePathsAreRelative(fm), this.settings.remoteRoot)) {
        // Asking storage for a bare relative path would wrongly report the file missing.
        errors += 1;
        needsRoot += 1;
        continue;
      }
      const remotePath = noteFullPaths(fm, this.settings.remoteRoot).remote;
      try {
        await this.provider.stat(remotePath);
        found += 1;
      } catch (error) {
        const kind = this.errorKind(error);
        if (kind !== 'missing') {
          errors += 1;
          console.warn(`Could not validate ${file.path} (${STORAGE_ERROR_TEXT[kind]}).`);
          continue;
        }
        missing += 1;
        const updated = markExternalFileTextMissing(
          text, remotePath, today, 'External file not found during validation', this.settings.remoteRoot,
        );
        if (updated !== text) {
          await this.app.vault.modify(file, updated);
          changed += 1;
        }
      }
    }

    if (needsRoot) console.warn(`File Externalizer skipped ${needsRoot} notes: ${REMOTE_ROOT_NEEDED}`);
    return { found, missing, changed, errors, needsRemoteRoot: needsRoot };
  }

  async openCreatedNote(absoluteNotePath: string): Promise<void> {
    const vaultPath = getVaultPath(this.app);
    const rel = vaultRelativePath(vaultPath, absoluteNotePath);
    const file = this.app.vault.getAbstractFileByPath(rel);
    if (file instanceof Object && 'extension' in file) {
      await this.app.workspace.getLeaf(false).openFile(file as TFile);
    }
  }

  private errorKind(error: unknown): StorageErrorKind {
    return this.provider.classifyError?.(error) ?? 'unavailable';
  }

  private cache(): CacheService {
    return new CacheService(this.cacheRoot(), this.settings.remoteRoot);
  }
}

/**
 * Compares two modified times, as the same text or as the same instant. A time storage didn't report never counts
 * as the same: the file is downloaded again rather than trusted.
 */
function sameTime(a: string, b: string): boolean {
  if (!a || !b) return false;
  if (a === b) return true;
  const left = Date.parse(a);
  const right = Date.parse(b);
  return !Number.isNaN(left) && !Number.isNaN(right) && left === right;
}

/**
 * The old in-vault cache folder from the pre-0.4.0 setting, as a clean vault-relative path, or null when it can't be
 * a folder the plugin made: empty, the vault itself, outside the vault, Obsidian's or git's own folder, or a folder
 * that holds or sits inside the external-notes folder.
 */
export function legacyCacheFolder(setting: string, externalNotesFolder: string): string | null {
  const parts = setting.split(/[\\/]+/).filter((part) => part && part !== '.');
  if (parts.length === 0 || parts.includes('..')) return null;
  if (parts[0] === '.obsidian' || parts[0] === '.git' || parts[0] === '.trash') return null;
  const folder = parts.join('/');
  const notes = externalNotesFolder.split(/[\\/]+/).filter((part) => part && part !== '.').join('/');
  if (notes && (folder === notes || notes.startsWith(`${folder}/`) || folder.startsWith(`${notes}/`))) return null;
  return folder;
}

function warnCacheCleanup(error: unknown): void {
  const code = (error as NodeJS.ErrnoException)?.code;
  console.warn(`File Externalizer could not update its cache folder${code ? ` (${code})` : ''}; the files will download again when opened.`);
}

function vaultIdentity(app: App): VaultIdentity {
  const vaultPath = getVaultPath(app);
  const id = (app as App & { appId?: unknown }).appId;
  return { id: typeof id === 'string' ? id : '', name: app.vault.getName?.() ?? path.basename(vaultPath), path: vaultPath };
}

export function openFile(filePath: string): void {
  if (process.platform === 'darwin') {
    spawnSync(fs.existsSync('/usr/bin/open') ? '/usr/bin/open' : 'open', [filePath], { stdio: 'ignore' });
    return;
  }
  if (process.platform === 'win32') {
    spawnSync('cmd', ['/c', 'start', '', filePath], { stdio: 'ignore' });
    return;
  }
  spawnSync('xdg-open', [filePath], { stdio: 'ignore' });
}
