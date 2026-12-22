import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, extname, join, relative, resolve } from "node:path";
import { createHash } from "node:crypto";
import { parseDocument } from "yaml";
import { z } from "zod";
import { CURRENCY } from "./config.js";
import { MeliError } from "./errors.js";
import { readJson, writeAtomic } from "./files.js";

z.config(z.locales.es());

// ---------- Archivos de producto ----------

const attributeValue = z.union([
  z.string().min(1),
  z.number(),
  z.null(),
  z.strictObject({ value_id: z.string().optional(), value_name: z.string().nullable().optional() }),
]);

const positiveInt = z.number().int().positive();

const productSchema = z.strictObject({
  sku: z.string().regex(/^[A-Za-z0-9._-]+$/, "usa solo letras, números, punto, guion y guion bajo"),
  name: z.string().trim().min(1),
  category_id: z.string().regex(/^MLC\d+$/, "debe ser una categoría de Chile, por ejemplo MLC1234"),
  price: positiveInt,
  available_quantity: z.number().int().nonnegative(),
  currency_id: z.literal(CURRENCY).default(CURRENCY),
  buying_mode: z.string().default("buy_it_now"),
  listing_type_id: z.string(),
  condition: z.enum(["new", "used", "not_specified"]),
  pictures: z.array(z.string().min(1)).min(1),
  attributes: z.record(z.string(), attributeValue).default({}),
  package: z
    .strictObject({ height_cm: positiveInt, width_cm: positiveInt, length_cm: positiveInt, weight_g: positiveInt })
    .optional(),
  warranty: z.strictObject({ type: z.string(), time: z.string().optional() }).optional(),
  description: z.string().optional(),
  extra: z.record(z.string(), z.unknown()).default({}),
  profile: z.string().optional(),
});

export type Product = z.infer<typeof productSchema> & { file: string };
export type Attribute = { id: string; value_id?: string | null; value_name?: string | null };

export interface LoadResult {
  products: Product[];
  errors: { file: string; message: string }[];
}

export interface Picture {
  source: string;
  /** Identifica el contenido: hash del archivo local o la URL misma. */
  key: string;
  file?: string;
}

export class Workspace {
  constructor(readonly root: string) {}

  static find(start = process.env.MELI_WORKSPACE ?? process.cwd()): Workspace {
    for (let dir = resolve(start); ; dir = dirname(dir)) {
      if (existsSync(join(dir, "products")) && existsSync(join(dir, "bases"))) return new Workspace(dir);
      if (dirname(dir) === dir) {
        throw new MeliError("No encuentro las carpetas products/ y bases/. Corre meli dentro del repo o define MELI_WORKSPACE.");
      }
    }
  }

  /** Lee products/*.yaml. Los archivos que empiezan con "_" son plantillas y se ignoran. */
  load(): LoadResult {
    const dir = join(this.root, "products");
    const files = readdirSync(dir).filter((f) => /\.ya?ml$/.test(f) && !f.startsWith("_")).sort();
    const products: Product[] = [];
    const errors: LoadResult["errors"] = [];
    const seen = new Map<string, string>();
    for (const f of files) {
      const file = relative(this.root, join(dir, f));
      try {
        const p = this.parse(join(dir, f), file);
        const other = seen.get(p.sku);
        if (other) throw new MeliError(`sku ${p.sku} repetido, también está en ${other}`);
        seen.set(p.sku, file);
        products.push(p);
      } catch (e) {
        if (!(e instanceof MeliError)) throw e;
        errors.push({ file, message: e.message });
      }
    }
    return { products, errors };
  }

