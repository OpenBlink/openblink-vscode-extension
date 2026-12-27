/*
 * SPDX-License-Identifier: BSD-3-Clause
 * SPDX-FileCopyrightText: Copyright (c) 2026 OpenBlink All Rights Reserved.
 */

import * as assert from 'assert';
import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { parse } from 'jsonc-parser';
import { prepareMcpConfig } from '../../mcp-config-installer';

suite('MCP configuration', () => {
  const entry = { type: 'stdio' as const, command: 'node', args: ['server.js'], env: {} };

  test('preserves JSONC comments and other servers', () => {
    const { content, replacing } = prepareMcpConfig(
      '{\n  // keep this server\n  "servers": { "existing": { "command": "other" }, },\n}', entry,
    );
    assert.strictEqual(replacing, false);
    assert.match(content, /\/\/ keep this server/);
    assert.deepStrictEqual(parse(content, [], { allowTrailingComma: true }), {
      servers: { existing: { command: 'other' }, openblink: entry },
    });
    assert.strictEqual(prepareMcpConfig(content, entry).replacing, true);
    assert.deepStrictEqual(parse(prepareMcpConfig('{}', entry).content), { servers: { openblink: entry } });
  });

  test('refuses to produce replacement content for malformed or incompatible configs', () => {
    for (const invalid of ['', '{"servers":', '{"servers":[]}', 'null']) {
      assert.throws(() => prepareMcpConfig(invalid, entry));
    }
  });
});

async function waitForCommand(dir: string): Promise<{ requestId: string }> {
  const commandPath = join(dir, 'command.json');
  for (let attempt = 0; attempt < 100; attempt++) {
    const command = await fs.readFile(commandPath, 'utf8').catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') { throw error; }
      return undefined;
    });
    if (command) { return JSON.parse(command); }
    await delay(20);
  }
  assert.fail('MCP command did not arrive');
}

suite('MCP IPC', () => {
  let dir: string;
  let client: Client;

  setup(async () => {
    dir = await fs.mkdtemp(join(tmpdir(), 'openblink-mcp-test-'));
    client = new Client({ name: 'openblink-test', version: '1.0.0' });
    await client.connect(new StdioClientTransport({
      command: process.execPath,
      args: [resolve(__dirname, '../../mcp-server.js')],
      env: { OPENBLINK_IPC_DIR: dir, ELECTRON_RUN_AS_NODE: '1' },
      stderr: 'pipe',
    }));
  });

  teardown(async () => {
    try {
      await client.close();
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  test('treats missing and malformed status as unavailable', async () => {
    const readStatus = () => client.callTool({ name: 'get_device_info', arguments: {} });
    assert.deepStrictEqual((await readStatus()).structuredContent, { available: false });
    for (const invalid of ['{', '{}', '{"connection":{"state":"connected","mtu":"bad"}}']) {
      await fs.writeFile(join(dir, 'status.json'), invalid);
      assert.deepStrictEqual((await readStatus()).structuredContent, { available: false });
    }
    const connection = { state: 'connected', deviceName: 'Fixture', deviceId: 'fixture', mtu: 64 };
    await fs.writeFile(join(dir, 'status.json'), JSON.stringify({ connection }));
    assert.deepStrictEqual((await readStatus()).structuredContent, { available: true, ...connection });
  });

  test('serializes concurrent commands and ignores a malformed matching result', async () => {
    const scan = () => client.callTool({ name: 'scan_devices', arguments: {} });
    const first = scan();
    const firstCommand = await waitForCommand(dir);
    const second = scan();
    const resultPath = join(dir, 'command-result.json');
    await fs.writeFile(resultPath, JSON.stringify({ requestId: firstCommand.requestId, success: 'yes' }));
    await delay(350);
    assert.deepStrictEqual(await waitForCommand(dir), firstCommand);
    assert.ok(await fs.stat(resultPath));
    await fs.unlink(join(dir, 'command.json'));

    const device = { id: 'one', name: 'First' };
    await fs.writeFile(resultPath, JSON.stringify({ requestId: firstCommand.requestId, success: true, devices: [device] }));
    assert.deepStrictEqual((await first).structuredContent, { success: true, devices: [device] });

    const secondCommand = await waitForCommand(dir);
    assert.notStrictEqual(secondCommand.requestId, firstCommand.requestId);
    await fs.unlink(join(dir, 'command.json'));
    await fs.writeFile(resultPath, JSON.stringify({ requestId: secondCommand.requestId, success: true, devices: [] }));
    assert.deepStrictEqual((await second).structuredContent, { success: true, devices: [] });
  });
});
