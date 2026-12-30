import path from 'node:path';
import { COMMAND_OPEN_EXTERNAL_FILE, DocumentType } from '../constants';
import { normalizeDocumentType } from './documentType';
import { parseFrontmatter, setFrontmatterFields, yamlScalar, yamlString } from './frontmatter';
import {
  deriveContextName,
  deriveContextType,
  descendantOrSame,
  replacePathPrefix,
  resolveNoteRemotePath,
  toNoteRemotePath,
} from './paths';
import { slugTitle } from './filename';

export interface ExternalFileNoteInput {
  contextName: string;
  contextType: string;
  date: string;
  documentType: DocumentType;
  originalFilename: string;
  provider: string;
  /** Relative to the remote root (see toNoteRemotePath). */
  remotePath: string;
  /** Relative to the remote root; empty for the root itself. */
  remoteFolder: string;
  shareLink: string;
  size: number;
  title: string;
  uploadFilename: string;
}

export function externalFileNoteFolder(rootFolder: string, documentType: string, documentTypes: string[]): string {
  return path.posix.join(rootFolder, normalizeDocumentType(documentType, documentTypes));
}

export function buildExternalFileNote(input: ExternalFileNoteInput, documentTypes: string[]): string {
  const title = slugTitle(input.title);
  const documentType = normalizeDocumentType(input.documentType, documentTypes);
  return `---
title: ${title}
type: external-file
status: active
document_type: ${yamlScalar(documentType)}
storage: external
storage_provider: ${input.provider}
storage_folder: ${yamlString(input.remoteFolder)}
remote_path: ${yamlString(input.remotePath)}
share_link: ${input.shareLink === 'none' ? 'none' : yamlString(input.shareLink)}
original_filename: ${yamlString(input.originalFilename)}
upload_filename: ${yamlString(input.uploadFilename)}
file_size_bytes: ${input.size}
context_type: ${input.contextType}
context_name: ${yamlString(input.contextName)}
created: ${input.date}
updated: ${input.date}
---

# ${title}

Stored outside the vault.

${storageFolderLine(input.remoteFolder)}

## Open

\`\`\`meta-bind-button
label: Open External File
style: primary
action:
  type: command
  command: ${COMMAND_OPEN_EXTERNAL_FILE}
\`\`\`

## Summary

-
`;
}

export function updateExternalFileTextForFolderRename(
  text: string,
  oldPath: string,
  newPath: string,
  today: string,
  remoteRoot: string,
  contextTypes: string[],
): string {
  const fm = parseFrontmatter(text);
  const storedRemote = fm.remote_path || fm.proton_path || '';
  const oldStorage = 'storage_folder' in fm ? resolveNoteRemotePath(fm.storage_folder, remoteRoot) : '';
  const oldRemote = storedRemote ? resolveNoteRemotePath(storedRemote, remoteRoot) : '';
  const affected = (oldStorage && descendantOrSame(oldStorage, oldPath)) || (oldRemote && descendantOrSame(oldRemote, oldPath));
  if (!affected) return text;

  // Full paths anywhere in the note (older notes, links in the body) are rewritten in place.
  let replaced = replacePathPrefix(text, oldPath, newPath);
  // The plugin's own storage folder line is written afresh, relative, from the same value as storage_folder,
  // so an older note's line doesn't keep the full path (and the root of whoever renamed the folder).
  replaced = replaced.replace(/^Storage folder: `([^`]*)`$/m, (line, value: string) => {
    const full = resolveNoteRemotePath(value, remoteRoot);
    if (!full) return line;
    const moved = movedPath(full, oldPath, newPath);
    return descendantOrSame(moved, newPath) ? storageFolderLine(toNoteRemotePath(moved, remoteRoot)) : line;
  });

  const newStorage = oldStorage ? movedPath(oldStorage, oldPath, newPath) : '';
  const newRemote = oldRemote ? movedPath(oldRemote, oldPath, newPath) : '';
  const updates = {
    updated: { value: today },
    ...(oldStorage ? { storage_folder: { value: toNoteRemotePath(newStorage, remoteRoot), quote: true } } : {}),
    ...(fm.remote_path ? { remote_path: { value: toNoteRemotePath(newRemote, remoteRoot), quote: true } } : {}),
    ...(!fm.remote_path && fm.proton_path ? { proton_path: { value: toNoteRemotePath(newRemote, remoteRoot), quote: true } } : {}),
    ...(newStorage ? {
      context_type: { value: deriveContextType(newStorage, remoteRoot, contextTypes) },
      context_name: { value: deriveContextName(newStorage, remoteRoot), quote: true },
    } : {}),
  };
  return setFrontmatterFields(replaced, updates);
}

function movedPath(fullPath: string, oldPath: string, newPath: string): string {
  return descendantOrSame(fullPath, oldPath) ? newPath + fullPath.slice(oldPath.length) : fullPath;
}

function storageFolderLine(relativeFolder: string): string {
  return relativeFolder ? `Storage folder: \`${relativeFolder}\`` : 'Storage folder: top folder';
}

export function markExternalFileTextMissing(
  text: string,
  folderOrFilePath: string,
  today: string,
  reason = 'External file not found',
  remoteRoot = '',
): string {
  const fm = parseFrontmatter(text);
  // Only the plugin's own notes: other notes may use storage_folder or status for something else.
  if (fm.type !== 'external-file') return text;
  const storedRemote = fm.remote_path || fm.proton_path || '';
  const storage = 'storage_folder' in fm ? resolveNoteRemotePath(fm.storage_folder, remoteRoot) : '';
  const remote = storedRemote ? resolveNoteRemotePath(storedRemote, remoteRoot) : '';
  const affected = (storage && descendantOrSame(storage, folderOrFilePath)) ||
    (remote && descendantOrSame(remote, folderOrFilePath));
  if (!affected) return text;
  return setFrontmatterFields(text, {
    status: { value: 'missing' },
    updated: { value: today },
    missing_reason: { value: reason, quote: true },
  });
}