  /**
   * Productos pedidos, o todos los del perfil. Un producto con "profile: test" solo existe
   * para ese perfil, así una prueba no termina publicada en la cuenta real.
   */
  select(skus: string[], profile: string): Product[] {
    const { products: all, errors } = this.load();
    const products = all.filter((p) => !p.profile || p.profile === profile);
    if (skus.length === 0) {
      if (errors.length) throw new MeliError(errors.map((e) => `${e.file}:\n${e.message}`).join("\n"));
      if (!products.length) throw new MeliError("No hay productos. Copia products/_plantilla.yaml a products/<sku>.yaml y complétalo.");
      return products;
    }
    return [...new Set(skus)].map((sku) => {
      const p = products.find((x) => x.sku === sku);
      if (p) return p;
      const other = all.find((x) => x.sku === sku);
      if (other) throw new MeliError(`${sku} es solo para el perfil ${other.profile}. Usa: meli --profile ${other.profile} …`);
      const detail = errors.map((e) => `${e.file}:\n${e.message}`).join("\n");
      throw new MeliError(`No encuentro el sku ${sku} en products/${detail ? `. Hay archivos con errores:\n${detail}` : ""}`);
    });
  }

  private parse(path: string, file: string): Product {
    const own = readYaml(path);
    const baseName = own.base === undefined ? "default" : String(own.base);
    const basePath = join(this.root, "bases", `${basename(baseName)}.yaml`);
    if (!existsSync(basePath)) throw new MeliError(`no existe la base bases/${baseName}.yaml`);
    const { base: _omit, ...rest } = own;
    const merged = merge(readYaml(basePath), rest);

    const pending = findPlaceholders(merged);
    if (pending.length) throw new MeliError(`  falta completar: ${pending.join(", ")}`);

    const parsed = productSchema.safeParse(merged);
    if (!parsed.success) {
      throw new MeliError(parsed.error.issues.map((i) => `  ${i.path.join(".") || "(raíz)"}: ${i.message}`).join("\n"));
    }
    // YAML lee 0780... como número y pierde el cero inicial.
    if (typeof parsed.data.attributes.GTIN === "number") {
      throw new MeliError('  attributes.GTIN: ponlo entre comillas, por ejemplo GTIN: "7801234567890"');
    }
    return { ...parsed.data, file };
  }

