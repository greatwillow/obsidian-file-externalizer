# File Externalizer

File Externalizer is an Obsidian plugin for registering, opening, caching, and validating files that are stored outside the vault but represented by Markdown notes inside the vault.

The plugin is storage-provider based. The first provider is Proton Drive via the `proton-drive` CLI, but the UI and note model are intentionally independent of Proton.

## Setup on each computer

Nothing secret is stored in the vault. Each person signs in to their storage provider on their own computer.

For Proton Drive:

1. Install the official Proton Drive CLI from https://proton.me/support/drive-cli.
2. Open **Settings → File Externalizer**. The **Setup on this computer** section shows whether the CLI was found, whether you are signed in, and whether the remote root is reachable.
3. Click **Log in to Proton** and finish signing in in your browser.

The CLI is found automatically on `PATH`, in `~/.local/bin`, or in Homebrew's folders. If it lives somewhere else, set **Proton Drive CLI path** in the same settings section. (`PROTON_DRIVE_CLI` is still honored, but Obsidian launched from the Dock usually does not see shell environment variables, so the setting is the reliable option.)

The command **File Externalizer: Check Setup** runs the same checks from the command palette.

## Development

```bash
npm install
npm run build
npm test
```

`main.js` is a build output and is not committed. Install your local build into a vault while developing:

```bash
npm run install:vault -- /path/to/your-vault
```

## Releasing

Releases follow the standard Obsidian plugin layout: each release is a git tag equal to the version (no `v` prefix) with `main.js`, `manifest.json` and `styles.css` attached.

```bash
npm version patch   # or minor / major: bumps package.json, manifest.json and versions.json, commits, and tags
git push --follow-tags
```

Pushing the tag runs `.github/workflows/release.yml`, which tests, builds, checks the tag matches `manifest.json`, and publishes the GitHub release. `versions.json` maps each plugin version to the minimum Obsidian version it needs.

## Installing and updating in Obsidian

File Externalizer is not in Obsidian's community plugin directory yet, so install it with [BRAT](https://github.com/TfTHacker/obsidian42-brat), which installs and updates plugins from their GitHub releases:

1. In Obsidian, go to **Settings → Community plugins → Browse**, then install and enable **BRAT**.
2. Run **BRAT: Add a beta plugin for testing** from the command palette.
3. Enter `https://github.com/greatwillow/obsidian-file-externalizer`, pick the latest version, and tick **Enable after installing the plugin**.

BRAT checks for new releases when Obsidian starts, or when you run **BRAT: Check for updates to all beta plugins**. To stay on one version, pick that version instead of "latest" when adding it. BRAT then treats it as frozen. Updating never touches the vault's `data.json` settings.

Without BRAT, you can install a release from a terminal with the GitHub CLI:

```bash
npm run install:release -- /path/to/your-vault          # latest release
npm run install:release -- /path/to/your-vault 0.2.0    # a specific version
```

## Architecture

- `src/domain`: pure note, path, filename, and frontmatter logic.
- `src/providers`: storage-provider contracts and implementations.
- `src/services`: vault-facing orchestration for notes, cache, and validation.
- `src/ui`: Obsidian modals and picker UI.
- `tests`: Node tests. Domain logic is tested directly; the service is tested against an in-memory Obsidian vault and storage provider (`tests/helpers/fakeObsidian.ts`); the Proton provider is tested against a stand-in `proton-drive` executable written to a temp folder, so no Proton account is needed.

## Configuration

The plugin ships with generic defaults. Each vault configures its own storage root, external-note folder, and document types in `.obsidian/plugins/file-externalizer/data.json` or through the plugin settings UI.

### Where cached files live

Each computer keeps its own cache of the files it opened, outside the vault, so git and vault sync never pick them up:

| System | Default cache folder |
|---|---|
| macOS | `~/Library/Application Support/obsidian-file-externalizer/<vault name> <id>` |
| Windows | `%LOCALAPPDATA%\obsidian-file-externalizer\<vault name> <id>` |
| Linux | `$XDG_DATA_HOME/obsidian-file-externalizer/<vault name> <id>` (by default `~/.local/share/...`) |

These are the systems' folders for an app's own data, which are never cleared automatically. **Cache location (this computer)** in Settings picks another folder, such as one on a larger disk. It is saved on that computer only, not in `data.json`, and must be outside the vault, and either empty or a folder the plugin made. Changing it doesn't move files already cached. The cache folder is created readable only by your own account.

