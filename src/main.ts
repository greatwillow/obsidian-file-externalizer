import { Notice, Plugin } from 'obsidian';
import { DEFAULT_SETTINGS, FileExternalizerSettings, normalizeSettings } from './settings';
import { findExternalFileNote } from './platform/obsidianVault';
import { KEPT_EDITS_FOLDER } from './services/cacheService';
import { FileExternalizerService, OpenExternalFileResult } from './services/fileExternalizerService';
import { RegisterFileModal } from './ui/registerFileModal';
import { FileExternalizerSettingTab } from './ui/settingsTab';

export default class FileExternalizerPlugin extends Plugin {
  settings: FileExternalizerSettings = DEFAULT_SETTINGS;
  private service: FileExternalizerService | null = null;

  async onload(): Promise<void> {
    await this.loadSettings();
    this.rebuildService();
    this.addSettingTab(new FileExternalizerSettingTab(this.app, this));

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

  /** Settings changes (remote root, CLI path, ...) take effect without restarting Obsidian. */
  private rebuildService(): void {
    this.service = new FileExternalizerService(this.app, this.settings);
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
      new Notice(openResultMessage(result, this.settings.cacheFolder), important ? 10000 : undefined);
    } catch (error) {
      progress.hide();
      const message = error instanceof Error && error.message.startsWith('Set Remote root') ? error.message : 'See developer console.';
      new Notice(`${commandName} failed. ${message}`, 10000);
      console.error(`${commandName} failed:`, error);
    }
  }

  private async validateExternalFileNotesCommand(): Promise<void> {
    if (!this.service) return;
    const progress = new Notice('Validating external-file notes...', 0);
    await sleep(75);
    try {
      const result = await this.service.validateExternalFileNotes();
      progress.hide();
      const rootHint = result.errors && !this.settings.remoteRoot
        ? '\nNotes with relative paths were skipped: set Remote root in Settings → File Externalizer.' : '';
      new Notice(`External-file validation complete: ${result.found} found, ${result.missing} missing, ${result.changed} notes updated${result.errors ? `, ${result.errors} errors skipped` : ''}.${rootHint}`);
    } catch (error) {
      progress.hide();
      new Notice('Validate External File Notes failed. See developer console.');
      console.error('Validate External File Notes failed:', error);
    }
  }
}

function openResultMessage(result: OpenExternalFileResult, cacheFolder: string): string {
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
    lines.push(`Your edited copy was kept as "${result.keptLocalCopy.split(/[\\/]/).pop()}" in "${cacheFolder}/${KEPT_EDITS_FOLDER}". Edits to cached files are not uploaded.`);
  }
  return lines.join('\n');
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
