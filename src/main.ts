import { Notice, Plugin } from 'obsidian';
import { DEFAULT_SETTINGS, FileExternalizerSettings, normalizeSettings } from './settings';
import fs from 'node:fs';
import { CACHE_LOCATION_KEY, CacheLocationError } from './platform/cacheLocation';
import { findExternalFileNote } from './platform/obsidianVault';
import { FileExternalizerService, openFile, OpenExternalFileResult, StorageError } from './services/fileExternalizerService';
import { RegisterFileModal } from './ui/registerFileModal';
import { FileExternalizerSettingTab } from './ui/settingsTab';

export default class FileExternalizerPlugin extends Plugin {
  settings: FileExternalizerSettings = DEFAULT_SETTINGS;
  private service: FileExternalizerService | null = null;

  async onload(): Promise<void> {
    await this.loadSettings();
    this.rebuildService();
    this.addSettingTab(new FileExternalizerSettingTab(this.app, this));
    this.app.workspace.onLayoutReady(() => { void this.moveVaultCache(); });

    this.addCommand({
      id: 'show-kept-edits',
      name: 'Show Kept Edits',
      callback: () => this.showKeptEditsCommand(),
    });

    this.addCommand({
      id: 'register-file',
      name: 'Register File',
      callback: () => {
        if (!this.service) return;
        new RegisterFileModal(this.app, this.service, this.settings).open();
      },
    });

    this.addCommand({
      id: 'open-external-file',
      name: 'Open External File',
      callback: () => { void this.openExternalFileCommand(); },
    });

    this.addCommand({
      id: 'refresh-external-file',
      name: 'Refresh External File',
      callback: () => { void this.openExternalFileCommand(true); },
    });

    this.addCommand({
      id: 'check-setup',
      name: 'Check Setup',
      callback: () => { void this.checkSetupCommand(); },
    });

    this.addCommand({
      id: 'validate-external-file-notes',
      name: 'Validate External File Notes',
      callback: () => { void this.validateExternalFileNotesCommand(); },
    });
  }

  async loadSettings(): Promise<void> {
    this.settings = normalizeSettings({ ...DEFAULT_SETTINGS, ...await this.loadData() as Partial<FileExternalizerSettings> });
  }

  async saveSettings(): Promise<void> {
    await this.saveData(this.settings);
    this.rebuildService();
  }

  getService(): FileExternalizerService | null {
    return this.service;
  }

  /** The cache location chosen on this computer, kept in Obsidian's per-computer storage, never in data.json. */
  cacheLocation(): string {
    const value: unknown = typeof this.app.loadLocalStorage === 'function' ? this.app.loadLocalStorage(CACHE_LOCATION_KEY) : null;
    if (typeof value === 'string') return value;
    // Saved by an Obsidian before 1.8.7, before an upgrade.
    return window.localStorage.getItem(this.fallbackStorageKey()) ?? '';
  }

  setCacheLocation(value: string): void {
    const trimmed = value.trim();
    // Obsidian before 1.8.7 has no per-vault storage: the browser storage, keyed by vault, is per computer too.
    if (typeof this.app.saveLocalStorage === 'function') this.app.saveLocalStorage(CACHE_LOCATION_KEY, trimmed || null);
    else if (trimmed) window.localStorage.setItem(this.fallbackStorageKey(), trimmed);
    else window.localStorage.removeItem(this.fallbackStorageKey());
    this.rebuildService();
  }

  private fallbackStorageKey(): string {
    const id = (this.app as unknown as { appId?: unknown }).appId;
    return `${CACHE_LOCATION_KEY}:${typeof id === 'string' ? id : this.app.vault.getName()}`;
  }

  /** Settings changes (remote root, CLI path, ...) take effect without restarting Obsidian. */
  private rebuildService(): void {
    this.service = new FileExternalizerService(this.app, this.settings, undefined, { cacheLocation: this.cacheLocation() });
  }

  private async moveVaultCache(): Promise<void> {
    if (!this.service) return;
    try {
      const moved = await this.service.moveVaultCache();
      // Only when something moved, so leftovers don't bring the notice back at every start.
      if (!moved || moved.moved + moved.kept === 0) return;
      const lines = [`File Externalizer moved ${plural(moved.moved + moved.kept, 'cached file')} out of the vault, into this computer's cache folder (see Settings → File Externalizer).`];
      if (moved.kept) lines.push(`${plural(moved.kept, 'file')} that clashed with the new cache went to Kept edits.`);
      if (moved.leftBehind) lines.push(`${plural(moved.leftBehind, 'item')} the plugin didn't put there stayed in the old cache folder, "${moved.from}".`);
      lines.push('If git tracked the old cache folder, stop tracking it with git rm -r --cached on that folder, then commit.');
      new Notice(lines.join('\n'), 0);
    } catch (error) {
      const detail = error instanceof CacheLocationError ? error.message : 'See developer console.';
      new Notice(`File Externalizer could not move its cache out of the vault. ${detail}`, 10000);
      console.error('Moving the cache out of the vault failed:', safeError(error));
    }
  }