Versions before 0.4.0 kept the cache inside the vault (`File Externalizer Cache` by default). On first start, 0.4.0 moves it out:

```mermaid
flowchart TD
  start["Obsidian starts with 0.4.0"] --> setting{"Is the old Cache folder setting a plain folder in the vault?<br/>Not the vault itself, .obsidian, .git, or the notes folder"}
  setting -- "no" --> skip["Leave the vault alone"]
  setting -- "yes" --> pick["Pick only files the old index records, and the old Kept edits folder"]
  pick --> clash{"Is a file already at that place in the new cache?"}
  clash -- "no" --> move["Move it there, with no edit baseline"]
  clash -- "yes" --> kept["Move it to Kept edits instead"]
  move --> tidy["Remove the old folder if nothing else is left in it"]
  kept --> tidy
```

The move only happens when the old folder holds the plugin's own index. Files the plugin didn't put in that folder (notes, attachments, links) stay where they are. Moved files have no edit baseline, so the plugin treats them as possibly edited and never deletes one. If git tracked the old folder, stop tracking it with `git rm -r --cached` on that folder, then commit.

When you choose a file to register, the plugin guesses its document type from the extension (`.pdf` is Documents, `.png` is Images, `.mp4` is Media, `.zip` is Archives). It only picks a type the vault has configured, otherwise it picks Other, and you can always change it.

## Sharing a vault with a team

```mermaid
flowchart TD
  note["A note in the vault holds the file's path relative to the remote root"] --> git["The note reaches teammates through the vault's sync, for example git"]
  git --> resolve["Each computer adds its own remote root to the path"]
  resolve --> check["Opening the note asks storage for the file's modified time"]
  check --> fresh{"Is the cached copy that version?"}
  fresh -- "yes" --> open["Open the cached copy"]
  fresh -- "no, or not cached yet" --> download["Download into a temporary folder"]
  download --> edited{"Was the cached copy edited here?"}
  edited -- "yes" --> keep["Move it to Kept edits in this computer's cache"]
  edited -- "no" --> replace["Replace the cached copy"]
  keep --> replace
  replace --> open
```

Notes travel with the vault; the files themselves live in the shared storage, and each computer keeps its own cache of the files it opened.

- **Set Remote root on every computer.** Paths in notes (`remote_path`, `storage_folder`) are relative to it, such as `Projects/Acme/plan.pdf`, and the note says so with `paths_relative_to_remote_root: true`. A note then works for everyone even when each person reaches the shared storage through a different root. Without a root, notes with relative paths don't open, and validation skips them instead of marking them missing.
- **Update everyone before anyone registers files.** Versions before 0.4.0 can't read relative paths, so a note registered with 0.4.0 doesn't open for a teammate still on 0.3.0.
- **Notes from earlier versions hold full paths** and have no `paths_relative_to_remote_root` line. Their paths are used exactly as written, so they open only on computers that reach storage through the same root as whoever registered them. A folder rename that touches one switches it to relative paths when both its paths are inside the root.
- **Opening a cached file checks for a newer version.** If storage can't be reached, or the download fails, the cached copy opens unchanged and a notice says why. If the file is gone from storage, the notice says that instead.
- **Edits to cached files are not uploaded.** When a newer version arrives and the cached copy was edited, the edited copy moves to `Kept edits` in this computer's cache folder (run **Show Kept Edits** to open it; in the rare case that a copy can't be kept there, it goes to `Recovered` beside it), named `<name> (local copy YYYY-MM-DD HHmm).<ext>`, before the new version replaces it. A cached file the plugin can't prove unchanged (for example one cached by a version before 0.4.0) is kept too. Renaming or trashing a storage folder never touches `Kept edits`, and only touches cached files the plugin recorded for that folder. Renaming moves them to the new name. Trashing deletes unedited copies and moves edited ones (or ones cached before 0.4.0, which it can't prove unedited) to `Kept edits`.

## Commands

- `File Externalizer: Register File`
- `File Externalizer: Open External File`
- `File Externalizer: Refresh External File`: download the latest version even if the cached copy looks current.
- `File Externalizer: Show Kept Edits`: open this computer's folder of kept edited copies.
- `File Externalizer: Validate External File Notes`
- `File Externalizer: Check Setup`

## License

[MIT](LICENSE)
