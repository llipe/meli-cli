import { chmodSync, rmSync } from "node:fs";
import { Api } from "./api.js";
import { finishLogin, readCallback, startLogin } from "./auth.js";
import { SITE, loadApp, loadTokens, loginCmd, paths, writeSecret, type AppCredentials } from "./config.js";
import { clp, gate, getAccount, openCtx, output, renderSteps, table, type Ctx, type GateOptions, type Step } from "./context.js";
import { EXIT, MeliError } from "./errors.js";
import { readJson } from "./files.js";
import { getItem, getStandardPrice, getSummaries, searchItemIds, type RemoteItem } from "./items.js";
import { ask, requireTerminal } from "./prompt.js";
import { apply, hasChanges, plan, type PlanOptions, type Result } from "./sync.js";
import { checkLocal, checkRemote, getCategory, getCategoryAttributes, hasTag, type CategoryAttribute } from "./validate.js";
import { Workspace, createPayload } from "./workspace.js";

export type Confirm = GateOptions;

export interface Globals {
  profile: string;
  json: boolean;
}

// ---------- Sesión ----------

export async function authSetup(): Promise<void> {
  requireTerminal("auth setup");
  const old = readJson<AppCredentials>(paths.app());
  const client_id = await ask("App ID (client_id)", { fallback: old?.client_id });
  const client_secret = await ask(`Secret Key (no se muestra${old ? "; Enter conserva la actual" : ""})`, { hidden: true });
  const redirect_uri = await ask("Redirect URI, idéntica a la del DevCenter", { fallback: old?.redirect_uri ?? "https://localhost/callback" });
  const pkce = await ask("¿La aplicación tiene PKCE activado? (si/no)", { fallback: old?.pkce === false ? "no" : "si" });
  const secret = client_secret || old?.client_secret;
  if (!client_id || !secret) throw new MeliError("Faltan el App ID o la Secret Key");
  if (!redirect_uri.startsWith("https://")) throw new MeliError("Mercado Libre exige una Redirect URI con https://");
  writeSecret(paths.app(), { client_id, client_secret: secret, redirect_uri, pkce: /^s/i.test(pkce) } satisfies AppCredentials);
  console.log(`Guardado en ${paths.app()} (solo tu usuario puede leerlo). Sigue con: meli auth login`);
}

export async function authLogin(g: Globals): Promise<void> {
  requireTerminal("auth login");
  const app = loadApp();
  const attempt = startLogin(app);
  console.log(`Perfil: ${g.profile}

1. Abre esta dirección en el navegador, con la cuenta dueña (no un colaborador):

${attempt.url}

2. Autoriza la aplicación. El navegador va a terminar en ${app.redirect_uri}
   y es normal que esa página no cargue.
3. Copia la URL completa de la barra de direcciones y pégala aquí.
`);
  const code = readCallback(await ask("URL"), attempt);
  const tokens = await finishLogin(app, code, attempt);
  const previous = readJson<{ user_id: number }>(paths.tokens(g.profile));
  writeSecret(paths.tokens(g.profile), tokens);
  const account = await getAccount(new Api(g.profile));
  console.log(`\nSesión iniciada: ${account.nickname} (${account.user_id})${account.test ? ", usuario de test" : ", cuenta real"}`);
  if (previous && previous.user_id !== account.user_id) {
    console.log(`Ojo: este perfil era de la cuenta ${previous.user_id}. Para tener ambas, usa --profile.`);
  }
  if (!tokens.refresh_token) {
    console.log("Ojo: no llegó refresh token, así que la sesión dura 6 horas. Activa offline_access en la aplicación y vuelve a entrar.");
  }
}

export async function authStatus(g: Globals): Promise<void> {
  const account = await getAccount(new Api(g.profile));
  const t = loadTokens(g.profile);
  const model = account.userProducts ? "User Products (family_name)" : "anterior (title)";
  output(
    g.json,
    { profile: g.profile, ...account, expires_at: new Date(t.expires_at).toISOString(), can_refresh: !!t.refresh_token },
    `${account.nickname} (${account.user_id})${account.test ? ", usuario de test" : ", cuenta real"}
Modelo de publicación: ${model}
Token vigente hasta: ${new Date(t.expires_at).toLocaleString("es-CL")}; se renueva solo: ${t.refresh_token ? "sí" : "no"}`,
  );
}

