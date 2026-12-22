import { createInterface } from "node:readline/promises";
import { Writable } from "node:stream";
import { MeliError } from "./errors.js";

export function requireTerminal(what: string): void {
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    throw new MeliError(`${what} pide datos secretos: córrelo tú en una terminal, no a través de un agente ni de un script.`);
  }
}

export async function ask(question: string, opts: { hidden?: boolean; fallback?: string } = {}): Promise<string> {
  const label = `${question}${opts.fallback ? ` [${opts.fallback}]` : ""}: `;
  const muted = new Writable({ write: (_c, _e, cb) => cb() });
  if (opts.hidden) process.stdout.write(label);
  const rl = createInterface({ input: process.stdin, output: opts.hidden ? muted : process.stdout, terminal: true });
  const answer = (await rl.question(opts.hidden ? "" : label)).trim();
  rl.close();
  if (opts.hidden) process.stdout.write("\n");
  return answer || opts.fallback || "";
}
