/*
 * SPDX-License-Identifier: BSD-3-Clause
 * SPDX-FileCopyrightText: Copyright (c) 2026 OpenBlink All Rights Reserved.
 */

import * as vscode from 'vscode';
import * as l10n from '@vscode/l10n';
import { applyEdits, modify, parse, ParseError, printParseErrorCode } from 'jsonc-parser';
import * as ui from './ui-manager';
import * as mcpBridge from './mcp-bridge';
import { errorMessage } from './error-utils';

/**
 * @brief Build the OpenBlink MCP server entry for `.vscode/mcp.json`.
 *
 * Uses the VS Code 1.106+ workspace `.vscode/mcp.json` schema, which keys
 * servers under the top-level `servers` property (distinct from the legacy
 * `mcpServers` key used by Windsurf/Cursor/Cline).
 *
 * @param context  The extension context supplying paths.
 * @param ipcDir   Absolute path to the IPC directory to inject.
 */
export function buildMcpServerEntry(context: vscode.ExtensionContext, ipcDir: string): {
  type: 'stdio';
  command: string;
  args: string[];
  env: Record<string, string>;
} {
  const mcpServerPath = vscode.Uri.joinPath(context.extensionUri, 'out', 'mcp-server.js').fsPath;
  return {
    type: 'stdio',
    command: 'node',
    args: [mcpServerPath],
    env: {
      OPENBLINK_IPC_DIR: ipcDir,
      OPENBLINK_EXTENSION_DIR: context.extensionUri.fsPath,
    },
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function prepareMcpConfig(
  source: string,
  entry: ReturnType<typeof buildMcpServerEntry>,
): { content: string; replacing: boolean } {
  const errors: ParseError[] = [];
  const parsed: unknown = parse(source, errors, { allowTrailingComma: true });
  if (errors.length > 0) {
    throw new Error(`${printParseErrorCode(errors[0].error)} at offset ${errors[0].offset}`);
  }
  if (!isRecord(parsed) || (parsed.servers !== undefined && !isRecord(parsed.servers))) {
    throw new Error('Expected an MCP configuration object with an optional servers object');
  }
  const content = applyEdits(source, modify(source, ['servers', 'openblink'], entry, {
    formattingOptions: { insertSpaces: true, tabSize: 2 },
  }));
  return { content, replacing: isRecord(parsed.servers) && Object.hasOwn(parsed.servers, 'openblink') };
}

/**
 * @brief Install the OpenBlink MCP server into `.vscode/mcp.json`.
 *
 * Creates the file if it does not exist. If it already contains other
 * servers, they are preserved; only the `openblink` entry is added or
 * overwritten. This mirrors the behaviour VS Code 1.106+ expects for
 * workspace-level MCP configuration.
 *
 * @param context  The extension context.
 */
export async function installMcpToWorkspace(
  context: vscode.ExtensionContext,
  folders = vscode.workspace.workspaceFolders,
  interaction = {
    pick: (items: Array<vscode.QuickPickItem & { folder: vscode.WorkspaceFolder }>) => vscode.window.showQuickPick(items, {
      placeHolder: l10n.t('Select a workspace folder for the MCP configuration'),
    }),
    confirm: async (message: string) => {
      const overwrite = l10n.t('Overwrite');
      const cancel = l10n.t('Cancel');
      return await vscode.window.showWarningMessage(message, { modal: true }, overwrite, cancel) === overwrite;
    },
    success: (message: string) => { void vscode.window.showInformationMessage(message); },
    error: (message: string) => { void vscode.window.showErrorMessage(message); },
    open: async (uri: vscode.Uri) => { await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(uri)); },
  },
): Promise<void> {
  const ipcDir = mcpBridge.resolveIpcDir(context);
  if (!ipcDir || !folders?.length) {
    interaction.error(
      l10n.t('Cannot generate MCP configuration: no workspace is open. Please open a folder first.'),
    );
    return;
  }

  const workspaceFolder = folders.length === 1 ? folders[0] : (await interaction.pick(folders.map(folder => ({
    label: folder.name,
    description: vscode.Uri.joinPath(folder.uri, '.vscode', 'mcp.json').fsPath,
    folder,
  }))))?.folder;
  if (!workspaceFolder) { return; }

  const mcpConfigUri = vscode.Uri.joinPath(workspaceFolder.uri, '.vscode', 'mcp.json');
  const target = mcpConfigUri.fsPath;
  const newEntry = buildMcpServerEntry(context, ipcDir);

  let source = '{}\n';
  try {
    const raw = await vscode.workspace.fs.readFile(mcpConfigUri);
    source = new TextDecoder().decode(raw);
  } catch (error) {
    if (!(error instanceof vscode.FileSystemError) || error.code !== 'FileNotFound') {
      interaction.error(l10n.t('Failed to update MCP configuration at {0}: {1}', target, errorMessage(error)));
      return;
    }
  }

  try {
    const { content, replacing } = prepareMcpConfig(source, newEntry);

    if (replacing && !await interaction.confirm(l10n.t("The 'openblink' entry already exists in {0}. Overwrite?", target))) { return; }

    // Ensure the .vscode directory exists before writing.
    await vscode.workspace.fs.createDirectory(vscode.Uri.joinPath(workspaceFolder.uri, '.vscode'));
    await vscode.workspace.fs.writeFile(mcpConfigUri, new TextEncoder().encode(content));
    ui.log(`[MCP] Wrote workspace configuration to ${target}`);
  } catch (error) {
    const msg = errorMessage(error);
    ui.log(`[MCP] Failed to write workspace configuration: ${msg}`);
    interaction.error(l10n.t('Failed to update MCP configuration at {0}: {1}', target, msg));
    return;
  }
  interaction.success(l10n.t('OpenBlink MCP server installed to {0}', target));
  try {
    await interaction.open(mcpConfigUri);
  } catch (error) {
    interaction.error(l10n.t('Failed to open MCP configuration at {0}: {1}', target, errorMessage(error)));
  }
}

/**
 * @brief Show a JSON snippet for non-VS Code IDEs (Windsurf/Cursor/Cline).
 *
 * Writes the `mcpServers`-style configuration into a new unsaved editor
 * document so the user can copy it into their IDE's MCP config file.
 *
 * @param context  The extension context.
 * @param ipcDir   Absolute IPC directory path.
 */
export async function showMcpConfigSnippet(context: vscode.ExtensionContext, ipcDir: string): Promise<void> {
  const entry = buildMcpServerEntry(context, ipcDir);
  // The snippet uses the legacy `mcpServers` key expected by Windsurf,
  // Cursor, and Cline.  The `type` field is omitted here because these
  // IDEs default to stdio transport.
  const { type: _type, ...entryWithoutType } = entry;
  const configSnippet = JSON.stringify({
    mcpServers: { openblink: entryWithoutType },
  }, null, 2);

  const doc = await vscode.workspace.openTextDocument({
    content: configSnippet,
    language: 'json',
  });
  await vscode.window.showTextDocument(doc);
  vscode.window.showInformationMessage(
    l10n.t('Copy this MCP server configuration to your IDE\'s MCP config file.'),
  );
}
