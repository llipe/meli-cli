import type { Api } from "./api.js";
import { clp, type Ctx } from "./context.js";
import { ApiError, type ApiCause } from "./errors.js";
import { attributesOf, createPayload, type Picture, type Product } from "./workspace.js";

export interface Findings {
  errors: string[];
  warnings: string[];
}

interface Category {
  id: string;
  name: string;
  path_from_root?: { name: string }[];
  children_categories?: { id: string; name: string }[];
  settings: {
    listing_allowed?: boolean;
    max_title_length?: number;
    max_description_length?: number;
    max_pictures_per_item?: number;
    minimum_price?: number | null;
    status?: string;
  };
}

export interface CategoryAttribute {
  id: string;
  name: string;
  tags?: Record<string, boolean> | string[];
  value_type: string;
  value_max_length?: number;
  values?: { id: string; name: string }[];
  allowed_units?: { id: string; name: string }[];
}

export const getCategory = (api: Api, id: string) => api.get<Category>(`/categories/${id}`);
export const getCategoryAttributes = (api: Api, id: string) => api.get<CategoryAttribute[]>(`/categories/${id}/attributes`);

export const hasTag = (a: CategoryAttribute, tag: string) =>
  Array.isArray(a.tags) ? a.tags.includes(tag) : a.tags?.[tag] === true;

export const sameText = (a: unknown, b: unknown) => normalize(a) === normalize(b);
const normalize = (v: unknown) =>
  String(v ?? "").normalize("NFD").replace(/\p{M}/gu, "").replace(/\s+/g, " ").trim().toLowerCase();

/** Reglas que no necesitan conexión. El esquema del YAML ya se revisó al cargarlo. */
export function checkLocal(p: Product): Findings {
  const errors: string[] = [];
  const warnings: string[] = [];
  if (p.description && (/<[a-z/!][^>]*>/i.test(p.description) || /\p{Extended_Pictographic}/u.test(p.description))) {
    errors.push("description: Mercado Libre solo acepta texto plano, sin HTML ni emojis");
  }
  if (!p.description) warnings.push("no tiene description");
  if (!p.package) warnings.push("falta package (alto, ancho, largo y peso): es obligatorio con Mercado Envíos");
  if (!p.warranty) warnings.push("no tiene warranty");
  return { errors, warnings };
}

const PICTURE_CAUSE = /pictures|requirespictures/i;

/** Categoría, atributos obligatorios y el validador oficial (POST /items/validate, que no publica). */
export async function checkRemote(ctx: Pick<Ctx, "api" | "account">, p: Product, pictures: { pic: Picture; id?: string }[]): Promise<Findings> {
  const errors: string[] = [];
  const warnings: string[] = [];
  const [cat, catAttrs] = await Promise.all([getCategory(ctx.api, p.category_id), getCategoryAttributes(ctx.api, p.category_id)]);
  const s = cat.settings;
  if (s.listing_allowed === false || cat.children_categories?.length) {
    errors.push(`category_id: no se puede publicar en "${cat.name}"; elige una categoría final`);
  }
  if (s.max_title_length && p.name.length > s.max_title_length) {
    errors.push(`name: tiene ${p.name.length} caracteres y el máximo es ${s.max_title_length}`);
  }
  if (s.minimum_price && p.price < s.minimum_price) errors.push(`price: el mínimo de la categoría es ${clp(s.minimum_price)}`);
  if (s.max_pictures_per_item && p.pictures.length > s.max_pictures_per_item) {
    errors.push(`pictures: el máximo es ${s.max_pictures_per_item}`);
  }
  if (s.max_description_length && (p.description?.length ?? 0) > s.max_description_length) {
    errors.push(`description: el máximo es ${s.max_description_length} caracteres`);
  }

  const mine = new Map(attributesOf(p).map((a) => [a.id, a]));
  const filled = (id: string) => {
    const a = mine.get(id);
    return !!a && (!!a.value_id || !!a.value_name);
  };
  for (const a of catAttrs) {
    const required = hasTag(a, "required") || (p.condition === "new" && hasTag(a, "new_required"));
    if (a.id === "ITEM_CONDITION" || hasTag(a, "fixed") || hasTag(a, "read_only")) continue;
    if (required && !filled(a.id)) errors.push(`attributes.${a.id}: falta "${a.name}", obligatorio en la categoría`);
    const value = mine.get(a.id);
    if (value?.value_name && a.value_type === "list" && a.values?.length && !hasTag(a, "multivalued")) {
      if (!a.values.some((v) => sameText(v.name, value.value_name))) {
        warnings.push(`attributes.${a.id}: "${value.value_name}" no está en la lista (${a.values.slice(0, 8).map((v) => v.name).join(", ")}${a.values.length > 8 ? ", …" : ""})`);
      }
    }
  }
  const gtin = catAttrs.find((a) => a.id === "GTIN");
  if (gtin && hasTag(gtin, "conditional_required") && !filled("GTIN") && !filled("EMPTY_GTIN_REASON")) {
    warnings.push("attributes.GTIN: agrega el código de barras o, si no tiene, EMPTY_GTIN_REASON con el motivo");
  }

  // Las fotos locales se suben recién en apply: antes de eso no hay id que validar.
  const ready = pictures.filter((x) => x.id || !x.pic.file);
  const allReady = ready.length === pictures.length;
  if (!allReady) warnings.push("fotos: se validan en apply, después de subirlas");
  const payload = createPayload(p, ctx.account.userProducts, ready.map((x) => (x.id ? { id: x.id } : { source: x.pic.source })));
  const official = await officialValidation(ctx.api, payload);
  errors.push(...official.errors.filter((c) => allReady || !isPictureCause(c)).map(causeText));
  warnings.push(...official.warnings.map(causeText));
  return { errors: [...new Set(errors)], warnings: [...new Set(warnings)] };
}

const isPictureCause = (c: ApiCause) => PICTURE_CAUSE.test(c.code ?? "") || !!c.references?.some((r) => PICTURE_CAUSE.test(r));
const causeText = (c: ApiCause) => `Mercado Libre: ${c.message ?? ""}${c.code ? ` [${c.code}]` : ""}`;

export async function officialValidation(api: Api, payload: unknown): Promise<{ errors: ApiCause[]; warnings: ApiCause[] }> {
  try {
    await api.post("/items/validate", payload); // 204 = correcto
    return { errors: [], warnings: [] };
  } catch (e) {
    if (!(e instanceof ApiError) || e.status !== 400) throw e;
    if (!e.causes.length) return { errors: [{ message: e.message }], warnings: [] };
    return {
      errors: e.causes.filter((c) => c.type !== "warning"),
      warnings: e.causes.filter((c) => c.type === "warning"),
    };
  }
}
