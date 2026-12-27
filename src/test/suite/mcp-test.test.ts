/*
 * SPDX-License-Identifier: BSD-3-Clause
 * SPDX-FileCopyrightText: Copyright (c) 2026 OpenBlink All Rights Reserved.
 */

import * as assert from 'assert';
import * as fs from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { parse } from 'jsonc-parser';
import * as vscode from 'vscode';
import * as bridge from '../../mcp-bridge';
import { ExtensionState } from '../../extension-state';
import { handleMcpBuildTrigger } from '../../mcp-command-handlers';
import { installMcpToWorkspace, prepareMcpConfig } from '../../mcp-config-installer';
import { resolveContainedFile } from '../../mcp-paths';
import { McpStatusTreeProvider } from '../../ui-manager';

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

  test('installs only into the chosen workspace folder and identifies that path in notifications', async () => {
    const root = await fs.mkdtemp(join(tmpdir(), 'openblink-mcp-config-'));
    const folders = ['first', 'second'].map((name, index) => ({ uri: vscode.Uri.file(join(root, name)), name, index }));
    const target = join(folders[1].uri.fsPath, '.vscode', 'mcp.json');
    const untouched = join(folders[0].uri.fsPath, '.vscode', 'mcp.json');
    const context = { extensionUri: vscode.Uri.file(root), storageUri: vscode.Uri.file(join(root, 'storage')) } as vscode.ExtensionContext;
    const messages: string[] = [];
    const errors: string[] = [];
    let selection: number | undefined;
    const interaction = {
      pick: async (items: { folder: vscode.WorkspaceFolder; description?: string }[]) => {
        assert.strictEqual(items[1].description, target);
        return selection === undefined ? undefined : { ...items[selection], label: 'second' };
      },
      confirm: async (message: string) => { messages.push(message); return false; },
      success: (message: string) => messages.push(message),
      error: (message: string) => errors.push(message),
      open: async (uri: vscode.Uri) => { assert.strictEqual(uri.fsPath, target); },
    };
    try {
      await installMcpToWorkspace(context, folders, interaction);
      await assert.rejects(fs.stat(target), { code: 'ENOENT' });
      selection = 1;
      await installMcpToWorkspace(context, folders, interaction);
      const installed = await fs.readFile(target, 'utf8');
      assert.ok(parse(installed).servers.openblink);
      assert.ok(messages[0].includes(target));
      await assert.rejects(fs.stat(untouched), { code: 'ENOENT' });

      await installMcpToWorkspace(context, folders, interaction);
      assert.ok(messages[1].includes(target));
      assert.strictEqual(await fs.readFile(target, 'utf8'), installed);
      await fs.writeFile(target, '{invalid');
      await installMcpToWorkspace(context, folders, interaction);
      assert.strictEqual(await fs.readFile(target, 'utf8'), '{invalid');
      assert.strictEqual(errors.length, 1);
      assert.ok(errors[0].includes(target));
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});

async function waitForCommand(dir: string, exclude?: string): Promise<{ requestId: string; expiresAt: number }> {
  for (let attempt = 0; attempt < 100; attempt++) {
    const filename = (await fs.readdir(dir)).find(name => /^command-scan_[a-f0-9-]+\.json$/.test(name)
      && name !== `command-${exclude}.json`);
    if (filename) { return JSON.parse(await fs.readFile(join(dir, filename), 'utf8')); }
    await delay(20);
  }
  assert.fail('MCP command did not arrive');
}

const serverPath = resolve(__dirname, '../../mcp-server.js');
const serverEnv = (dir: string) => ({ OPENBLINK_IPC_DIR: dir, ELECTRON_RUN_AS_NODE: '1' });

async function connectClient(dir: string): Promise<Client> {
  const client = new Client({ name: 'openblink-test', version: '1.0.0' });
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: [serverPath], env: serverEnv(dir), stderr: 'pipe',
  }));
  return client;
}

