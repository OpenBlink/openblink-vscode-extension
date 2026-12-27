# mrbc WASM Compiler

This document describes how the mruby bytecode compiler (mrbc) works within the VS Code extension.

## Overview

The extension uses Emscripten 7.0.5 to build mrbc (mruby 4.1.1, with the Prism parser) for WebAssembly in the Node.js extension host. The MODULARIZE pattern provides safe, isolated module instances without `eval()`.

Compiled output uses the **RITE0400** bytecode format, which requires devices running mruby/c release4.0.0 or later; older mruby/c VMs reject it with a bytecode version mismatch. mrbc is invoked with `--remove-lv`, which strips the LVAR section (local variable names) to shrink the BLE payload; mruby/c never reads that section, so execution is unaffected.

The [mruby 4.1 release notes](https://github.com/mruby/mruby/blob/4.1.1/NEWS.md) describe the replacement of Lrama with Prism in 4.1.0 and the compiler and runtime fixes in 4.1.1. This build adopts Prism and the compiler fixes, including corrected code generation for `__ENCODING__`. It does not bundle the new runtime gems, C APIs, or VM changes: the extension ships only mrbc, and the firmware determines which Ruby features are available. For example, the ability to compile regular expression literals does not add `Regexp` to a device.

## Loading Flow

```mermaid
flowchart TD
    A["Extension activates"] --> B["Read mrbc.wasm binary"]
    B --> C["require('mrbc.js') → createMrbc factory"]
    C --> D["createMrbc({ wasmBinary, print, printErr })"]
    D --> E["Emscripten Module initialized"]
    E --> F["Module.FS ready (MEMFS)"]
```

## Compilation Flow

```mermaid
flowchart TD
    A["Ruby source code"] --> B["FS.writeFile('temp.rb', code)"]
    B --> C["Allocate argv on WASM heap"]
    C --> D["Module._main(argc, argv)<br/>mrbc --remove-lv -o temp.mrb temp.rb"]
    D --> E{Exit code == 0?}
    E -->|Yes| F["FS.readFile('temp.mrb')"]
    E -->|No| G["Capture printErr output"]
    F --> H["Return CompileResult with bytecode"]
    G --> I["Parse errors → VS Code Diagnostics"]
    H --> J["Cleanup: free argv, unlink temp files"]
    I --> J
```

## MODULARIZE Pattern

Instead of loading Emscripten output via `eval()` (security concern), we use:

```typescript
// mruby_build_config.rb generates: module.exports = function createMrbc(options) { ... }
// __non_webpack_require__ bypasses webpack's static analysis for dynamic module loading
const dynamicRequire = typeof __non_webpack_require__ !== 'undefined' ? __non_webpack_require__ : require;
const createMrbc = dynamicRequire(mrbcJsPath);

// Dynamic closure variables — swapped before each compile() call
let activePrintCallback = null;
let activePrintErrCallback = null;

const Module = await createMrbc({
  wasmBinary: fs.readFileSync('mrbc.wasm').buffer,
  print: (text) => { if (activePrintCallback) activePrintCallback(text); },
  printErr: (text) => { if (activePrintErrCallback) activePrintErrCallback(text); },
});
```

The module is initialized once as a **singleton** and reused across compilations.
`activePrintCallback` / `activePrintErrCallback` are set before each `compile()` call
and reset in the `finally` block, enabling per-call capture of stdout/stderr.

Benefits:
- **No `eval()`** — CSP compliant, no global namespace pollution
- **Singleton reuse** — Module initialized once, callbacks swapped per call
- **Dynamic callback routing** — `print`/`printErr` route output to the caller's callbacks
- **webpack compatible** — Standard CommonJS `require()`

## Memory Model

The WASM module uses Emscripten's MEMFS (in-memory virtual filesystem):

- `FS.writeFile()` / `FS.readFile()` operate on virtual files in memory
- No real filesystem access (NODEFS/NODERAWFS not used)
- Temporary files are cleaned up after each compilation
- Memory grows up to 256MB as needed (`ALLOW_MEMORY_GROWTH`)

## Error Handling

mrbc emits one `filename:line:col: message` per diagnostic. Prism can emit several diagnostics for one syntax error.
mrbc only prints warnings in verbose mode, which also dumps the AST and bytecode disassembly. The extension keeps normal mode.

The extension parses this into VS Code Diagnostics:
- Lines and columns are converted from 1-indexed to 0-indexed; UTF-8 byte columns are converted to VS Code's UTF-16 character offsets
- Errors appear inline in the editor
- Problems panel shows all compile errors
- AI tools (Windsurf Cascade) can reference diagnostics for fix suggestions
- Compiler initialization failure is surfaced to the user via `showErrorMessage`

## Structured Output

```
[COMPILE] success: 12.5ms, size: 256 bytes
temp_input.rb:1:6: syntax error, unexpected end-of-input; expected a `)` to close the arguments
```
