/*
 * SPDX-License-Identifier: BSD-3-Clause
 * SPDX-FileCopyrightText: Copyright (c) 2026 OpenBlink All Rights Reserved.
 */

import * as assert from 'assert';
import * as vscode from 'vscode';
import { buildAndBlink } from '../../build-pipeline';
import { ExtensionState } from '../../extension-state';
import { ManualSaveMarkers } from '../../manual-save';

suite('Manual save', () => {
  test('replaces timers per URI and cancels them on consumption and disposal', () => {
    const timers: Array<{ expire: () => void; cancelled: boolean }> = [];
    const markers = new ManualSaveMarkers(expire => {
      const timer = { expire, cancelled: false };
      timers.push(timer);
      return () => { timer.cancelled = true; };
    });
    assert.strictEqual(markers.take('empty'), false);
    markers.mark('file');
    markers.mark('file');
    markers.mark('other');
    assert.strictEqual(timers[0].cancelled, true);
    timers[0].expire();
    assert.strictEqual(markers.take('file'), true);
    assert.strictEqual(timers[1].cancelled, true);
    markers.mark('expire');
    timers[3].expire();
    assert.strictEqual(markers.take('expire'), false);
    markers.dispose();
    assert.strictEqual(timers[2].cancelled, true);
    assert.strictEqual(markers.take('other'), false);
  });

  test('coalesces same-file saves after a failed build without queueing other requests', async () => {
    const state = new ExtensionState();
    const uri = vscode.Uri.parse('openblink-save-test:/example.rb');
    const other = vscode.Uri.parse('openblink-save-test:/other.rb');
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const event = new vscode.EventEmitter<vscode.FileChangeEvent[]>();
    const attempts: string[] = [];
    let contents = 'old';
    const provider = vscode.workspace.registerFileSystemProvider(uri.scheme, {
      onDidChangeFile: event.event,
      watch: () => new vscode.Disposable(() => {}),
      stat: () => ({ type: vscode.FileType.File, ctime: 0, mtime: 0, size: 1 }),
      readFile: async () => {
        const snapshot = contents;
        attempts.push(snapshot);
        if (attempts.length === 1) {
          entered.resolve();
          await release.promise;
        }
        throw new Error(`read: ${snapshot}`);
      },
      readDirectory: () => [],
      createDirectory() {},
      writeFile() {},
      delete() {},
      rename() {},
    });
    try {
      const first = assert.rejects(buildAndBlink(state, uri), /read: old/);
      await entered.promise;
      contents = 'newer';
      const manual = { silent: true, coalesceSave: true };
      const next = assert.rejects(buildAndBlink(state, uri, manual), /read: newest/);
      contents = 'newest';
      const last = assert.rejects(buildAndBlink(state, uri, manual), /read: newest/);
      assert.deepStrictEqual(await buildAndBlink(state, other, manual), { success: false, error: 'Build already in progress' });
      assert.deepStrictEqual(await buildAndBlink(state, uri, { silent: true }), { success: false, error: 'Build already in progress' });
      release.resolve();
      await Promise.all([first, next, last]);
      assert.deepStrictEqual(attempts, ['old', 'newest']);
      assert.strictEqual(state.isBuilding, false);
    } finally {
      release.resolve();
      provider.dispose();
      event.dispose();
    }
  });
});
