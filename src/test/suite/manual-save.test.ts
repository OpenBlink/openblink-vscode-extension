/*
 * SPDX-License-Identifier: BSD-3-Clause
 * SPDX-FileCopyrightText: Copyright (c) 2026 OpenBlink All Rights Reserved.
 */

import * as assert from 'assert';
import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import * as vscode from 'vscode';
import { buildAndBlink } from '../../build-pipeline';
import { initCompiler } from '../../compiler';
import { ExtensionState } from '../../extension-state';
import { ManualSaveMarkers } from '../../manual-save';
import { MetricsTreeProvider } from '../../ui-manager';

suite('Manual save', () => {
  test('flashes a queued save to the slot selected when it was queued', async () => {
    await initCompiler(vscode.Uri.file(resolve(__dirname, '../../..')));
    const dir = await fs.mkdtemp(join(tmpdir(), 'openblink-manual-slot-'));
    const state = new ExtensionState();
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const slots: number[] = [];
    const program = {
      async writeAsync(packet: Buffer) {
        if (packet[1] !== 'P'.charCodeAt(0)) { return; }
        slots.push(packet[6]);
        if (slots.length === 1) {
          started.resolve();
          await release.promise;
        }
      },
    };
    state.bleManager = {
      getProgramCharacteristic: () => program,
      isConnected: true,
      negotiatedMTU: 64,
    } as unknown as ExtensionState['bleManager'];
    state.metricsProvider = new MetricsTreeProvider();
    try {
      const firstFile = vscode.Uri.file(join(dir, 'first.rb'));
      const queuedFile = vscode.Uri.file(join(dir, 'queued.rb'));
      await Promise.all([fs.writeFile(firstFile.fsPath, 'puts 1'), fs.writeFile(queuedFile.fsPath, 'puts 2')]);
      state.currentSlot = 2;
      const first = buildAndBlink(state, firstFile);
      await Promise.race([started.promise, first.then(result => assert.fail(`Transfer did not start: ${result.error}`))]);
      state.currentSlot = 1;
      const queued = buildAndBlink(state, queuedFile, { coalesceSave: true });
      state.currentSlot = 2;
      release.resolve();
      assert.deepStrictEqual(await Promise.all([first, queued]), [{ success: true }, { success: true }]);
      assert.deepStrictEqual(slots, [2, 1]);
      assert.strictEqual(state.currentSlot, 2);
    } finally {
      release.resolve();
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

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
