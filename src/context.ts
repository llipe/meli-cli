import { createHash } from "node:crypto";
import { createInterface } from "node:readline/promises";
import { Api } from "./api.js";
import { SITE, loadTokens } from "./config.js";
import { EXIT, MeliError } from "./errors.js";
import { State, Workspace } from "./workspace.js";

export interface Account {
  user_id: number;
  nickname: string;
  /** Publica con el modelo nuevo (User Products). */
  userProducts: boolean;
  test: boolean;
}

export interface Ctx {
  profile: string;
  json: boolean;
  api: Api;
  ws: Workspace;
  account: Account;
  state: State;
}

export async function getAccount(api: Api): Promise<Account> {
  const { user_id } = loadTokens(api.profile);
  const u = await api.get<{ id: number; nickname: string; site_id: string; tags?: string[] }>(`/users/${user_id}`);
  if (u.site_id !== SITE) throw new MeliError(`La cuenta ${u.nickname} es de ${u.site_id}; este CLI es para Chile (${SITE})`);
  const tags = u.tags ?? [];
  return { user_id: u.id, nickname: u.nickname, userProducts: tags.includes("user_product_seller"), test: tags.includes("test_user") };
}

export async function openCtx(profile: string, json: boolean): Promise<Ctx> {
  const ws = Workspace.find();
  const api = new Api(profile);
  const account = await getAccount(api);
  return { profile, json, api, ws, account, state: State.open(ws, profile, account.user_id) };
}

// ---------- Salida ----------

/** En modo --json, stdout lleva un único documento JSON. */
export function output(json: boolean, data: unknown, text: string): void {
  process.stdout.write((json ? JSON.stringify(data, null, 2) : text) + "\n");
}

export const clp = (n: number) => `$${n.toLocaleString("es-CL")}`;

export function table(rows: string[][]): string {
  const widths = rows[0]!.map((_, i) => Math.max(...rows.map((r) => (r[i] ?? "").length)));
  return rows.map((r) => r.map((c, i) => c.padEnd(widths[i]!)).join("  ").trimEnd()).join("\n");
}

// ---------- Confirmación de escrituras ----------

export interface Change {
  field: string;
  from?: unknown;
  to: unknown;
}

export interface Step {
  sku?: string;
  item_id?: string;
  action: string;
  changes: Change[];
  notes: string[];
  /** Motivo por el que este paso no se va a ejecutar. */
  blocked?: string;
}

export interface GateOptions {
  confirm?: string;
}

/** Cambia si cambia la cuenta, la acción o cualquier valor, incluido el estado remoto. */
export function confirmId(account: Account, steps: Step[]): string {
  return createHash("sha256").update(JSON.stringify([account.user_id, steps])).digest("hex").slice(0, 10);
}

const show = (v: unknown): string => {
  const s = plain(v).trimEnd().replace(/\n/g, "\n        ");
  return s.length > 1500 ? `${s.slice(0, 1500)}… (${s.length} caracteres)` : s;
};
const plain = (v: unknown): string => {
  if (v === undefined || v === null || v === "") return "(vacío)";
  if (typeof v !== "object") return String(v);
  if (!Array.isArray(v)) return JSON.stringify(v);
  return v.map((x) => `\n- ${x?.id && x.value_name ? `${x.id}: ${x.value_name}` : typeof x === "string" ? x : JSON.stringify(x)}`).join("");
};

export function renderSteps(account: Account, steps: Step[]): string {
  const lines = [`Cuenta: ${account.nickname} (${account.user_id})${account.test ? " [usuario de test]" : " [cuenta real]"}`];
  for (const s of steps) {
    lines.push("", `${s.blocked ? "✗" : "→"} ${[s.sku, s.item_id].filter(Boolean).join(" ")}: ${s.action}`);
    if (s.blocked) lines.push(`    NO SE EJECUTA: ${s.blocked}`);
    for (const c of s.changes) {
      lines.push(`    ${c.field}: ${c.from === undefined ? "" : `${show(c.from)} → `}${show(c.to)}`);
    }
    for (const n of s.notes) lines.push(`    nota: ${n}`);
  }
  return lines.join("\n");
}

/**
 * Toda escritura en Mercado Libre pasa por aquí. Sin terminal interactiva exige
 * --confirm con el id de la vista previa, así se aplica exactamente lo que se revisó.
 */
export async function gate(ctx: Pick<Ctx, "account" | "json">, steps: Step[], opts: GateOptions): Promise<void> {
  const id = confirmId(ctx.account, steps);
  if (opts.confirm !== undefined) {
    if (opts.confirm === id) return;
    throw new MeliError(
      `El id ${opts.confirm} no corresponde a esta operación: algo cambió desde la vista previa o el id es de otra. No se aplicó nada. Corre el comando sin --confirm y revisa de nuevo.`,
      EXIT.needsConfirm,
    );
  }
  if (process.stdin.isTTY && process.stdout.isTTY && !ctx.json) {
    process.stdout.write(renderSteps(ctx.account, steps) + "\n\n");
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    const answer = await rl.question('Escribe "si" para aplicar: ');
    rl.close();
    if (/^s[ií]$/i.test(answer.trim())) return;
    throw new MeliError("Cancelado. No se aplicó nada.", EXIT.needsConfirm);
  }
  output(
    ctx.json,
    { applied: false, needs_confirmation: true, confirm_id: id, account: ctx.account, steps },
    `${renderSteps(ctx.account, steps)}\n\nVista previa: no se aplicó nada. Para aplicar esto, repite el comando con --confirm ${id}`,
  );
  throw new Pending();
}

/** Corta el comando después de mostrar la vista previa, sin mensaje de error. */
export class Pending extends MeliError {
  constructor() {
    super("", EXIT.needsConfirm);
  }
}