export function authLogout(g: Globals): void {
  rmSync(paths.tokens(g.profile), { force: true });
  output(g.json, { ok: true }, `Sesión del perfil "${g.profile}" borrada de este equipo. Para revocar el permiso, hazlo en tu cuenta de Mercado Libre.`);
}

export async function testUserCreate(g: Globals, opts: GateOptions): Promise<void> {
  const api = new Api(g.profile);
  const account = await getAccount(api);
  if (account.test) throw new MeliError("Los usuarios de test se crean desde tu cuenta real");
  await gate({ account, json: g.json }, [
    { action: "crear un usuario de test en Chile", changes: [{ field: "site_id", to: SITE }], notes: ["puedes tener hasta 10 y vencen tras 60 días sin actividad"] },
  ], opts);
  const user = await api.post<{ id: number; nickname: string; password: string }>("/users/test_user", { site_id: SITE });
  // Mercado Libre no permite volver a consultar estas credenciales.
  writeSecret(paths.testUsers(), [...(readJson<unknown[]>(paths.testUsers()) ?? []), { ...user, created_at: new Date().toISOString() }]);
  chmodSync(paths.testUsers(), 0o600);
  output(
    g.json,
    { id: user.id, nickname: user.nickname, credentials_file: paths.testUsers() },
    `Creado ${user.nickname} (${user.id}). La clave quedó en ${paths.testUsers()}.
Para usarlo, entra con esa cuenta en una ventana privada y corre: ${loginCmd("test")}`,
  );
}

// ---------- Categorías ----------

export async function categoriesSearch(g: Globals, text: string): Promise<void> {
  const rows = await new Api(g.profile).get<{ category_id: string; category_name: string; domain_name: string }[]>(
    `/sites/${SITE}/domain_discovery/search`,
    { q: text, limit: 8 },
  );
  output(g.json, rows, rows.length ? table([["CATEGORÍA", "NOMBRE", "DOMINIO"], ...rows.map((r) => [r.category_id, r.category_name, r.domain_name])]) : "Sin resultados. Prueba con un título más descriptivo.");
}

export async function categoriesShow(g: Globals, id: string, all: boolean): Promise<void> {
  const api = new Api(g.profile);
  const [cat, attrs] = await Promise.all([getCategory(api, id), getCategoryAttributes(api, id)]);
  const need = (a: CategoryAttribute) =>
    hasTag(a, "required") ? "obligatorio" : hasTag(a, "new_required") ? "obligatorio si es nuevo" : hasTag(a, "conditional_required") ? "según el caso" : "";
  const visible = attrs.filter((a) => !hasTag(a, "read_only") && (all || need(a)));
  const s = cat.settings;
  output(
    g.json,
    {
      id: cat.id,
      name: cat.name,
      path: cat.path_from_root?.map((x) => x.name),
      children: cat.children_categories,
      settings: s,
      attributes: visible.map((a) => ({ id: a.id, name: a.name, need: need(a) || "opcional", type: a.value_type, max_length: a.value_max_length, values: a.values?.map((v) => v.name), units: a.allowed_units?.map((u) => u.name) })),
    },
    [
      `${cat.id} ${cat.path_from_root?.map((x) => x.name).join(" > ") ?? cat.name}`,
      cat.children_categories?.length
        ? `No es final. Subcategorías: ${cat.children_categories.map((c) => `${c.id} ${c.name}`).join(", ")}`
        : `Nombre hasta ${s.max_title_length ?? "?"} caracteres, hasta ${s.max_pictures_per_item ?? "?"} fotos, precio mínimo ${s.minimum_price ? clp(s.minimum_price) : "sin mínimo"}`,
      "",
      visible.length ? table([["ATRIBUTO", "NOMBRE", "", "VALORES"], ...visible.map((a) => [a.id, a.name, need(a), valuesOf(a)])]) : "Sin atributos obligatorios",
    ].join("\n"),
  );
}

const valuesOf = (a: CategoryAttribute) => {
  if (a.allowed_units?.length) return `número y unidad (${a.allowed_units.map((u) => u.name).join(", ")})`;
  const v = a.values?.slice(0, 6).map((x) => x.name).join(", ");
  return v ? `${v}${a.values!.length > 6 ? ", …" : ""}` : a.value_type;
};

// ---------- Catálogo ----------

