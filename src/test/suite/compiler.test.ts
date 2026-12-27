/*
 * SPDX-License-Identifier: BSD-3-Clause
 * SPDX-FileCopyrightText: Copyright (c) 2026 OpenBlink All Rights Reserved.
 */

import * as assert from 'assert';
import * as vscode from 'vscode';
import { resolve } from 'node:path';
import { compile, initCompiler, parseDiagnostics } from '../../compiler';

/**
 * @brief Unit tests for {@link parseDiagnostics}.
 *
 * Validates parsing of mrbc compiler output (`filename:line:col: message`)
 * into VS Code diagnostics, including severity selection, 1-based to
 * 0-based position conversion, and rejection of non-matching lines.
 */
suite('Compiler Test Suite', () => {
  const uri = vscode.Uri.file('/tmp/test.rb');
  const brokenSource = 'def broken(\n';
  const prismErrors = [
    'temp_input.rb:1:12: syntax error, unexpected end-of-input; expected a `)` to close the parameters',
    'temp_input.rb:1:12: syntax error, unexpected end-of-input, assuming it is closing the parent top level context',
    'temp_input.rb:1:1: syntax error, expected an `end` to close the `def` statement',
  ];

  test('compiles RITE0400 bytecode and recovers after a Prism syntax error', async () => {
    await initCompiler(vscode.Uri.file(resolve(__dirname, '../../..')));
    const validSource = 'puts "OpenBlink"\n';
    const first = compile(validSource);
    assert.ok(first.success && first.bytecode);
    const bytecode = Buffer.from(first.bytecode);
    assert.strictEqual(bytecode.toString('ascii', 0, 8), 'RITE0400');
    assert.strictEqual(bytecode.readUInt32BE(8), bytecode.length);
    assert.strictEqual(bytecode.toString('ascii', 20, 24), 'IREP');
    assert.strictEqual(bytecode.toString('ascii', bytecode.length - 8, bytecode.length - 4), 'END\0');

    const errors: string[] = [];
    const failed = compile(brokenSource, undefined, error => errors.push(error));
    assert.strictEqual(failed.success, false);
    assert.strictEqual(failed.bytecode, undefined);
    assert.deepStrictEqual(errors, prismErrors);
    assert.deepStrictEqual(compile(validSource).bytecode, first.bytecode);
  });

  test('compiles RITE0400 bytecode and recovers from a syntax error', async () => {
    await initCompiler(vscode.Uri.file(resolve(__dirname, '../../..')));
    const good = compile('puts 42');
    assert.ok(good.success && good.bytecode);
    assert.strictEqual(Buffer.from(good.bytecode.subarray(0, 8)).toString(), 'RITE0400');
    assert.strictEqual(good.size, good.bytecode.length);

    const stderr: string[] = [];
    const bad = compile('puts(', undefined, line => stderr.push(line));
    assert.strictEqual(bad.success, false);
    assert.strictEqual(bad.bytecode, undefined);
    assert.match(stderr.join('\n'), /syntax error/i);

    const retry = compile('puts 42');
    assert.ok(retry.success);
    assert.deepStrictEqual(retry.bytecode, good.bytecode);
  });

  suite('parseDiagnostics', () => {
    test('parses consecutive Prism errors and syntax warnings with their own locations', () => {
      const warning = 'syntax warning, key :a is duplicated and overwritten on line 1';
      const output = [...prismErrors, `temp_input.rb:1:6: ${warning}`].join('\r\n');
      const diagnostics = parseDiagnostics(output, uri);
      assert.deepStrictEqual(diagnostics.map(d => [d.range.start.line, d.range.start.character, d.severity]), [
        [0, 11, vscode.DiagnosticSeverity.Error],
        [0, 11, vscode.DiagnosticSeverity.Error],
        [0, 0, vscode.DiagnosticSeverity.Error],
        [0, 5, vscode.DiagnosticSeverity.Warning],
      ]);
      assert.strictEqual(diagnostics[3].message, warning);
    });

    test('converts UTF-8 byte columns and does not mistake words in the message for severity', () => {
      const output = "C:\\work\\main.rb:1:12: syntax error, unexpected ')', ignoring it";
      const [diagnostic] = parseDiagnostics(output, uri, 'puts "é"; )\n');
      assert.strictEqual(diagnostic.range.start.character, 10);
      assert.strictEqual(diagnostic.range.end.character, 11);
      const [error] = parseDiagnostics('main.rb:1:1: syntax error, unexpected warning', uri);
      assert.strictEqual(error.severity, vscode.DiagnosticSeverity.Error);
    });

    test('keeps Prism end-of-line diagnostic ranges within CRLF source lines', () => {
      const sourceLine = 'puts("é"';
      const output = 'temp_input.rb:1:11: syntax error, unexpected end-of-input; expected a `)` to close the arguments';
      const [diagnostic] = parseDiagnostics(output, uri, `${sourceLine}\r\n`);
      assert.deepStrictEqual(diagnostic.range, new vscode.Range(0, sourceLine.length, 0, sourceLine.length));
    });

    test('should return no diagnostics for empty output', () => {
      assert.deepStrictEqual(parseDiagnostics('', uri), []);
    });

    test('should ignore lines that do not match the mrbc format', () => {
      const output = ['mrbc: something went wrong', 'random text', ''].join('\n');
      assert.deepStrictEqual(parseDiagnostics(output, uri), []);
    });

    test('should parse an error line with correct position and severity', () => {
      const diagnostics = parseDiagnostics('main.rb:3:7: syntax error, unexpected end', uri);
      assert.strictEqual(diagnostics.length, 1);
      const diag = diagnostics[0];
      assert.strictEqual(diag.message, 'syntax error, unexpected end');
      assert.strictEqual(diag.severity, vscode.DiagnosticSeverity.Error);
      // mrbc positions are 1-based; VS Code ranges are 0-based
      assert.strictEqual(diag.range.start.line, 2);
      assert.strictEqual(diag.range.start.character, 6);
      assert.strictEqual(diag.range.end.character, 7);
    });

    test('should classify warning messages as warnings', () => {
      const diagnostics = parseDiagnostics('main.rb:1:1: warning: shadowing outer variable', uri);
      assert.strictEqual(diagnostics.length, 1);
      assert.strictEqual(diagnostics[0].severity, vscode.DiagnosticSeverity.Warning);
    });

    test('should parse multiple diagnostic lines', () => {
      const output = [
        'main.rb:1:1: warning: something',
        'not a diagnostic',
        'main.rb:5:10: syntax error',
      ].join('\n');
      const diagnostics = parseDiagnostics(output, uri);
      assert.strictEqual(diagnostics.length, 2);
      assert.strictEqual(diagnostics[0].severity, vscode.DiagnosticSeverity.Warning);
      assert.strictEqual(diagnostics[1].severity, vscode.DiagnosticSeverity.Error);
      assert.strictEqual(diagnostics[1].range.start.line, 4);
      assert.strictEqual(diagnostics[1].range.start.character, 9);
    });

    test('should clamp line and column to zero for 0-based inputs', () => {
      const diagnostics = parseDiagnostics('main.rb:0:0: strange position', uri);
      assert.strictEqual(diagnostics.length, 1);
      assert.strictEqual(diagnostics[0].range.start.line, 0);
      assert.strictEqual(diagnostics[0].range.start.character, 0);
    });

    test('should trim whitespace around the message', () => {
      const diagnostics = parseDiagnostics('main.rb:2:3:    padded message   ', uri);
      assert.strictEqual(diagnostics.length, 1);
      assert.strictEqual(diagnostics[0].message, 'padded message');
    });
  });
});
