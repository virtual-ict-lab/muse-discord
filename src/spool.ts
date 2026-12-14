// Reader side of the wake spool written by `listen` (JSONL + a byte-offset cursor file).

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

/** Paths are resolved lazily: an invalid one only matters when a wake tool is used. */
export function createSpoolReader(spoolPath: () => string, cursorPath: () => string) {
  const readCursor = (): number => {
    const p = cursorPath();
    if (!existsSync(p)) return 0;
    try {
      return Number(JSON.parse(readFileSync(p, "utf8")).offset) || 0;
    } catch {
      return 0;
    }
  };
  const writeCursor = (offset: number) => {
    const p = cursorPath();
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(`${p}.tmp`, JSON.stringify({ offset, updated_at: new Date().toISOString() }));
    renameSync(`${p}.tmp`, p);
  };
  /** Complete spool lines after the cursor, with each line's end byte offset. */
  const pendingLines = () => {
    const p = spoolPath();
    if (!existsSync(p)) return [];
    const buf = readFileSync(p);
    let pos = Math.min(readCursor(), buf.length);
    const out: { event: any; end: number }[] = [];
    while (pos < buf.length) {
      const nl = buf.indexOf(0x0a, pos);
      if (nl < 0) break; // partial line still being written
      const line = buf.subarray(pos, nl).toString("utf8").trim();
      pos = nl + 1;
      if (!line) continue;
      try {
        out.push({ event: JSON.parse(line), end: pos });
      } catch {
        out.push({ event: { malformed: line }, end: pos });
      }
    }
    return out;
  };
  return { pendingLines, writeCursor };
}