export async function validate(g: Globals, skus: string[], offline: boolean): Promise<void> {
  const ws = Workspace.find();
  const products = ws.select(skus, g.profile);
  const ctx = offline ? undefined : await openCtx(g.profile, g.json);
  const rows = [];
  for (const p of products) {
    const f = checkLocal(p);
    try {
      const pics = ws.pictures(p);
      if (ctx) {
        const r = await checkRemote(ctx, p, pics.map((pic) => ({ pic, id: ctx.state.upload(pic.key) })));
        f.errors.push(...r.errors);
        f.warnings.push(...r.warnings);
      }
    } catch (e) {
      if (!(e instanceof MeliError) || e.exitCode === EXIT.auth) throw e;
      f.errors.push(e.message);
    }
    rows.push({ sku: p.sku, file: p.file, ok: !f.errors.length, ...f });
  }
  output(
    g.json,
    { mode: offline ? "offline" : "online", results: rows },
    rows.map((r) => [`${r.ok ? "✓" : "✗"} ${r.sku}`, ...r.errors.map((e) => `    error: ${e}`), ...r.warnings.map((w) => `    aviso: ${w}`)].join("\n")).join("\n"),
  );
  if (rows.some((r) => !r.ok)) process.exitCode = EXIT.error;
}

/** El JSON de POST /items tal como saldría, para revisarlo o usarlo con curl. */
export function payload(g: Globals, skus: string[], legacy: boolean): void {
  const ws = Workspace.find();
  const all = ws.select(skus, g.profile).map((p) => createPayload(p, !legacy, ws.pictures(p).map((x) => ({ source: x.source }))));
  output(true, all.length === 1 ? all[0] : all, "");
}

export async function planCmd(g: Globals, skus: string[], opts: PlanOptions): Promise<void> {
  const ctx = await openCtx(g.profile, g.json);
  const planned = await plan(ctx, ctx.ws.select(skus, g.profile), opts);
  const steps = planned.map((x) => x.step);
  output(g.json, { account: ctx.account, steps }, `${renderSteps(ctx.account, steps)}\n\n${summary(planned)}`);
}

const summary = (planned: Awaited<ReturnType<typeof plan>>) => {
  const n = (kind: string) => planned.filter((x) => x.kind === kind && !x.step.blocked).length;
  return `${n("create")} por publicar, ${n("update")} por actualizar, ${n("none")} sin cambios, ${planned.filter((x) => x.step.blocked).length} bloqueados`;
};

export async function applyCmd(g: Globals, skus: string[], opts: PlanOptions & GateOptions): Promise<void> {
  const ctx = await openCtx(g.profile, g.json);
  const planned = (await plan(ctx, ctx.ws.select(skus, g.profile), opts)).filter((x) => hasChanges(x) || x.step.blocked);
  const steps = planned.map((x) => x.step);
  if (!planned.length) return output(g.json, { applied: false, results: [] }, "Nada que aplicar: Mercado Libre ya está igual que los archivos.");
  if (steps.every((s) => s.blocked)) {
    output(g.json, { applied: false, account: ctx.account, steps }, renderSteps(ctx.account, steps));
    process.exitCode = EXIT.error;
    return;
  }
  await gate(ctx, steps, opts);
  const results: Result[] = [];
  for (const x of planned) results.push(await apply(ctx, x));
  report(g, results);
}

function report(g: Globals, results: Result[]): void {
  output(
    g.json,
    { applied: true, results },
    results
      .map((r) =>
        [
          `${r.ok ? "✓" : "✗"} ${r.sku}${r.item_id ? ` ${r.item_id}` : ""}: ${r.ok ? "listo" : "con problemas"}${r.status ? ` (${r.status})` : ""}`,
          ...(r.permalink ? [`    ${r.permalink}`] : []),
          ...r.messages.map((m) => `    ${m}`),
        ].join("\n"),
      )
      .join("\n"),
  );
  if (results.some((r) => !r.ok)) process.exitCode = EXIT.error;
}

export async function status(g: Globals, skus: string[]): Promise<void> {
  const ctx = await openCtx(g.profile, g.json);
  const names = skus.length ? skus : [...new Set([...ctx.ws.load().products.filter((p) => !p.profile || p.profile === g.profile).map((p) => p.sku), ...ctx.state.skus()])];
  const ids = names.map((sku) => ctx.state.get(sku)?.item_id).filter((x): x is string => !!x);
  const { found, failed } = await getSummaries(ctx.api, ids);
  const byId = new Map(found.map((i) => [i.id, i]));
  const rows = names.map((sku) => {
    const id = ctx.state.get(sku)?.item_id;
    return { sku, item_id: id, published: !!id, ...(id ? byId.get(id) ?? { error: `HTTP ${failed.find((f) => f.id === id)?.status ?? "sin datos"}` } : {}) };
  });
  output(g.json, rows, rows.length ? itemsTable(rows) : "No hay productos");
}