suite('MCP file containment', () => {
  test('allows existing files within the canonical root and rejects missing or outside files', async () => {
    const dir = await fs.mkdtemp(join(tmpdir(), 'openblink-files-'));
    try {
      const root = join(dir, 'workspace');
      await fs.mkdir(root);
      const inside = join(root, 'source.rb');
      const outside = join(dir, 'outside.rb');
      await fs.writeFile(inside, 'puts 1');
      await fs.writeFile(outside, 'puts 2');
      assert.strictEqual(await fs.realpath(resolveContainedFile(root, inside)), await fs.realpath(inside));
      assert.throws(() => resolveContainedFile(root, join(root, 'missing.rb')), /ENOENT/);
      assert.throws(() => resolveContainedFile(root, outside), /outside the allowed directory/);

      const link = join(root, 'linked');
      await fs.symlink(dir, link, 'junction');
      assert.throws(() => resolveContainedFile(root, join(link, 'outside.rb')), /outside the allowed directory/);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});

suite('MCP IPC', () => {
  let dir: string;
  let client: Client;

  setup(async () => {
    dir = await fs.mkdtemp(join(tmpdir(), 'openblink-mcp-test-'));
    client = await connectClient(dir);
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

  test('correlates concurrent commands and ignores a malformed matching result', async () => {
    const scan = () => client.callTool({ name: 'scan_devices', arguments: {} });
    const first = scan();
    const firstCommand = await waitForCommand(dir);
    const second = scan();
    const secondCommand = await waitForCommand(dir, firstCommand.requestId);
    const resultPath = join(dir, `command-result-${firstCommand.requestId}.json`);
    await fs.writeFile(resultPath, JSON.stringify({ requestId: firstCommand.requestId, success: 'yes' }));
    await delay(350);
    assert.deepStrictEqual(await waitForCommand(dir, secondCommand.requestId), firstCommand);
    assert.ok(await fs.stat(resultPath));
    await fs.unlink(join(dir, `command-${firstCommand.requestId}.json`));

    const device = { id: 'one', name: 'First' };
    await fs.writeFile(resultPath, JSON.stringify({ requestId: firstCommand.requestId, success: true, devices: [device] }));
    assert.deepStrictEqual((await first).structuredContent, { success: true, devices: [device] });

    assert.notStrictEqual(secondCommand.requestId, firstCommand.requestId);
    await fs.unlink(join(dir, `command-${secondCommand.requestId}.json`));
    await fs.writeFile(join(dir, `command-result-${secondCommand.requestId}.json`),
      JSON.stringify({ requestId: secondCommand.requestId, success: true, devices: [] }));
    assert.deepStrictEqual((await second).structuredContent, { success: true, devices: [] });
  });

  test('keeps IPC requests from two independent servers separate', async () => {
    const otherClient = await connectClient(dir);
    try {
      const first = client.callTool({ name: 'scan_devices', arguments: {} });
      const firstCommand = await waitForCommand(dir);
      const second = otherClient.callTool({ name: 'scan_devices', arguments: {} });
      const secondCommand = await waitForCommand(dir, firstCommand.requestId);
      assert.ok(await fs.stat(join(dir, `command-${firstCommand.requestId}.json`)));
      for (const [command, id] of [[secondCommand, 'second'], [firstCommand, 'first']] as const) {
        await fs.writeFile(join(dir, `command-result-${command.requestId}.json`),
          JSON.stringify({ requestId: command.requestId, success: true, devices: [{ id, name: id }] }));
      }
      const [a, b] = await Promise.all([first, second]);
      assert.deepStrictEqual(a.structuredContent, { success: true, devices: [{ id: 'first', name: 'first' }] });
      assert.deepStrictEqual(b.structuredContent, { success: true, devices: [{ id: 'second', name: 'second' }] });
    } finally {
      await otherClient.close();
    }
  });

  test('the bridge claims and serializes commands from two independent servers', async () => {
    const ipc = join(dir, 'ipc');
    const firstClient = await connectClient(ipc);
    const secondClient = await connectClient(ipc);
    const subscriptions: { dispose(): void }[] = [];
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const events: string[] = [];
    bridge.onCommand(async command => {
      const id = command.requestId;
      events.push(`start:${id}`);
      if (events.length === 1) {
        entered.resolve();
        await release.promise;
      } else {
        await delay(3000);
      }
      events.push(`end:${id}`);
      bridge.writeCommandResult({ requestId: id, success: true, devices: [] });
    });
    try {
      bridge.initialize({ storageUri: vscode.Uri.file(dir), subscriptions } as vscode.ExtensionContext);
      const scan = (c: Client) => c.callTool({ name: 'scan_devices', arguments: { timeout: 3000 } });
      const first = scan(firstClient);
      await entered.promise;
      const second = scan(secondClient);
      const secondCommand = await waitForCommand(ipc);
      assert.ok(secondCommand.expiresAt > Date.now() + 8000, 'scan expiry includes the queue wait');
      assert.strictEqual(events.length, 1);
      await delay(5600);
      release.resolve();
      for (const result of await Promise.all([first, second])) {
        assert.deepStrictEqual(result.structuredContent, { success: true, devices: [] });
      }
      const firstId = events[0].slice('start:'.length);
      const secondId = secondCommand.requestId;
      assert.deepStrictEqual(events, [`start:${firstId}`, `end:${firstId}`, `start:${secondId}`, `end:${secondId}`]);
    } finally {
      release.resolve();
      await bridge.flushAll();
      for (const subscription of subscriptions) { subscription.dispose(); }
      await Promise.all([firstClient.close(), secondClient.close()]);
    }
  });

  test('drops expired startup and queued requests and reclaims old IPC artifacts', async () => {
    const ipc = join(dir, 'ipc');
    await fs.mkdir(ipc);
    const subscriptions: { dispose(): void }[] = [];
    const dispatched: string[] = [];
    const release = Promise.withResolvers<void>();
    const claimed = Promise.withResolvers<void>();
    const stop = spawn(process.execPath, ['-e', ''], { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' } });
    const deadPid = stop.pid;
    await once(stop, 'exit');
    assert.ok(deadPid);
    const oldFiles = ['command-result-scan_abcdef.json', 'result-build_abcd.json', `command-scan_abe.json.processing.${deadPid}`,
      'command-scan_cab.json.processing.broken', 'command-scan_cac.json.processing.0', 'command-scan_cad.json.processing.2147483648'];
    const future = [`trigger-build_def.json.processing.${process.pid}`, `trigger-build_dea.json.processing.${deadPid}`, 'result-build_acc.json'];
    const preserved = [`trigger-build_fff.json.processing.${process.pid}`, 'result-build_aaa.json', 'unrelated.json', ...future];
    for (const name of [...oldFiles, ...preserved]) {
      const file = join(ipc, name);
      await fs.writeFile(file, '{}');
      if (name !== 'result-build_aaa.json') {
        const time = new Date(future.includes(name) ? Date.now() + 3600_000 : 0);
        await fs.utimes(file, time, time);
      }
    }
    const request = async (kind: 'trigger' | 'command', requestId: string, expiresAt?: number) => {
      await fs.writeFile(join(ipc, `${kind}-${requestId}.json`), JSON.stringify({ requestId, expiresAt }));
    };
    await request('trigger', 'build_abc', Date.now() - 1000);
    await request('command', 'scan_eee');
    bridge.onBuildTrigger(async (_file, id) => { dispatched.push(id); });
    bridge.onCommand(async ({ requestId }) => {
      dispatched.push(requestId);
      if (requestId === 'scan_aaa') {
        claimed.resolve();
        await release.promise;
      }
    });
    try {
      bridge.initialize({ storageUri: vscode.Uri.file(dir), subscriptions } as vscode.ExtensionContext);
      await request('command', 'scan_aaa', Date.now() + 20_000);
      await Promise.race([claimed.promise, delay(2000).then(() => assert.fail('Fresh request not dispatched'))]);
      const expiry = Date.now() + 50;
      await request('command', 'scan_bbb', expiry);
      await delay(80);
      release.resolve();
      for (let attempt = 0; attempt < 100; attempt++) {
        const files = await fs.readdir(ipc);
        if (!files.some(name => oldFiles.includes(name) || /^(?:command|trigger)-(?:scan_(?:eee|aaa|bbb)|build_abc)\.json/.test(name))) {
          assert.deepStrictEqual(dispatched, ['scan_aaa']);
          assert.ok(preserved.every(name => files.includes(name)));
          await bridge.flushAll();
          assert.ok(!(await fs.readdir(ipc)).includes('result-build_abc.json'));
          return;
        }
        await delay(20);
      }
      assert.fail('Expired requests or orphaned files remained');
    } finally {
      release.resolve();
      await bridge.flushAll();
      for (const subscription of subscriptions) { subscription.dispose(); }
    }
  });

  test('accepts fresh legacy requests without overriding explicit expiry', async () => {
    const ipc = join(dir, 'ipc');
    await fs.mkdir(ipc);
    const subscriptions: { dispose(): void }[] = [];
    const dispatched: string[] = [];
    const now = new Date().toISOString();
    const requests = [
      { requestId: 'scan_a1', timestamp: now },
      { requestId: 'scan_a2', timestamp: '2000-01-01T00:00:00Z' },
      { requestId: 'scan_a3', timestamp: 'invalid' },
      { requestId: 'scan_a4', timestamp: now, expiresAt: Date.now() - 1000 },
      { requestId: 'scan_a5', timestamp: now, expiresAt: null },
    ];
    for (const request of requests) {
      await fs.writeFile(join(ipc, `command-${request.requestId}.json`), JSON.stringify({ type: 'scan', ...request }));
    }
    bridge.onCommand(async ({ requestId }) => { dispatched.push(requestId); });
    try {
      bridge.initialize({ storageUri: vscode.Uri.file(dir), subscriptions } as vscode.ExtensionContext);
      for (let attempt = 0; attempt < 100; attempt++) {
        if (!(await fs.readdir(ipc)).some(name => name.startsWith('command-scan_'))) {
          assert.deepStrictEqual(dispatched, ['scan_a1']);
          return;
        }
        await delay(20);
      }
      assert.fail('Legacy requests were not processed');
    } finally {
      for (const subscription of subscriptions) { subscription.dispose(); }
    }
  });

  test('replaces stale build diagnostics and writes the result for missing MCP source', async () => {
    const subscriptions: { dispose(): void }[] = [];
    bridge.initialize({ storageUri: vscode.Uri.file(dir), subscriptions } as vscode.ExtensionContext);
    const file = join(dir, 'missing.rb');
    const requestId = 'build_deadbeef';
    try {
      bridge.writeBuildDiagnostics({
        timestamp: new Date().toISOString(),
        file: join(dir, 'stale.rb'),
        success: false,
        errors: [{ line: 1, column: 2, message: 'stale', severity: 'error' }],
      });
      const state = { isBuilding: false, mcpStatusProvider: new McpStatusTreeProvider() } as ExtensionState;
      await handleMcpBuildTrigger(state, file, requestId, dir);
      await bridge.flushAll();
      const ipc = join(dir, 'ipc');
      const result = JSON.parse(await fs.readFile(join(ipc, `result-${requestId}.json`), 'utf8'));
      assert.strictEqual(result.requestId, requestId);
      assert.strictEqual(result.success, false);
      assert.match(result.error, /Source file not found/);
      const diagnostics = JSON.parse(await fs.readFile(join(ipc, 'build-diagnostics.json'), 'utf8'));
      assert.strictEqual(diagnostics.file, vscode.Uri.file(file).fsPath);
      assert.deepStrictEqual(diagnostics.errors, [
        { line: 0, column: 0, message: result.error, severity: 'error', code: 'FILE_NOT_FOUND' },
      ]);
    } finally {
      for (const subscription of subscriptions) { subscription.dispose(); }
    }
  });

  test('replaces stale build diagnostics when a configured source is missing or ambiguous', async () => {
    const subscriptions: { dispose(): void }[] = [];
    const folders = ['first', 'second'].map((name, index) => ({ uri: vscode.Uri.file(join(dir, name)), name, index }));
    const ipc = join(dir, 'ipc');
    for (const { uri } of folders) {
      await fs.mkdir(uri.fsPath);
      await fs.writeFile(join(uri.fsPath, 'ambiguous.rb'), '');
    }
    const dispatched: string[] = [];
    bridge.onBuildTrigger(async file => { dispatched.push(file); });
    bridge.initialize({ storageUri: vscode.Uri.file(dir), subscriptions } as vscode.ExtensionContext);
    try {
      for (const [source, requestId, code, message] of [
        ['missing.rb', 'build_a0', 'FILE_NOT_FOUND', /Select a Ruby source file/],
        ['ambiguous.rb', 'build_a1', 'AMBIGUOUS_SOURCE', /multiple workspace folders/],
      ] as const) {
        bridge.writeBuildDiagnostics({
          timestamp: new Date(0).toISOString(), file: 'stale.rb', success: false,
          errors: [{ line: 1, column: 2, message: 'stale', severity: 'error' }],
        });
        await bridge.flushAll();
        await bridge.handleBuildRequest({ requestId }, folders, source);
        await bridge.flushAll();
        const result = JSON.parse(await fs.readFile(join(ipc, `result-${requestId}.json`), 'utf8'));
        assert.strictEqual(result.requestId, requestId);
        assert.strictEqual(result.success, false);
        assert.match(result.error, message);
        const diagnostics = JSON.parse(await fs.readFile(join(ipc, 'build-diagnostics.json'), 'utf8'));
        assert.strictEqual(diagnostics.file, source);
        assert.strictEqual(diagnostics.success, false);
        assert.deepStrictEqual(diagnostics.errors, [
          { line: 0, column: 0, message: result.error, severity: 'error', code },
        ]);
      }
      await bridge.handleBuildRequest({ requestId: 'build_a2', file: 'ambiguous.rb' }, folders);
      assert.deepStrictEqual(dispatched, [join(folders[0].uri.fsPath, 'ambiguous.rb')]);
      await bridge.flushAll();
    } finally {
      for (const subscription of subscriptions) { subscription.dispose(); }
    }
  });

  test('gives filesystem guidance when the IPC path cannot be written', async () => {
    const blocked = join(dir, 'not-a-directory');
    await fs.writeFile(blocked, '');
    const blockedClient = await connectClient(blocked);
    try {
      const result = await blockedClient.callTool({ name: 'scan_devices', arguments: {} });
      assert.strictEqual(result.isError, true);
      assert.match(JSON.stringify(result.content), /check file permissions/i);
      assert.doesNotMatch(JSON.stringify(result.content), /ensure bluetooth/i);
    } finally {
      await blockedClient.close();
    }
  });

  for (const unsubscribe of [true, false]) {
    test(`exits on stdio EOF ${unsubscribe ? 'after unsubscribing' : 'with a live subscription'}`, async () => {
      const child = spawn(process.execPath, [serverPath], { env: { ...process.env, ...serverEnv(dir) } });
      const exit = once(child, 'close');
      const lines = createInterface({ input: child.stdout });
      const replies = lines[Symbol.asyncIterator]();
      const request = async (id: number, method: string, params: object) => {
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
        const line = await replies.next();
        assert.strictEqual(line.done, false);
        const reply = JSON.parse(line.value);
        assert.strictEqual(reply.id, id);
        assert.ok('result' in reply, JSON.stringify(reply));
      };
      const deadline = new AbortController();
      try {
        const verify = async () => {
          await request(1, 'initialize', {
            protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'test', version: '1' },
          });
          child.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
          await request(2, 'resources/subscribe', { uri: 'openblink://device/status' });
          if (unsubscribe) {
            await request(3, 'resources/unsubscribe', { uri: 'openblink://device/status' });
          }
          child.stdin.end();
          assert.deepStrictEqual(await exit, [0, null]);
        };
        await Promise.race([verify(), delay(5000, undefined, { signal: deadline.signal }).then(() => {
          assert.fail('MCP server did not exit after stdin EOF');
        })]);
      } finally {
        deadline.abort();
        lines.close();
        if (child.exitCode === null) { child.kill(); }
        await exit;
      }
    });
  }
});
