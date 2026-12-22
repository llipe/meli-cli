import type { Ctx, Step } from "./context.js";
import { ApiError, NetworkError } from "./errors.js";
import { getDescription, getItem, getStandardPrice, getSummaries, searchItemIds, type RemoteItem } from "./items.js";
import { checkLocal, checkRemote, officialValidation, sameText } from "./validate.js";
import { attributesOf, createPayload, saleTermsOf, type Attribute, type Picture, type Product } from "./workspace.js";

export interface Planned {
  product: Product;
  kind: "create" | "update" | "none";
  step: Step;
  pictures: Picture[];
  /** Solo en update: cuerpo de PUT /items (sin fotos, que se resuelven al aplicar). */
  put: Record<string, unknown>;
  sendPictures: boolean;
  listingType?: string;
  description?: { text: string; exists: boolean };
}

export interface PlanOptions {
  /** Reenviar las fotos aunque no haya registro de haberlas enviado antes. */
  pictures?: boolean;
}

export interface Result {
  sku: string;
  item_id?: string;
  action: string;
  ok: boolean;
  permalink?: string;
  status?: string;
  messages: string[];
}

// ---------- Plan ----------

export async function plan(ctx: Ctx, products: Product[], opts: PlanOptions = {}): Promise<Planned[]> {
  const out: Planned[] = [];
  for (const p of products) {
    const itemId = ctx.state.get(p.sku)?.item_id;
    out.push(itemId ? await planUpdate(ctx, p, itemId, opts) : await planCreate(ctx, p));
  }
  return out;
}

async function planCreate(ctx: Ctx, p: Product): Promise<Planned> {
  const pictures = ctx.ws.pictures(p);
  const step: Step = { sku: p.sku, action: "publicar (nueva publicación)", changes: [], notes: [] };
  const planned: Planned = { product: p, kind: "create", step, pictures, put: {}, sendPictures: true };
  const payload = createPayload(p, ctx.account.userProducts, []);
  step.changes = [
    ...Object.entries(payload).map(([field, to]) => ({ field, to })),
    { field: "pictures", to: pictures.map((x) => (x.file ? `${x.source} (${x.key.slice(0, 19)})` : x.source)) },
    ...(p.description ? [{ field: "description", to: p.description }] : []),
  ];

  // Evita duplicar si ya existe una publicación viva con el mismo sku.
  const { ids } = await searchItemIds(ctx.api, ctx.account.user_id, { seller_sku: p.sku });
  const live = (ids.length ? (await getSummaries(ctx.api, ids)).found : []).filter((i) => i.status !== "closed");
  if (live.length) {
    step.blocked = `ya existe ${live.map((i) => `${i.id} (${i.status})`).join(", ")} con este sku. Para gestionarla desde aquí: meli link ${p.sku} ${live[0]!.id}`;
    return planned;
  }
  const pending = ctx.state.get(p.sku)?.creating_since;
  if (pending) {
    step.blocked = `el intento del ${pending} quedó sin respuesta y la publicación pudo haberse creado. Revisa con "meli items"; si está, usa meli link; si no está, meli unlink ${p.sku} y vuelve a aplicar`;
    return planned;
  }

  const local = checkLocal(p);
  const remote = await checkRemote(ctx, p, pictures.map((pic) => ({ pic, id: ctx.state.upload(pic.key) })));
  step.notes.push(...local.warnings, ...remote.warnings);
  const errors = [...local.errors, ...remote.errors];
  if (errors.length) step.blocked = `no pasa la validación:\n      - ${errors.join("\n      - ")}`;
  return planned;
}