export async function items(g: Globals, filterStatus?: string): Promise<void> {
  const ctx = await openCtx(g.profile, g.json);
  const { ids, total } = await searchItemIds(ctx.api, ctx.account.user_id, { status: filterStatus });
  const { found, failed } = await getSummaries(ctx.api, ids);
  const rows = found.map((i) => ({ sku: ctx.state.skuOf(i.id), item_id: i.id, published: true, ...i }));
  const missing = total - found.length;
  output(
    g.json,
    { total, shown: found.length, failed, items: rows },
    [found.length ? itemsTable(rows) : "La cuenta no tiene publicaciones", ...(missing > 0 ? [`Faltan ${missing} de ${total} por mostrar`] : [])].join("\n"),
  );
}

type Row = { sku?: string; item_id?: string; published: boolean; error?: string } & Partial<Awaited<ReturnType<typeof getSummaries>>["found"][number]>;
const itemsTable = (rows: Row[]) =>
  table([
    ["SKU", "PUBLICACIÓN", "ESTADO", "PRECIO", "STOCK", "VENDIDOS", "TÍTULO"],
    ...rows.map((r) => [
      r.sku ?? "(sin enlazar)",
      r.item_id ?? "-",
      r.published ? r.error ?? [r.status, ...(r.sub_status ?? [])].join("/") : "sin publicar",
      r.price === undefined ? "" : clp(r.price),
      String(r.available_quantity ?? ""),
      String(r.sold_quantity ?? ""),
      r.title ?? "",
    ]),
  ]);

export async function link(g: Globals, sku: string, itemId: string): Promise<void> {
  const ctx = await openCtx(g.profile, g.json);
  ctx.ws.select([sku], g.profile);
  const current = ctx.state.get(sku)?.item_id;
  if (current && current !== itemId) throw new MeliError(`${sku} ya está enlazado a ${current}. Primero: meli unlink ${sku}`);
  const owner = ctx.state.skuOf(itemId);
  if (owner && owner !== sku) throw new MeliError(`${itemId} ya está enlazado a ${owner}`);
  const item = await getItem(ctx.api, itemId);
  if (item.seller_id !== ctx.account.user_id) throw new MeliError(`${itemId} no es de tu cuenta`);
  if (!current) ctx.state.set(sku, { item_id: itemId });
  output(g.json, { sku, item_id: itemId, title: item.title }, `${sku} enlazado a ${itemId} (${item.title}). Revisa las diferencias con: meli plan ${sku}`);
}

export async function unlink(g: Globals, sku: string): Promise<void> {
  const ctx = await openCtx(g.profile, g.json);
  const e = ctx.state.get(sku);
  if (!e) throw new MeliError(`${sku} no tiene publicación registrada`);
  ctx.state.set(sku, undefined);
  output(g.json, { sku, was: e.item_id }, `${sku} ya no está enlazado${e.item_id ? ` a ${e.item_id}` : ""}. En Mercado Libre no cambió nada.`);
}

// ---------- Ciclo de vida ----------

const LIFECYCLE = {
  pause: { to: "paused", label: "pausar" },
  activate: { to: "active", label: "reactivar" },
  close: { to: "closed", label: "CERRAR (definitivo: no se puede reabrir)" },
} as const;

export async function lifecycle(g: Globals, action: keyof typeof LIFECYCLE, skus: string[], opts: GateOptions): Promise<void> {
  const ctx = await openCtx(g.profile, g.json);
  const { to, label } = LIFECYCLE[action];
  const steps: Step[] = [];
  for (const sku of new Set(skus)) {
    const item = await linkedItem(ctx, sku);
    const step: Step = { sku, item_id: item.id, action: label, changes: [{ field: "status", from: item.status, to }], notes: [item.title] };
    if (item.status === to) step.blocked = `ya está en ${to}`;
    else if (item.status === "closed") step.blocked = "está cerrada y no se puede reabrir";
    else if (action === "activate" && item.available_quantity === 0) step.blocked = `no tiene stock. Usa: meli stock ${sku} <cantidad>`;
    steps.push(step);
  }
  await runSteps(ctx, steps, opts, async (s) => {
    await ctx.api.put(`/items/${s.item_id}`, { status: to });
  });
}

