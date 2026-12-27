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

  test('queues distinct manual saves in order and coalesces repeated saves after a failed build', async () => {
    const state = new ExtensionState();
    const uri = vscode.Uri.parse('openblink-save-test:/example.rb');
    const other = vscode.Uri.parse('openblink-save-test:/other.rb');
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const event = new vscode.EventEmitter<vscode.FileChangeEvent[]>();
    const attempts: string[] = [];
    const paths: string[] = [];
    let contents = 'old';
    const provider = vscode.workspace.registerFileSystemProvider(uri.scheme, {
      onDidChangeFile: event.event,
      watch: () => new vscode.Disposable(() => {}),
      stat: () => ({ type: vscode.FileType.File, ctime: 0, mtime: 0, size: 1 }),
      readFile: async file => {
        const snapshot = contents;
        attempts.push(snapshot);
        paths.push(file.path);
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
      const nextFile = assert.rejects(buildAndBlink(state, other, manual), /read: newest/);
      const nextFileAgain = assert.rejects(buildAndBlink(state, other, manual), /read: newest/);
      const remaining = Array.from({ length: 14 }, (_, index) =>
        assert.rejects(buildAndBlink(state, uri.with({ path: `/${index}.rb` }), manual), /read: newest/));
      const overflow = await buildAndBlink(state, uri.with({ path: '/overflow.rb' }), manual);
      assert.strictEqual(overflow.success, false);
      assert.ok(overflow.error);
      assert.deepStrictEqual(await buildAndBlink(state, uri, { silent: true }), { success: false, error: 'Build already in progress' });
      release.resolve();
      await Promise.all([first, next, last, nextFile, nextFileAgain, ...remaining]);
      assert.deepStrictEqual(attempts, ['old', ...Array(16).fill('newest')]);
      assert.deepStrictEqual(paths.slice(0, 3), [uri.path, uri.path, other.path]);
      assert.ok(!paths.includes('/overflow.rb'));
      assert.strictEqual(state.isBuilding, false);
    } finally {
      release.resolve();
      provider.dispose();
      event.dispose();
    }
  });
});
