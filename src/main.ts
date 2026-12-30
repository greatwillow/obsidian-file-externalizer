import { Notice, Plugin } from 'obsidian';
import { DEFAULT_SETTINGS, FileExternalizerSettings, normalizeSettings } from './settings';
import fs from 'node:fs';
import { CACHE_LOCATION_KEY } from './platform/cacheLocation';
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
    const value: unknown = this.app.loadLocalStorage(CACHE_LOCATION_KEY);
    return typeof value === 'string' ? value : '';
  }

  setCacheLocation(value: string): void {
    this.app.saveLocalStorage(CACHE_LOCATION_KEY, value.trim() || null);
    this.rebuildService();
  }

  /** Settings changes (remote root, CLI path, ...) take effect without restarting Obsidian. */
  private rebuildService(): void {
    this.service = new FileExternalizerService(this.app, this.settings, undefined, { cacheLocation: this.cacheLocation() });
  }

  private async moveVaultCache(): Promise<void> {
    if (!this.service) return;
    try {
      const moved = await this.service.moveVaultCache();
      if (!moved || moved.moved + moved.kept + moved.leftBehind === 0) return;
      const lines = [`File Externalizer moved its cache out of the vault, to ${moved.to}.`];
      if (moved.kept) lines.push(`${plural(moved.kept, 'file')} that clashed with the new cache went to Kept edits.`);
      if (moved.leftBehind) lines.push(`${plural(moved.leftBehind, 'link')} or special files stayed in "${moved.from}"; move or delete them yourself.`);
      lines.push(`If git tracked "${moved.from}", run: git rm -r --cached "${moved.from}" and commit.`);
      new Notice(lines.join('\n'), 0);
    } catch (error) {
      new Notice('File Externalizer could not move its cache out of the vault. See developer console.', 10000);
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
      const shown = error instanceof StorageError || (error instanceof Error && error.message.startsWith('Set Remote root'));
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
      console.error('Validate External File Notes failed:', error);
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
function safeError(error: unknown): unknown {
  if (error instanceof StorageError) return error.message;
  const fsError = error as NodeJS.ErrnoException;
  if (fsError?.code && fsError.syscall) return `${fsError.code} during ${fsError.syscall}`;
  return error;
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
