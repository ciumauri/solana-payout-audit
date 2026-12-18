import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { dirname } from "node:path";

/**
 * Exclusive file lock (non-blocking), same role as ledger-kit's InstanceLock.
 * Uses O_EXCL create; reclaim if the recorded PID is dead.
 */
export class FileLock {
  private fd: number | null = null;

  constructor(readonly path: string) {}

  acquire(): void {
    if (this.fd !== null) {
      return;
    }
    mkdirSync(dirname(this.path), { recursive: true });
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        this.fd = openSync(this.path, "wx");
        writeSync(this.fd, `${process.pid}\n`);
        return;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== "EEXIST") {
          throw error;
        }
        if (attempt === 0 && this.reclaimIfStale()) {
          continue;
        }
        throw new Error(
          `outra instância já está rodando (lock ${this.path}) — encerre a outra instância antes de subir esta`,
          { cause: error },
        );
      }
    }
  }

  release(): void {
    if (this.fd !== null) {
      try {
        closeSync(this.fd);
      } catch {
        // ignore
      }
      this.fd = null;
    }
    try {
      if (existsSync(this.path)) {
        unlinkSync(this.path);
      }
    } catch {
      // ignore
    }
  }

  private reclaimIfStale(): boolean {
    try {
      const raw = readFileSync(this.path, "utf8").trim();
      const pid = Number(raw);
      if (!Number.isFinite(pid) || pid <= 0) {
        unlinkSync(this.path);
        return true;
      }
      try {
        process.kill(pid, 0);
        return false;
      } catch {
        unlinkSync(this.path);
        return true;
      }
    } catch {
      return false;
    }
  }
}