export async function setPrice(g: Globals, sku: string, value: number, opts: GateOptions): Promise<void> {
  const ctx = await openCtx(g.profile, g.json);
  const item = await linkedItem(ctx, sku);
  const from = await getStandardPrice(ctx.api, item);
  const step: Step = { sku, item_id: item.id, action: "cambiar precio", changes: [{ field: "price", from, to: value }], notes: [item.title] };
  await runSteps(ctx, [step], opts, async (_s, r) => {
    r.messages.push(...((await ctx.api.put<RemoteItem>(`/items/${item.id}`, { price: value }))?.warnings ?? []).map((w) => w.message ?? ""));
    const now = await getStandardPrice(ctx.api, await getItem(ctx.api, item.id));
    if (now !== value) throw new MeliError(`el precio quedó en ${now}. Revisa si la publicación tiene automatización de precios`);
    saveField(ctx, sku, "price", value, r);
  });
}

export async function setStock(g: Globals, sku: string, value: number, opts: GateOptions): Promise<void> {
  const ctx = await openCtx(g.profile, g.json);
  const item = await linkedItem(ctx, sku);
  const notes = [item.title];
  if (value === 0) notes.push("con stock 0 la publicación queda pausada");
  if (value > 0 && item.sub_status?.includes("out_of_stock")) notes.push("estaba pausada por falta de stock: se reactiva sola");
  const step: Step = { sku, item_id: item.id, action: "cambiar stock", changes: [{ field: "available_quantity", from: item.available_quantity, to: value }], notes };
  await runSteps(ctx, [step], opts, async (_s, r) => {
    await ctx.api.put(`/items/${item.id}`, { available_quantity: value });
    const now = (await getItem(ctx.api, item.id)).available_quantity;
    if (now !== value) throw new MeliError(`el stock quedó en ${now} y no en ${value}`);
    saveField(ctx, sku, "available_quantity", value, r);
  });
}

function saveField(ctx: Ctx, sku: string, field: "price" | "available_quantity", value: number, r: Result): void {
  const p = ctx.ws.load().products.find((x) => x.sku === sku);
  if (!p) {
    r.messages.push(`no encontré el archivo de ${sku}: el cambio quedó solo en Mercado Libre`);
    return;
  }
  ctx.ws.setField(p, field, value);
  r.messages.push(`${p.file} actualizado`);
}

async function linkedItem(ctx: Ctx, sku: string): Promise<RemoteItem> {
  const id = ctx.state.get(sku)?.item_id;
  if (!id) throw new MeliError(`${sku} no tiene publicación registrada en el perfil ${ctx.profile}`);
  const item = await getItem(ctx.api, id);
  if (item.seller_id !== ctx.account.user_id) throw new MeliError(`${id} es de otra cuenta`);
  return item;
}

async function runSteps(ctx: Ctx, steps: Step[], opts: GateOptions, run: (s: Step, r: Result) => Promise<void>): Promise<void> {
  if (steps.every((s) => s.blocked)) {
    output(ctx.json, { applied: false, account: ctx.account, steps }, renderSteps(ctx.account, steps));
    process.exitCode = EXIT.error;
    return;
  }
  await gate(ctx, steps, opts);
  const results: Result[] = [];
  for (const s of steps) {
    const r: Result = { sku: s.sku!, item_id: s.item_id, action: s.action, ok: false, messages: [] };
    results.push(r);
    if (s.blocked) {
      r.messages.push(s.blocked);
      continue;
    }
    try {
      await run(s, r);
      r.ok = true;
      const item = await getItem(ctx.api, s.item_id!);
      r.status = [item.status, ...(item.sub_status ?? [])].join("/");
      r.permalink = item.permalink;
    } catch (e) {
      if (!(e instanceof MeliError)) throw e;
      r.messages.push(r.ok ? `no pude releer la publicación: ${e.message}` : e.message);
    }
  }
  report(ctx, results);
}

// ---------- Ventas y preguntas ----------

interface Order {
  id: number;
  status: string;
  date_created: string;
  total_amount: number;
  shipping?: { id?: number };
  tags?: string[];
  order_items: { item: { id: string; title: string; seller_sku?: string | null }; quantity: number; unit_price: number; sale_fee?: number }[];
}

