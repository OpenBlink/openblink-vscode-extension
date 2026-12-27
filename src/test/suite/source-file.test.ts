/*
 * SPDX-License-Identifier: BSD-3-Clause
 * SPDX-FileCopyrightText: Copyright (c) 2026 OpenBlink All Rights Reserved.
 */

import * as assert from 'assert';
import * as vscode from 'vscode';
import { resolveBuildTarget, resolveConfiguredSource, sourceFileSetting } from '../../source-file';

suite('Build source resolution', () => {
  const first = { uri: vscode.Uri.file('/first'), name: 'first', index: 0 };
  const second = { uri: vscode.Uri.file('/second root'), name: 'second', index: 1 };
  const folders = [first, second];
  const source = vscode.Uri.joinPath(second.uri, 'app.rb');
  const fileStat = { type: vscode.FileType.File, ctime: 0, mtime: 0, size: 1 };
  const noStat = async (uri: vscode.Uri) => { throw vscode.FileSystemError.FileNotFound(uri); };
  const assertSecondRoot = (result: Awaited<ReturnType<typeof resolveBuildTarget>>) => {
    assert.ok('uri' in result);
    assert.strictEqual(result.uri.toString(), source.toString());
    if ('folder' in result) { assert.strictEqual(result.folder, second); }
  };

  test('resolves the chosen URI instead of a namesake in the first root', async () => {
    const setting = sourceFileSetting(source, folders);
    const findFolder = (uri: vscode.Uri) => uri.toString() === source.toString() ? second : undefined;
    assertSecondRoot(await resolveConfiguredSource(setting, folders, noStat, findFolder));
    assert.deepStrictEqual(await resolveConfiguredSource(setting, [first], noStat, () => undefined), { reason: 'missing' });
  });

  test('accepts legacy relative paths only when their workspace target is unambiguous', async () => {
    assertSecondRoot(await resolveConfiguredSource('app.rb', [second], noStat));
    assert.deepStrictEqual(await resolveConfiguredSource('app.rb', folders, async () => fileStat), { reason: 'ambiguous' });
    assertSecondRoot(await resolveConfiguredSource('app.rb', folders,
      uri => uri.toString() === source.toString() ? Promise.resolve(fileStat) : noStat(uri)));
    assert.deepStrictEqual(await resolveConfiguredSource('app.rb', folders, noStat), { reason: 'missing' });
    await assert.rejects(resolveConfiguredSource('app.rb', folders, async () => { throw vscode.FileSystemError.NoPermissions(); }));
  });

  test('uses the active saved Ruby file, but requires untitled Ruby files to be saved', async () => {
    const missing = () => resolveConfiguredSource('app.rb', []);
    assert.deepStrictEqual(await resolveBuildTarget(undefined, missing), { reason: 'missing' });
    assert.deepStrictEqual(await resolveBuildTarget({ fileName: 'scratch.rb', uri: vscode.Uri.parse('untitled:/scratch.rb') },
      () => assert.fail('Must not fall back for untitled Ruby')), { reason: 'untitled' });
    assert.deepStrictEqual(await resolveBuildTarget({ fileName: source.fsPath, uri: source },
      () => assert.fail('Must use the active Ruby document')), { uri: source });
    assertSecondRoot(await resolveBuildTarget({ fileName: 'notes.txt', uri: vscode.Uri.joinPath(second.uri, 'notes.txt') },
      () => resolveConfiguredSource('app.rb', [second])));
  });
});
