/*
 * SPDX-License-Identifier: BSD-3-Clause
 * SPDX-FileCopyrightText: Copyright (c) 2026 OpenBlink All Rights Reserved.
 */

function scheduleExpiry(expire: () => void): () => void {
  const timer = setTimeout(expire, 5000);
  return () => clearTimeout(timer);
}

export class ManualSaveMarkers {
  private readonly pending = new Map<string, { cancel: () => void }>();

  constructor(private readonly schedule = scheduleExpiry) {}

  mark(key: string): void {
    this.take(key);
    const marker = { cancel: this.schedule(() => {
      if (this.pending.get(key) === marker) { this.pending.delete(key); }
    }) };
    this.pending.set(key, marker);
  }

  take(key: string): boolean {
    const marker = this.pending.get(key);
    if (!marker) { return false; }
    this.pending.delete(key);
    marker.cancel();
    return true;
  }

  dispose(): void {
    for (const key of this.pending.keys()) { this.take(key); }
  }
}