export async function orders(g: Globals, opts: { status?: string; days?: number; limit: number }): Promise<void> {
  const ctx = await openCtx(g.profile, g.json);
  const from = opts.days ? new Date(Date.now() - opts.days * 86_400_000).toISOString().replace(/:\d\d:\d\d\.\d+Z$/, ":00:00.000-00:00") : undefined;
  const results: Order[] = [];
  let total = 0;
  while (results.length < opts.limit) {
    const r = await ctx.api.get<{ results: Order[]; paging: { total: number } }>("/orders/search", {
      seller: ctx.account.user_id,
      "order.status": opts.status,
      "order.date_created.from": from,
      sort: "date_desc",
      limit: Math.min(50, opts.limit - results.length),
      offset: results.length,
    });
    total = r.paging.total;
    results.push(...r.results);
    if (!r.results.length || results.length >= total) break;
  }
  const rows = results.map((o) => [
    String(o.id),
    o.date_created.slice(0, 16).replace("T", " "),
    o.status + (o.tags?.includes("fraud_risk_detected") ? " ¡FRAUDE: NO DESPACHAR!" : ""),
    clp(o.total_amount),
    o.order_items.map((i) => `${i.quantity}x ${i.item.seller_sku ?? ctx.state.skuOf(i.item.id) ?? i.item.id} ${i.item.title}`).join("; "),
  ]);
  output(
    g.json,
    { total, shown: results.length, orders: results },
    [rows.length ? table([["ORDEN", "FECHA", "ESTADO", "TOTAL", "PRODUCTOS"], ...rows]) : "Sin órdenes", `${results.length} de ${total}`].join("\n"),
  );
}

export async function order(g: Globals, id: string): Promise<void> {
  output(true, await new Api(g.profile).get(`/orders/${numeric(id)}`), "");
}

interface Question {
  id: number;
  item_id: string;
  seller_id: number;
  status: string;
  text: string;
  date_created: string;
  answer?: { text: string } | null;
}

export async function questions(g: Globals, opts: { all: boolean; sku?: string; limit: number }): Promise<void> {
  const ctx = await openCtx(g.profile, g.json);
  const item = opts.sku ? (await linkedItem(ctx, opts.sku)).id : undefined;
  const r = await ctx.api.get<{ total: number; questions: Question[] }>("/questions/search", {
    ...(item ? { item } : { seller_id: ctx.account.user_id }),
    status: opts.all ? undefined : "UNANSWERED",
    sort_fields: "date_created",
    sort_types: "DESC",
    api_version: 4,
    limit: opts.limit,
  });
  output(
    g.json,
    { total: r.total, shown: r.questions.length, questions: r.questions },
    [
      ...r.questions.map((q) => `${q.id}  ${q.date_created.slice(0, 16).replace("T", " ")}  ${ctx.state.skuOf(q.item_id) ?? q.item_id}  ${q.status}\n    ${q.text}${q.answer?.text ? `\n    ↳ ${q.answer.text}` : ""}`),
      `${r.questions.length} de ${r.total}`,
    ].join("\n"),
  );
}

export async function answer(g: Globals, id: string, text: string, opts: GateOptions): Promise<void> {
  const clean = text.trim();
  if (!clean) throw new MeliError("La respuesta está vacía");
  if (clean.length > 2000) throw new MeliError(`La respuesta tiene ${clean.length} caracteres y el máximo es 2.000`);
  const api = new Api(g.profile);
  const account = await getAccount(api);
  const q = await api.get<Question>(`/questions/${numeric(id)}`, { api_version: 4 });
  if (q.seller_id !== account.user_id) throw new MeliError("Esa pregunta no es de tu cuenta");
  if (q.status !== "UNANSWERED") throw new MeliError(`La pregunta está en estado ${q.status}: no se puede responder`);
  await gate(
    { account, json: g.json },
    [{ item_id: q.item_id, action: `responder la pregunta ${q.id} (la ve el comprador y queda pública)`, changes: [{ field: "pregunta", to: q.text }, { field: "respuesta", to: clean }], notes: [] }],
    opts,
  );
  await api.post("/answers", { question_id: q.id, text: clean });
  output(g.json, { applied: true, question_id: q.id }, `Respondida la pregunta ${q.id}`);
}

function numeric(id: string): string {
  if (!/^\d+$/.test(id)) throw new MeliError(`Id inválido: ${id}`);
  return id;
}
