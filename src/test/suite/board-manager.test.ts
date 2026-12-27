/*
 * SPDX-License-Identifier: BSD-3-Clause
 * SPDX-FileCopyrightText: Copyright (c) 2026 OpenBlink All Rights Reserved.
 */

import * as assert from 'assert';
import { resolve } from 'node:path';
import * as vscode from 'vscode';
import { getCurrentBoard, loadBoards, restoreConfiguredBoard } from '../../board-manager';

suite('Board configuration', () => {
  test('startup and configuration updates both use the effective board and restore the default', async () => {
    const configuration = () => vscode.workspace.getConfiguration('openblink');
    const previous = configuration().inspect<string>('board');
    const hasWorkspace = !!vscode.workspace.workspaceFolders?.length;
    const target = hasWorkspace ? vscode.ConfigurationTarget.Workspace : vscode.ConfigurationTarget.Global;
    try {
      await configuration().update('board', 'generic', vscode.ConfigurationTarget.Global);
      await configuration().update('board', 'm5stamps3', target);
      assert.strictEqual(configuration().get('board'), 'm5stamps3');
      loadBoards(vscode.Uri.file(resolve(__dirname, '../../..')));
      assert.strictEqual(getCurrentBoard()?.name, 'm5stamps3');
      await configuration().update('board', 'not-a-board', target);
      assert.strictEqual(restoreConfiguredBoard()?.name, 'generic');
    } finally {
      if (hasWorkspace) { await configuration().update('board', previous?.workspaceValue, target); }
      await configuration().update('board', previous?.globalValue, vscode.ConfigurationTarget.Global);
      restoreConfiguredBoard();
    }
  });
});
