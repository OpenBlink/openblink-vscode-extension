/*
 * SPDX-License-Identifier: BSD-3-Clause
 * SPDX-FileCopyrightText: Copyright (c) 2026 OpenBlink All Rights Reserved.
 */

import * as assert from 'assert';
import { EventEmitter } from 'node:events';
import { BleManager } from '../../ble-manager';
import { BLE_CONSTANTS } from '../../types';

suite('BLE scanning', () => {
  test('cancels adapter initialization immediately on disposal', async () => {
    const adapter = Object.assign(new EventEmitter(), {
      state: 'unknown' as const,
      initialized: false,
      scanning: false,
      async startScanningAsync() { this.scanning = true; },
      async stopScanningAsync() { this.scanning = false; },
    });
    const manager = new BleManager(() => adapter);
    const scan = manager.startScan();
    assert.strictEqual(adapter.listenerCount('stateChange'), 1);
    await manager.dispose();
    assert.strictEqual(adapter.listenerCount('stateChange'), 0);
    await scan;
    assert.strictEqual(adapter.scanning, false);
  });

  test('stops an active scan and does not restart after disposal', async () => {
    const adapter = Object.assign(new EventEmitter(), {
      state: 'poweredOn' as const,
      initialized: true,
      scanning: false,
      async startScanningAsync() { this.scanning = true; },
      async stopScanningAsync() { this.scanning = false; },
    });
    const manager = new BleManager(() => adapter);
    await manager.startScan();
    assert.strictEqual(adapter.scanning, true);
    await manager.dispose();
    await manager.startScan();
    assert.strictEqual(manager.isScanning, false);
    assert.strictEqual(adapter.scanning, false);
    assert.strictEqual(adapter.listenerCount('discover'), 0);
  });

  test('stops a scan that finishes starting after disposal', async () => {
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const adapter = Object.assign(new EventEmitter(), {
      state: 'poweredOn' as const,
      initialized: true,
      scanning: false,
      async startScanningAsync() {
        started.resolve();
        await release.promise;
        this.scanning = true;
      },
      async stopScanningAsync() { this.scanning = false; },
    });
    const manager = new BleManager(() => adapter);
    const scan = manager.startScan();
    await started.promise;
    await manager.dispose();
    release.resolve();
    await scan;
    assert.strictEqual(manager.isScanning, false);
    assert.strictEqual(adapter.scanning, false);
    assert.strictEqual(adapter.listenerCount('discover'), 0);
  });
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

suite('BLE connection ownership', () => {
  test('decodes split console UTF-8 but discards unfinished bytes on disconnect', async () => {
    const adapter = Object.assign(new EventEmitter(), {
      state: 'poweredOn' as const, initialized: true, scanning: false,
      startScanningAsync: async () => {}, stopScanningAsync: async () => {},
    });
    const make = (id: string) => {
      const consoleChar = Object.assign(new EventEmitter(), {
        uuid: BLE_CONSTANTS.OPENBLINK_CONSOLE_CHARACTERISTIC_UUID, subscribeAsync: async () => {},
      });
      return Object.assign(new EventEmitter(), {
        id, consoleChar, advertisement: { localName: id }, mtu: 23, state: 'disconnected',
        async connectAsync() { this.state = 'connected'; },
        async disconnectAsync() { this.state = 'disconnected'; },
        async discoverSomeServicesAndCharacteristicsAsync() {
          return { characteristics: [
            consoleChar,
            { uuid: BLE_CONSTANTS.OPENBLINK_PROGRAM_CHARACTERISTIC_UUID },
            { uuid: BLE_CONSTANTS.OPENBLINK_MTU_CHARACTERISTIC_UUID, readAsync: async () => Buffer.from([23, 0]) },
          ] };
        },
      });
    };
    const first = make('first');
    const second = make('second');
    const manager = new BleManager(() => adapter);
    const output: string[] = [];
    manager.onConsoleOutput(text => output.push(text));
    try {
      await manager.startScan();
      adapter.emit('discover', first);
      adapter.emit('discover', second);
      await manager.connectById(first.id);
      for (const text of ['あ', '😀']) {
        const bytes = Buffer.from(text);
        for (let offset = 1; offset < bytes.length; offset++) {
          first.consoleChar.emit('data', bytes.subarray(0, offset));
          assert.deepStrictEqual(output, []);
          first.consoleChar.emit('data', bytes.subarray(offset));
          assert.deepStrictEqual(output.splice(0), [text]);
        }
      }
      first.consoleChar.emit('data', Buffer.from([0xf0, 0x9f]));
      await manager.disconnect();
      await manager.connectById(second.id);
      first.consoleChar.emit('data', Buffer.from([0x98, 0x80]));
      second.consoleChar.emit('data', Buffer.from('next'));
      assert.deepStrictEqual(output, ['next']);
    } finally {
      await manager.dispose();
    }
  });

  test('runs one heartbeat per connection and ignores settlement from an old connection', async () => {
    const adapter = Object.assign(new EventEmitter(), {
      state: 'poweredOn' as const, initialized: true, scanning: false,
      startScanningAsync: async () => {}, stopScanningAsync: async () => {},
    });
    const make = (id: string) => {
      const result = Promise.withResolvers<Buffer>();
      let reads = 0;
      const device = Object.assign(new EventEmitter(), {
        id, advertisement: { localName: id }, mtu: 23, state: 'disconnected',
        async connectAsync() { this.state = 'connected'; },
        async disconnectAsync() { this.state = 'disconnected'; },
        async discoverSomeServicesAndCharacteristicsAsync() {
          return { characteristics: [
            Object.assign(new EventEmitter(), { uuid: BLE_CONSTANTS.OPENBLINK_CONSOLE_CHARACTERISTIC_UUID, subscribeAsync: async () => {} }),
            { uuid: BLE_CONSTANTS.OPENBLINK_PROGRAM_CHARACTERISTIC_UUID },
            { uuid: BLE_CONSTANTS.OPENBLINK_MTU_CHARACTERISTIC_UUID, readAsync: async () => { reads++; return result.promise; } },
          ] };
        },
      });
      return { device, result, reads: () => reads };
    };
    const old = make('old');
    const fresh = make('fresh');
    const manager = new BleManager(() => adapter);
    const heartbeat = () => (manager as unknown as { sendHeartbeat(): Promise<void> }).sendHeartbeat();
    const logs: string[] = [];
    manager.onLog(line => logs.push(line));
    try {
      await manager.startScan();
      adapter.emit('discover', old.device);
      adapter.emit('discover', fresh.device);
      await manager.connectById(old.device.id);
      const first = heartbeat();
      await heartbeat();
      assert.strictEqual(old.reads(), 1);
      await manager.disconnect();
      await manager.connectById(fresh.device.id);
      const second = heartbeat();
      old.result.reject(new Error('stale heartbeat'));
      await first;
      await heartbeat();
      assert.strictEqual(fresh.reads(), 1);
      assert.ok(!logs.some(line => line.includes('stale heartbeat')));
      fresh.result.resolve(Buffer.alloc(0));
      await second;
      await heartbeat();
      assert.strictEqual(fresh.reads(), 2);
    } finally {
      old.result.resolve(Buffer.alloc(0));
      fresh.result.resolve(Buffer.alloc(0));
      await manager.dispose();
    }
  });

  for (const reconnect of [false, true]) {
    test(reconnect ? 'manual connect releases a superseded automatic reconnect'
      : 'superseded discovery cannot disconnect or overwrite the new connection', async () => {
      const adapter = Object.assign(new EventEmitter(), {
        state: 'poweredOn' as const, initialized: true, scanning: false,
        startScanningAsync: async () => {}, stopScanningAsync: async () => {},
      });
      const makeDevice = (id: string, mtu: number, waitForDiscovery?: () => Promise<void>) => {
        const consoleChar = Object.assign(new EventEmitter(), {
          uuid: BLE_CONSTANTS.OPENBLINK_CONSOLE_CHARACTERISTIC_UUID,
          subscribeAsync: async () => {},
        });
        const program = { uuid: BLE_CONSTANTS.OPENBLINK_PROGRAM_CHARACTERISTIC_UUID };
        const mtuChar = {
          uuid: BLE_CONSTANTS.OPENBLINK_MTU_CHARACTERISTIC_UUID,
          readAsync: async () => Buffer.from([mtu, 0]),
        };
        const emitter = new EventEmitter();
        return Object.assign(emitter, {
          id, mtu, advertisement: { localName: id }, state: 'disconnected', program, consoleChar,
          async connectAsync() { this.state = 'connected'; },
          async disconnectAsync() { this.state = 'disconnected'; emitter.emit('disconnect'); },
          async discoverSomeServicesAndCharacteristicsAsync() {
            await waitForDiscovery?.();
            return { characteristics: [consoleChar, program, mtuChar] };
          },
        });
      };
      const reachedDiscovery = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      let discoveries = 0;
      const old = makeDevice('old', 23, async () => {
        if (reconnect && ++discoveries === 1) { return; }
        reachedDiscovery.resolve();
        await release.promise;
      });
      const fresh = makeDevice('fresh', 64, async () => {
        if (reconnect) {
          release.resolve();
          assert.strictEqual(old.state, 'disconnected');
        }
      });
      const manager = new BleManager(() => adapter);
      try {
        await manager.startScan();
        adapter.emit('discover', old);
        adapter.emit('discover', fresh);
        let stale: Promise<void> | undefined;
        if (reconnect) {
          await manager.connectById(old.id);
          await old.disconnectAsync();
          assert.strictEqual(manager.connectionState, 'reconnecting');
        } else {
          stale = assert.rejects(manager.connectById(old.id), /superseded/);
        }
        await reachedDiscovery.promise;
        if (!reconnect) { await manager.disconnect(); }
        await manager.connectById(fresh.id);
        release.resolve();
        await stale;
        assert.strictEqual(fresh.state, 'connected');
        assert.strictEqual(manager.deviceId, fresh.id);
        assert.strictEqual(manager.negotiatedMTU, 61);
        assert.strictEqual(manager.getProgramCharacteristic(), fresh.program);
        assert.strictEqual(old.consoleChar.listenerCount('data'), 0);
        assert.strictEqual(old.listenerCount('disconnect'), 0);
        assert.strictEqual(fresh.consoleChar.listenerCount('data'), 1);
      } finally {
        release.resolve();
        await manager.dispose();
      }
    });
  }
});
