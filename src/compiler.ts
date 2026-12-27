/*
 * SPDX-License-Identifier: BSD-3-Clause
 * SPDX-FileCopyrightText: Copyright (c) 2026 OpenBlink All Rights Reserved.
 */

import * as fs from 'fs/promises';
import * as vscode from 'vscode';
import * as l10n from '@vscode/l10n';
import { CompileResult, CreateMrbcFactory, EmscriptenModule } from './types';

declare const __non_webpack_require__: typeof require | undefined;

/** @brief Cached Emscripten module instance. Initialized once by {@link initCompiler}. */
let mrbcModule: EmscriptenModule | null = null;

/** @brief Single-flight promise for compiler initialization to prevent concurrent WASM loads. */
let compilerInitPromise: Promise<void> | null = null;

/** @brief Dynamic callback for capturing mrbc stdout during compilation. */
let activePrintCallback: ((text: string) => void) | null = null;
/** @brief Dynamic callback for capturing mrbc stderr during compilation. */
let activePrintErrCallback: ((text: string) => void) | null = null;

/**
 * @brief Initialize the mruby bytecode compiler.
 *
 * Loads the `mrbc.js` and `mrbc.wasm` files from the extension's output
 * directory, instantiates the Emscripten module, and caches it for
 * subsequent calls to {@link compile}.
 *
 * @param extensionUri  Base URI of the installed extension.
 */
export function initCompiler(extensionUri: vscode.Uri): Promise<void> {
  // Single-flight: return the existing promise if init is already in progress (STA-13)
  if (compilerInitPromise) { return compilerInitPromise; }

  compilerInitPromise = (async () => {
    const mrbcJsPath = vscode.Uri.joinPath(extensionUri, 'out', 'mrbc.js').fsPath;
    const mrbcWasmPath = vscode.Uri.joinPath(extensionUri, 'out', 'mrbc.wasm').fsPath;

    const wasmBinary = await fs.readFile(mrbcWasmPath);
    // Use __non_webpack_require__ to bypass webpack's static analysis for dynamic WASM module loading
    const dynamicRequire = typeof __non_webpack_require__ !== 'undefined' ? __non_webpack_require__ : require;
    const createMrbc: CreateMrbcFactory = dynamicRequire(mrbcJsPath);

    mrbcModule = await createMrbc({
      wasmBinary: wasmBinary.buffer.slice(
        wasmBinary.byteOffset,
        wasmBinary.byteOffset + wasmBinary.byteLength
      ),
      print: (text: string) => {
        if (activePrintCallback) { activePrintCallback(text); }
      },
      printErr: (text: string) => {
        if (activePrintErrCallback) { activePrintErrCallback(text); }
      },
    });
  })().catch((error) => {
    // Clear the promise on failure so that a subsequent call can retry
    compilerInitPromise = null;
    throw error;
  });

  return compilerInitPromise;
}

/**
 * @brief Compile Ruby source code to mruby bytecode.
 *
 * Writes the source to the Emscripten virtual filesystem, invokes `mrbc`
 * via `_main`, reads back the resulting `.mrb` file, and returns a
 * {@link CompileResult}. Temporary files are cleaned up in a `finally` block.
 *
 * @param rubyCode  Ruby source code string.
 * @param onOutput  Optional callback for compiler stdout.
 * @param onError   Optional callback for compiler stderr.
 * @returns Compilation result including bytecode on success.
 */
