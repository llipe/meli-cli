import { mkdirSync, openSync, writeSync, fsyncSync, closeSync, renameSync, readFileSync, existsSync } from "node:fs";
import { dirname } from "node:path";
import { MeliError } from "./errors.js";

/** Escritura atómica: un corte a medio camino deja el archivo anterior intacto. */
export function writeAtomic(path: string, content: string, mode = 0o644, dirMode = 0o755): void {
  mkdirSync(dirname(path), { recursive: true, mode: dirMode });
  const tmp = `${path}.${process.pid}.tmp`;
  const fd = openSync(tmp, "w", mode);
  try {
    writeSync(fd, content);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(tmp, path);
}

export function readJson<T>(path: string): T | undefined {
  if (!existsSync(path)) return undefined;
  try {
    return JSON.parse(readFileSync(path, "utf8")) as T;
  } catch {
    throw new MeliError(`${path} no es JSON válido`);
  }
}
