/*
 * SPDX-License-Identifier: BSD-3-Clause
 * SPDX-FileCopyrightText: Copyright (c) 2026 OpenBlink All Rights Reserved.
 */

import * as vscode from 'vscode';

const workspaceSourcePrefix = 'workspace:';

export function sourceFileSetting(uri: vscode.Uri, folders: readonly vscode.WorkspaceFolder[]): string {
  return folders.length > 1 ? workspaceSourcePrefix + uri.toString() : vscode.workspace.asRelativePath(uri, false);
}

type SourceResolution =
  | { uri: vscode.Uri; folder: vscode.WorkspaceFolder }
  | { reason: 'missing' | 'ambiguous' };

export function resolveBuildTarget(
  document: Pick<vscode.TextDocument, 'fileName' | 'uri'> | undefined,
  configured: () => Promise<SourceResolution>,
): Promise<{ uri: vscode.Uri } | { reason: 'missing' | 'ambiguous' | 'untitled' }> {
  if (document?.fileName.endsWith('.rb')) {
    return Promise.resolve(document.uri.scheme === 'untitled' ? { reason: 'untitled' } : { uri: document.uri });
  }
  return configured();
}

export async function resolveConfiguredSource(
  source: string,
  folders = vscode.workspace.workspaceFolders,
  stat = (uri: vscode.Uri) => vscode.workspace.fs.stat(uri),
  getFolder = (uri: vscode.Uri) => vscode.workspace.getWorkspaceFolder(uri),
): Promise<SourceResolution> {
  if (!folders?.length || !source) { return { reason: 'missing' }; }
  if (source.startsWith(workspaceSourcePrefix)) {
    const uri = vscode.Uri.parse(source.slice(workspaceSourcePrefix.length));
    const folder = getFolder(uri);
    return folder && uri.path.endsWith('.rb') ? { uri, folder } : { reason: 'missing' };
  }
  if (!source.endsWith('.rb')) { return { reason: 'missing' }; }
  if (folders.length === 1) {
    const folder = folders[0];
    return { uri: vscode.Uri.joinPath(folder.uri, source), folder };
  }
  const matches = (await Promise.all(folders.map(async folder => {
    const uri = vscode.Uri.joinPath(folder.uri, source);
    try {
      return (await stat(uri)).type & vscode.FileType.File ? { uri, folder } : undefined;
    } catch (error) {
      if (error instanceof vscode.FileSystemError && error.code === 'FileNotFound') { return undefined; }
      throw error;
    }
  }))).filter(match => match !== undefined);
  if (matches.length === 1) { return matches[0]; }
  return { reason: matches.length > 1 ? 'ambiguous' : 'missing' };
}
