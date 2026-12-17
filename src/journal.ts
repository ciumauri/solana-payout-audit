import { closeSync, existsSync, fsyncSync, openSync, readFileSync, writeSync } from "node:fs";
import type { JournalEvent, JournalEventName } from "./types.js";

export class Journal {
  constructor(private readonly path: string) {}

  read(): JournalEvent[] {
    if (!existsSync(this.path)) {
      return [];
    }
    const text = readFileSync(this.path, "utf8");
    if (!text.trim()) {
      return [];
    }
    return text
      .split(/\n/)
      .filter((line) => line.trim().length > 0)
      .map((line, index) => {
        try {
          return JSON.parse(line) as JournalEvent;
        } catch {
          throw new Error(`journal corrompido na linha ${index + 1}`);
        }
      });
  }

  lastFor(runId: string, rowId: string): JournalEvent | undefined {
    const events = this.read().filter(
      (event) => event.runId === runId && event.rowId === rowId,
    );
    return events.at(-1);
  }

  append(
    event: JournalEventName,
    fields: Omit<JournalEvent, "ts" | "event">,
  ): JournalEvent {
    const row: JournalEvent = {
      ts: new Date().toISOString(),
      event,
      ...fields,
    };
    const line = `${JSON.stringify(row)}\n`;
    const fd = openSync(this.path, "a");
    try {
      writeSync(fd, line);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    return row;
  }
}