  pictures(p: Product): Picture[] {
    return p.pictures.map((source) => {
      if (/^https?:\/\//.test(source)) return { source, key: source };
      const file = join(this.root, source);
      if (!existsSync(file)) throw new MeliError(`${p.file}: no existe la foto ${source}`);
      if (![".jpg", ".jpeg", ".png"].includes(extname(file).toLowerCase())) {
        throw new MeliError(`${p.file}: ${source} debe ser JPG o PNG`);
      }
      if (statSync(file).size > 10 * 1024 * 1024) throw new MeliError(`${p.file}: ${source} supera los 10 MB`);
      return { source, file, key: `sha256:${createHash("sha256").update(readFileSync(file)).digest("hex")}` };
    });
  }

  /** Cambia un campo del YAML conservando comentarios y orden. */
  setField(p: Product, field: "price" | "available_quantity", value: number): void {
    const path = join(this.root, p.file);
    const doc = parseDocument(readFileSync(path, "utf8"));
    doc.set(field, value);
    writeAtomic(path, doc.toString({ lineWidth: 0 }));
  }
}

function readYaml(path: string): Record<string, unknown> {
  const doc = parseDocument(readFileSync(path, "utf8"));
  if (doc.errors.length) throw new MeliError(`  YAML inválido: ${doc.errors[0]!.message}`);
  const data: unknown = doc.toJS();
  if (!data || typeof data !== "object" || Array.isArray(data)) throw new MeliError("  el archivo está vacío o no es un mapa");
  return data as Record<string, unknown>;
}

const isMap = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

/** El producto manda sobre la base. Los mapas se combinan; listas y valores se reemplazan. */
function merge(base: Record<string, unknown>, over: Record<string, unknown>): Record<string, unknown> {
  const out = { ...base };
  for (const [k, v] of Object.entries(over)) out[k] = isMap(v) && isMap(out[k]) ? merge(out[k], v) : v;
  return out;
}

function findPlaceholders(v: unknown, path = ""): string[] {
  if (typeof v === "string") return v.includes("REEMPLAZAR") ? [path] : [];
  if (Array.isArray(v)) return v.flatMap((x, i) => findPlaceholders(x, `${path}[${i}]`));
  if (isMap(v)) return Object.entries(v).flatMap(([k, x]) => findPlaceholders(x, path ? `${path}.${k}` : k));
  return [];
}

// ---------- Payloads ----------

export function attributesOf(p: Product): Attribute[] {
  const attrs: Attribute[] = Object.entries(p.attributes).map(([id, v]) => {
    if (v === null) return { id, value_id: null, value_name: null };
    if (typeof v === "object") return { id, ...v };
    return { id, value_name: String(v) };
  });
  if (p.package) {
    attrs.push(
      { id: "SELLER_PACKAGE_HEIGHT", value_name: `${p.package.height_cm} cm` },
      { id: "SELLER_PACKAGE_WIDTH", value_name: `${p.package.width_cm} cm` },
      { id: "SELLER_PACKAGE_LENGTH", value_name: `${p.package.length_cm} cm` },
      { id: "SELLER_PACKAGE_WEIGHT", value_name: `${p.package.weight_g} g` },
    );
  }
  attrs.push({ id: "SELLER_SKU", value_name: p.sku });
  return attrs;
}

export function saleTermsOf(p: Product): Attribute[] {
  if (!p.warranty) return [];
  const terms: Attribute[] = [{ id: "WARRANTY_TYPE", value_name: p.warranty.type }];
  if (p.warranty.time) terms.push({ id: "WARRANTY_TIME", value_name: p.warranty.time });
  return terms;
}

/**
 * Cuerpo de POST /items. Los vendedores con el tag user_product_seller mandan
 * family_name (Mercado Libre arma el título); el resto manda title.
 */
export function createPayload(p: Product, userProducts: boolean, pictures: ({ id: string } | { source: string })[]) {
  return {
    ...p.extra,
    [userProducts ? "family_name" : "title"]: p.name,
    category_id: p.category_id,
    price: p.price,
    currency_id: p.currency_id,
    available_quantity: p.available_quantity,
    buying_mode: p.buying_mode,
    listing_type_id: p.listing_type_id,
    condition: p.condition,
    ...(pictures.length ? { pictures } : {}),
    sale_terms: saleTermsOf(p),
    attributes: attributesOf(p).filter((a) => a.value_name !== null || a.value_id),
  };
}

// ---------- Estado local: qué publicación corresponde a cada sku ----------

export interface Entry {
  item_id?: string;
  /** Fotos de la última vez que se enviaron, en orden. */
  pictures?: string[];
  /** Se envió la creación y no llegó respuesta: puede existir una publicación sin registrar. */
  creating_since?: string;
}

interface StateFile {
  user_id: number;
  items: Record<string, Entry>;
  /** hash de la foto local -> id en Mercado Libre */
  uploads: Record<string, string>;
}

export class State {
  private constructor(
    private readonly path: string,
    private readonly data: StateFile,
  ) {}

  static open(ws: Workspace, profile: string, userId: number): State {
    const path = join(ws.root, "state", `${profile}.json`);
    const data = readJson<StateFile>(path) ?? { user_id: userId, items: {}, uploads: {} };
    if (data.user_id !== userId) {
      throw new MeliError(
        `state/${profile}.json es de la cuenta ${data.user_id} y la sesión es de ${userId}. Usa otro perfil con --profile para esta cuenta.`,
      );
    }
    return new State(path, data);
  }

  get(sku: string): Entry | undefined {
    return this.data.items[sku];
  }
  skuOf(itemId: string): string | undefined {
    return Object.entries(this.data.items).find(([, e]) => e.item_id === itemId)?.[0];
  }
  skus(): string[] {
    return Object.keys(this.data.items);
  }
  set(sku: string, entry: Entry | undefined): void {
    if (entry) this.data.items[sku] = entry;
    else delete this.data.items[sku];
    this.save();
  }
  upload(key: string): string | undefined {
    return this.data.uploads[key];
  }
  setUpload(key: string, id: string): void {
    this.data.uploads[key] = id;
    this.save();
  }
  private save(): void {
    writeAtomic(this.path, JSON.stringify(this.data, null, 2) + "\n");
  }
}