async function planUpdate(ctx: Ctx, p: Product, itemId: string, opts: PlanOptions): Promise<Planned> {
  const pictures = ctx.ws.pictures(p);
  const step: Step = { sku: p.sku, item_id: itemId, action: "actualizar", changes: [], notes: [] };
  const planned: Planned = { product: p, kind: "update", step, pictures, put: {}, sendPictures: false };
  const item = await getItem(ctx.api, itemId);
  if (item.seller_id !== ctx.account.user_id) {
    step.blocked = "la publicación es de otra cuenta";
    return planned;
  }
  if (item.status === "closed") {
    step.blocked = `está cerrada y no se puede reabrir. Para publicar de nuevo: meli unlink ${p.sku} y luego meli apply ${p.sku}`;
    return planned;
  }
  const change = (field: string, from: unknown, to: unknown) => step.changes.push({ field, from, to });

  const price = await getStandardPrice(ctx.api, item);
  if (price !== p.price) {
    change("price", price, p.price);
    planned.put.price = p.price;
  }

  const nameField = item.family_name ? "family_name" : "title";
  const name = item.family_name || item.title;
  if (name !== p.name) {
    if (item.sold_quantity > 0) step.notes.push(`name: ya tiene ventas y Mercado Libre no deja cambiarlo (sigue "${name}")`);
    else {
      change("name", name, p.name);
      planned.put[nameField] = p.name;
    }
  }

  const attributes = diffAttributes(attributesOf(p), item.attributes ?? []);
  if (attributes.length) planned.put.attributes = attributes.map((d) => d.want);
  for (const d of attributes) change(`attributes.${d.want.id}`, d.have, d.want.value_name ?? d.want.value_id ?? null);
  const terms = diffAttributes(saleTermsOf(p), item.sale_terms ?? []);
  if (terms.length) planned.put.sale_terms = terms.map((d) => d.want);
  for (const d of terms) change(`sale_terms.${d.want.id}`, d.have, d.want.value_name);

  const sent = ctx.state.get(p.sku)?.pictures;
  const keys = pictures.map((x) => x.key);
  if (opts.pictures || (sent && sent.join() !== keys.join())) {
    planned.sendPictures = true;
    change("pictures", `${item.pictures?.length ?? 0} fotos`, pictures.map((x) => (x.file ? `${x.source} (${x.key.slice(0, 19)})` : x.source)));
  } else if (!sent) {
    step.notes.push("fotos: esta publicación se enlazó y no sé qué fotos tiene; no se tocan. Para reemplazarlas usa --pictures");
  }

  if (item.listing_type_id !== p.listing_type_id) {
    planned.listingType = p.listing_type_id;
    change("listing_type_id", item.listing_type_id, p.listing_type_id);
  }

  if (p.description !== undefined) {
    const current = await getDescription(ctx.api, itemId);
    if ((current ?? "").trim() !== p.description.trim()) {
      planned.description = { text: p.description, exists: !!current };
      change("description", current ?? "", p.description);
    }
  }

  // Las ventas bajan el stock en Mercado Libre: pisarlo con el del archivo sobrevendería.
  if (item.available_quantity !== p.available_quantity) {
    step.notes.push(
      `stock: hay ${item.available_quantity} publicado y ${p.available_quantity} en el archivo. apply no lo toca; usa meli stock ${p.sku} <cantidad>`,
    );
  }
  if (item.category_id !== p.category_id) {
    step.notes.push(`category_id: está en ${item.category_id} y el archivo dice ${p.category_id}; este CLI no cambia la categoría`);
  }

  const local = checkLocal(p);
  if (local.errors.length && step.changes.length) step.blocked = local.errors.join("; ");
  if (!step.changes.length) {
    planned.kind = "none";
    step.action = "sin cambios";
  }
  return planned;
}

function diffAttributes(want: Attribute[], have: Attribute[]): { want: Attribute; have: string | undefined }[] {
  const current = new Map(have.map((a) => [a.id, a]));
  return want.flatMap((w) => {
    const h = current.get(w.id);
    const wantsEmpty = !w.value_id && !w.value_name;
    const isEmpty = !h || (!h.value_id && !h.value_name);
    const equal = wantsEmpty ? isEmpty : !isEmpty && (w.value_id ? w.value_id === h!.value_id : sameText(w.value_name, h!.value_name));
    return equal ? [] : [{ want: w, have: h?.value_name ?? undefined }];
  });
}

// ---------- Apply ----------

export async function apply(ctx: Ctx, planned: Planned): Promise<Result> {
  const { product: p, step } = planned;
  const result: Result = { sku: p.sku, item_id: step.item_id, action: planned.kind, ok: false, messages: [] };
  if (step.blocked) {
    result.messages.push(step.blocked);
    return result;
  }
  try {
    if (planned.kind === "create") await create(ctx, planned, result);
    else await update(ctx, planned, result);
    result.ok = true;
  } catch (e) {
    if (!(e instanceof ApiError || e instanceof NetworkError)) throw e;
    result.messages.push(e.message);
    if (e instanceof NetworkError) result.messages.push("No sé si el cambio alcanzó a aplicarse. Corre meli plan para ver cómo quedó.");
  }
  if (result.item_id) await readBack(ctx, planned, result);
  return result;
}