  private showKeptEditsCommand(): void {
    if (!this.service) return;
    try {
      const folder = this.service.keptEditsFolder();
      if (!fs.existsSync(folder)) {
        new Notice('No kept edits yet: nothing has been kept on this computer.');
        return;
      }
      openFile(folder);
    } catch (error) {
      new Notice(`Show Kept Edits failed. ${error instanceof Error ? error.message : ''}`, 10000);
    }
  }

  private async checkSetupCommand(): Promise<void> {
    if (!this.service) return;
    const status = await this.service.checkSetup();
    if (status.ready) {
      new Notice('File Externalizer is ready.');
      return;
    }
    const failed = status.checks.filter((check) => !check.ok).map((check) => `${check.label}: ${check.detail}`);
    new Notice(`File Externalizer setup needs attention.\n${failed.join('\n')}\nOpen Settings → File Externalizer to fix it.`, 10000);
  }

  private async openExternalFileCommand(forceRefresh = false): Promise<void> {
    if (!this.service) return;
    const noteFile = findExternalFileNote(this.app);
    if (!noteFile) {
      new Notice('Open an external-file note first.');
      return;
    }

    const commandName = forceRefresh ? 'Refresh External File' : 'Open External File';
    const progress = new Notice(forceRefresh ? 'Downloading the latest version...' : 'Opening external file...', 0);
    await sleep(75);
    try {
      const result = await this.service.openExternalFile(noteFile, true, { forceRefresh });
      progress.hide();
      const important = result.keptLocalCopy || result.remoteCheckFailed || result.refreshFailed;
      new Notice(openResultMessage(result), important ? 10000 : undefined);
    } catch (error) {
      progress.hide();
      // A storage failure is reported by its kind only: the provider's own error names the tool's path and the
      // storage path, which shouldn't end up in a console log someone shares for support.
      const shown = error instanceof StorageError || error instanceof CacheLocationError
        || (error instanceof Error && error.message.startsWith('Set Remote root'));
      new Notice(`${commandName} failed. ${shown ? (error as Error).message : 'See developer console.'}`, 10000);
      console.error(`${commandName} failed:`, safeError(error));
    }
  }

  private async validateExternalFileNotesCommand(): Promise<void> {
    if (!this.service) return;
    const progress = new Notice('Validating external-file notes...', 0);
    await sleep(75);
    try {
      const result = await this.service.validateExternalFileNotes();
      progress.hide();
      const storageErrors = result.errors - result.needsRemoteRoot;
      const rootHint = result.needsRemoteRoot
        ? `\n${plural(result.needsRemoteRoot, 'note')} with relative paths skipped: set Remote root in Settings → File Externalizer.` : '';
      new Notice(`External-file validation complete: ${result.found} found, ${result.missing} missing, ${plural(result.changed, 'note')} updated${storageErrors ? `, ${plural(storageErrors, 'note')} skipped because storage failed` : ''}.${rootHint}`);
    } catch (error) {
      progress.hide();
      new Notice('Validate External File Notes failed. See developer console.');
      console.error('Validate External File Notes failed:', safeError(error));
    }
  }
}

function plural(count: number, word: string): string {
  return `${count} ${word}${count === 1 ? '' : 's'}`;
}

/**
 * What to log for a failure: a storage failure's kind, or a file-system error's code and operation. Neither names
 * the tool's path or a file's path, which can hold the person's account name and private file names.
 */
function safeError(error: unknown): string {
  const fsError = error as NodeJS.ErrnoException;
  if (fsError?.code && fsError.syscall) return `${fsError.code} during ${fsError.syscall}`;
  if (fsError?.code) return String(fsError.code);
  // The plugin's own messages name no paths; anything else is reported by its kind only.
  if (error instanceof StorageError || error instanceof CacheLocationError) return error.message;
  return error instanceof Error ? `${error.name} (details hidden: they can include file paths)` : 'Unknown error';
}

function openResultMessage(result: OpenExternalFileResult): string {
  if (result.remoteMissing) {
    return 'The file is no longer in storage. Opened the cached copy.';
  }
  if (result.remoteCheckFailed) {
    return 'Opened the cached copy. Could not reach storage to check for a newer version.';
  }
  if (result.refreshFailed) {
    return 'Opened the cached copy. Storage has a newer version, but downloading it failed. Try again later.';
  }
  const lines = [
    result.cacheHit ? 'Opened cached external file.'
      : result.refreshed ? 'Downloaded the latest version and opened it.'
        : 'Downloaded and opened external file.',
  ];
  if (result.keptLocalCopy) {
    lines.push(`Your edited copy was kept at "${result.keptLocalCopy}". Run Show Kept Edits to open the folder. Edits to cached files are not uploaded.`);
  }
  return lines.join('\n');
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