export function compile(
  rubyCode: string,
  onOutput?: (text: string) => void,
  onError?: (text: string) => void
): CompileResult {
  if (!mrbcModule) {
    return {
      success: false,
      error: 'Compiler not initialized',
      compileTime: 0,
      size: 0,
    };
  }

  const inputFileName = 'temp_input.rb';
  const outputFileName = 'temp_output.mrb';

  activePrintCallback = onOutput ?? null;
  activePrintErrCallback = onError ?? null;

  mrbcModule.FS.writeFile(inputFileName, rubyCode);

  // --remove-lv strips the LVAR section (local variable names) from the
  // bytecode: smaller BLE payload. mruby/c never reads the LVAR section,
  // so execution is unaffected.
  const args = ['mrbc', '--remove-lv', '-o', outputFileName, inputFileName];
  const argc = args.length;

  // Allocate argv array and individual argument strings in Emscripten heap
  let argv: number | null = null;
  const argPointers: number[] = [];

  try {
    argv = mrbcModule._malloc(argc * 4);
    for (const arg of args) {
      // UTF-8 can use up to 4 bytes per character + 1 for null terminator
      const bufSize = arg.length * 4 + 1;
      const ptr = mrbcModule._malloc(bufSize);
      mrbcModule.stringToUTF8(arg, ptr, bufSize);
      argPointers.push(ptr);
    }

    for (let i = 0; i < argPointers.length; i++) {
      mrbcModule.setValue(argv + i * 4, argPointers[i], 'i32');
    }

    const startTime = performance.now();
    // NOTE: Emscripten _main() is not designed for repeated invocations.
    // Static variables and atexit handlers may accumulate across calls.
    // mrbc is a simple CLI tool so this works in practice, but long-running
    // sessions may see gradual memory growth. Monitor if issues arise.
    const result = mrbcModule._main(argc, argv);
    const endTime = performance.now();
    const compileTime = endTime - startTime;

    if (result !== 0) {
      return {
        success: false,
        error: l10n.t('Compilation error: {0}', `exit code ${result}`),
        compileTime,
        size: 0,
      };
    }

    const mrbContent = mrbcModule.FS.readFile(outputFileName);

    return {
      success: true,
      bytecode: mrbContent,
      compileTime,
      size: mrbContent.length,
    };
  } finally {
    for (const ptr of argPointers) {
      if (ptr) { mrbcModule!._free(ptr); }
    }
    if (argv !== null) { mrbcModule!._free(argv); }

    // Reset dynamic callbacks
    activePrintCallback = null;
    activePrintErrCallback = null;

    // Cleanup temp files
    try { mrbcModule!.FS.unlink(inputFileName); } catch { /* ignore */ }
    try { mrbcModule!.FS.unlink(outputFileName); } catch { /* ignore */ }
  }
}

/**
 * @brief Parse mrbc compiler error output into VS Code diagnostics.
 *
 * Both classic and Prism mrbc emit one `filename:line:col: message` per
 * diagnostic. mrbc counts columns in UTF-8 bytes; VS Code uses UTF-16.
 *
 * @param errorOutput  Raw stderr output from the mrbc compiler.
 * @param documentUri  URI of the source document (used for range positioning).
 * @param source  Ruby source, when available, for byte-to-character conversion.
 * @returns Array of VS Code diagnostic objects.
 */
export function parseDiagnostics(
  errorOutput: string,
  _documentUri: vscode.Uri,
  source?: string,
): vscode.Diagnostic[] {
  const diagnostics: vscode.Diagnostic[] = [];
  const sourceLines = source?.split(/\r?\n/);
  const byteLines = new Map<number, Buffer>();

  for (const line of errorOutput.split(/\r?\n/)) {
    const match = line.match(/^.+?:(\d+):(\d+):[ \t]*(\S.*)$/);
    if (match) {
      const lineNum = Math.max(0, Number(match[1]) - 1);
      const byteColumn = Math.max(0, Number(match[2]) - 1);
      if (!Number.isSafeInteger(lineNum) || !Number.isSafeInteger(byteColumn)) { continue; }
      const message = match[3].trim();
      const sourceLine = sourceLines?.[lineNum];
      let colNum = byteColumn;
      if (sourceLine !== undefined) {
        let bytes = byteLines.get(lineNum);
        if (!bytes) {
          bytes = Buffer.from(sourceLine);
          byteLines.set(lineNum, bytes);
        }
        colNum = bytes.toString('utf8', 0, byteColumn).length;
      }

      const character = sourceLine?.codePointAt(colNum);
      const width = character !== undefined && character > 0xffff ? 2 : 1;
      const endCol = Math.min(colNum + width, sourceLine?.length ?? Infinity);
      const range = new vscode.Range(lineNum, colNum, lineNum, endCol);
      const severity = /^(?:(?:syntax|generator) )?warning(?:[:,]|$)/i.test(message)
        ? vscode.DiagnosticSeverity.Warning
        : vscode.DiagnosticSeverity.Error;

      diagnostics.push(new vscode.Diagnostic(range, message, severity));
    }
  }

  return diagnostics;
}