async function resolvePictures(ctx: Ctx, pictures: Picture[]): Promise<({ id: string } | { source: string })[]> {
  const out = [];
  for (const pic of pictures) {
    if (!pic.file) {
      out.push({ source: pic.source });
      continue;
    }
    let id = ctx.state.upload(pic.key);
    if (!id) {
      id = (await ctx.api.upload<{ id: string }>("/pictures/items/upload", pic.file)).id;
      ctx.state.setUpload(pic.key, id);
    }
    out.push({ id });
  }
  return out;
}

async function create(ctx: Ctx, planned: Planned, result: Result): Promise<void> {
  const { product: p } = planned;
  const payload = createPayload(p, ctx.account.userProducts, await resolvePictures(ctx, planned.pictures));
  const check = await officialValidation(ctx.api, payload);
  if (check.errors.length) {
    throw new ApiError(400, "POST", "/items/validate", { message: "el validador rechazó la publicación", cause: check.errors });
  }

  ctx.state.set(p.sku, { creating_since: new Date().toISOString() });
  let item: RemoteItem;
  try {
    item = await ctx.api.post<RemoteItem>("/items", payload);
  } catch (e) {
    // Un 4xx es un rechazo claro. Sin respuesta o con 5xx la marca queda, para no duplicar.
    if (e instanceof ApiError && e.status < 500) ctx.state.set(p.sku, undefined);
    throw e;
  }
  ctx.state.set(p.sku, { item_id: item.id, pictures: planned.pictures.map((x) => x.key) });
  result.item_id = item.id;
  result.messages.push(...warningsOf(item));
  if (p.description) await ctx.api.post(`/items/${item.id}/description`, { plain_text: p.description });
}

async function update(ctx: Ctx, planned: Planned, result: Result): Promise<void> {
  const id = result.item_id!;
  const body = { ...planned.put };
  if (planned.sendPictures) body.pictures = await resolvePictures(ctx, planned.pictures);
  if (Object.keys(body).length) {
    result.messages.push(...warningsOf(await ctx.api.put<RemoteItem>(`/items/${id}`, body)));
    if (planned.sendPictures) ctx.state.set(planned.product.sku, { item_id: id, pictures: planned.pictures.map((x) => x.key) });
  }
  if (planned.listingType) await ctx.api.post(`/items/${id}/listing_type`, { id: planned.listingType });
  if (planned.description) {
    const text = { plain_text: planned.description.text };
    if (planned.description.exists) await ctx.api.put(`/items/${id}/description`, text, { api_version: 2 });
    else await ctx.api.post(`/items/${id}/description`, text);
  }
}

const warningsOf = (item?: RemoteItem) =>
  (item?.warnings ?? []).map((w) => `aviso de Mercado Libre: ${w.message ?? ""}${w.code ? ` [${w.code}]` : ""}`);

/** Vuelve a leer la publicación: Mercado Libre puede aceptar un PUT e ignorar un campo. */
async function readBack(ctx: Ctx, planned: Planned, result: Result): Promise<void> {
  try {
    const item = await getItem(ctx.api, result.item_id!);
    result.permalink = item.permalink;
    result.status = [item.status, ...(item.sub_status ?? [])].join("/");
    if (!result.ok) return;
    const p = planned.product;
    if (planned.kind === "create" || planned.put.price !== undefined) {
      const price = await getStandardPrice(ctx.api, item);
      if (price !== p.price) {
        result.ok = false;
        result.messages.push(`el precio quedó en ${price} y no en ${p.price}. Revisa si la publicación tiene automatización de precios`);
      }
    }
    const pending = diffAttributes((planned.put.attributes as Attribute[] | undefined) ?? [], item.attributes ?? []);
    if (pending.length) {
      result.messages.push(`atributos que Mercado Libre dejó con otro valor: ${pending.map((d) => `${d.want.id}=${d.have ?? "(vacío)"}`).join(", ")}`);
    }
  } catch (e) {
    if (!(e instanceof ApiError || e instanceof NetworkError)) throw e;
    result.messages.push(`no pude releer la publicación: ${e.message}`);
  }
}

export const hasChanges = (x: Planned) => x.kind !== "none";
