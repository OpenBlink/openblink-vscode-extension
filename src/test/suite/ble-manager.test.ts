/*
 * SPDX-License-Identifier: BSD-3-Clause
 * SPDX-FileCopyrightText: Copyright (c) 2026 OpenBlink All Rights Reserved.
 */

import * as assert from 'assert';
import { EventEmitter } from 'node:events';
import { BleManager } from '../../ble-manager';

suite('BLE scanning', () => {
  test('cleans up a failed start and allows a retry', async () => {
    const failure = new Error('scan failed');
    let attempts = 0;
    const adapter = Object.assign(new EventEmitter(), {
      state: 'poweredOn' as const,
      initialized: true,
      scanning: false,
      startScanningAsync: async () => {
        if (++attempts === 1) { throw failure; }
      },
      stopScanningAsync: async () => {},
    });
    const manager = new BleManager(() => adapter);
    const states: boolean[] = [];
    manager.onScanningStateChanged(scanning => states.push(scanning));
    try {
      await assert.rejects(manager.startScan(), error => error === failure);
      assert.strictEqual(manager.isScanning, false);
      assert.strictEqual(adapter.listenerCount('discover'), 0);
      assert.deepStrictEqual(states, [true, false]);

      await manager.startScan();
      assert.strictEqual(attempts, 2);
      assert.strictEqual(adapter.listenerCount('discover'), 1);
      await manager.stopScan();
      assert.strictEqual(adapter.listenerCount('discover'), 0);
      assert.deepStrictEqual(states, [true, false, true, false]);
    } finally {
      await manager.dispose();
    }
  });
});
