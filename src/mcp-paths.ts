/*
 * SPDX-License-Identifier: BSD-3-Clause
 * SPDX-FileCopyrightText: Copyright (c) 2026 OpenBlink All Rights Reserved.
 */

import { realpathSync } from 'node:fs';
import { isAbsolute, relative, sep } from 'node:path';

export function resolveContainedFile(root: string, file: string): string {
  const realRoot = realpathSync(root);
  const realFile = realpathSync(file);
  const rel = relative(realRoot, realFile);
  if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new Error('File is outside the allowed directory');
  }
  return realFile;
}
