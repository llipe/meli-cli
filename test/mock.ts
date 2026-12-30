import { spawn } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const REPO = resolve(import.meta.dirname, "..");
const USER = 111;

export interface Call {
  method: string;
  path: string;
  query: Record<string, string>;
  body: any;
}

/** Imita la parte de la API de Mercado Libre que usa el CLI, con las formas de su documentación. */
export class MockMeli {
  calls: Call[] = [];
  items = new Map<string, any>();
  descriptions = new Map<string, string>();
  tags = ["user_product_seller", "test_user"];
  site = "MLC";
  access = "access-1";
  refresh = "refresh-1";
  refreshes = 0;
  /** Permite forzar una respuesta: devuelve [status, body], "drop" para cortar, o undefined. */
  intercept?: (c: Call) => [number, unknown] | "drop" | undefined;
  validateCauses: any[] = [];
  ignorePrice = false;
  private server!: Server;
  private nextId = 1000;

  async start() {
    this.server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (d) => chunks.push(d));
      req.on("end", () => {
        const url = new URL(req.url!, "http://x");
        const raw = Buffer.concat(chunks);
        const type = req.headers["content-type"] ?? "";
        const body = type.includes("json") ? JSON.parse(raw.toString()) : type.includes("urlencoded") ? Object.fromEntries(new URLSearchParams(raw.toString())) : raw.toString("latin1");
        const call: Call = { method: req.method!, path: url.pathname, query: Object.fromEntries(url.searchParams), body };
        this.calls.push(call);
        const out = this.intercept?.(call) ?? this.route(call, req.headers.authorization);
        if (out === "drop") return void req.socket.destroy();
        const [status, data] = out;
        res.writeHead(status, { "content-type": "application/json" });
        res.end(data === undefined ? "" : JSON.stringify(data));
      });
    });
    await new Promise<void>((r) => this.server.listen(0, "127.0.0.1", r));
    return this;
  }
  stop() {
    this.server.closeAllConnections();
    this.server.close();
  }
  get base() {
    return `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }
  writes() {
    return this.calls.filter((c) => c.method !== "GET" && !["/oauth/token", "/items/validate"].includes(c.path));
  }

  addItem(over: Record<string, unknown> = {}) {
    const id = `MLC${this.nextId++}`;
    const item = {
      id, title: "Galleta de avena", family_name: "Galleta de avena", seller_id: USER, category_id: "MLC100", price: 5000,
      available_quantity: 10, sold_quantity: 0, listing_type_id: "gold_special", status: "active", sub_status: [],
      permalink: `https://articulo.mercadolibre.cl/${id}`, pictures: [{ id: "p" }], attributes: [], sale_terms: [], ...over,
    };
    this.items.set(id, item);
    return item;
  }

  private route(c: Call, authorization?: string): [number, unknown] {
    if (c.path === "/oauth/token") {
      if (c.body.grant_type === "refresh_token") {
        if (c.body.refresh_token !== this.refresh) return [400, { error: "invalid_grant", message: "already used", status: 400, cause: [] }];
        this.refreshes++;
      }
      this.access = `access-${this.refreshes + 10}`;
      this.refresh = `refresh-${this.refreshes + 10}`;
      return [200, { access_token: this.access, refresh_token: this.refresh, expires_in: 21600, user_id: USER }];
    }
    if (authorization !== `Bearer ${this.access}`) return [401, { message: "invalid access token", error: "not_found", status: 401 }];

    let m: RegExpMatchArray | null;
    if (c.path === `/users/${USER}`) return [200, { id: USER, nickname: "TESTUSER", site_id: this.site, tags: this.tags }];
    if (c.path === `/users/${USER}/items/search`) {
      let all = [...this.items.values()];
      if (c.query.seller_sku) all = all.filter((i) => i.attributes.some((a: any) => a.id === "SELLER_SKU" && a.value_name === c.query.seller_sku));
      if (c.query.status) all = all.filter((i) => i.status === c.query.status);
      const o = Number(c.query.offset);
      return [200, { results: all.slice(o, o + Number(c.query.limit)).map((i) => i.id), paging: { total: all.length } }];
    }
    if (c.path === "/items/bulk") {
      const ids = c.query.ids!.split(",");
      if (ids.length > 20) return [400, { message: "too many ids" }];
      // Como la API real: con attributes, cada fila trae solo los campos pedidos, también en la raíz.
      const wanted = c.query.attributes?.split(",");
      const root = (row: { id: string; status_code: number; body: unknown }) =>
        wanted ? Object.fromEntries(Object.entries(row).filter(([k]) => k === "body" || wanted.includes(k))) : row;
      return [200, ids.map((id) => root(this.items.has(id) ? { id, status_code: 200, body: this.items.get(id) } : { id, status_code: 404, body: {} }))];
    }
    if (c.path === "/categories/MLC100") {
      return [200, { id: "MLC100", name: "Galletas", path_from_root: [{ name: "Alimentos" }, { name: "Galletas" }], children_categories: [],
        settings: { listing_allowed: true, max_title_length: 60, max_pictures_per_item: 12, minimum_price: 1000 } }];
    }
    if (c.path === "/categories/MLC100/attributes") {
      return [200, [
        { id: "BRAND", name: "Marca", tags: { required: true }, value_type: "string" },
        { id: "GTIN", name: "Código universal de producto", tags: { conditional_required: true }, value_type: "string" },
        { id: "SALE_FORMAT", name: "Formato de venta", tags: {}, value_type: "list", values: [{ id: "1", name: "Unidad" }, { id: "2", name: "Pack" }] },
      ]];
    }
    if (c.path === "/items/validate") {
      const causes = [...this.validateCauses];
      if (!c.body.pictures) causes.push({ type: "error", code: "item.listing_type_id.requiresPictures", message: "Item pictures are mandatory" });
      return causes.length ? [400, { message: "Validation error", error: "validation_error", status: 400, cause: causes }] : [204, undefined];
    }
    if (c.path === "/pictures/items/upload") return [201, { id: `pic-${this.calls.length}` }];
    if (c.path === "/items" && c.method === "POST") {
      const item = this.addItem({ ...c.body, title: c.body.title ?? `${c.body.family_name} (título de ML)`, family_name: c.body.family_name ?? null });
      return [201, item];
    }
    if ((m = c.path.match(/^\/items\/(MLC\d+)(\/.*)?$/))) {
      const item = this.items.get(m[1]!);
      if (!item) return [404, { message: "not found", status: 404 }];
      const sub = m[2];
      if (sub === "/prices") return [200, { prices: [{ type: "promotion", amount: 1, conditions: { context_restrictions: ["channel_marketplace"] } }, { type: "standard", amount: item.price, conditions: { context_restrictions: [] } }] }];
      if (sub === "/description") {
        if (c.method === "GET") return this.descriptions.has(item.id) ? [200, { plain_text: this.descriptions.get(item.id) }] : [404, { status: 404 }];
        if (c.method === "POST" && this.descriptions.has(item.id)) return [400, { message: "already has description", status: 400 }];
        this.descriptions.set(item.id, c.body.plain_text);
        return [200, {}];
      }
      if (sub === "/listing_type") return (item.listing_type_id = c.body.id), [200, item];
      if (c.method === "PUT") {
        const { attributes, sale_terms, price, ...rest } = c.body;
        Object.assign(item, rest);
        if (price !== undefined && !this.ignorePrice) item.price = price;
        const mergeInto = (key: string, list?: any[]) => list?.forEach((a) => (item[key] = [...item[key].filter((x: any) => x.id !== a.id), a]));
        mergeInto("attributes", attributes);
        mergeInto("sale_terms", sale_terms);
        if (rest.available_quantity === 0) Object.assign(item, { status: "paused", sub_status: ["out_of_stock"] });
        else if (rest.available_quantity > 0 && item.sub_status.includes("out_of_stock")) Object.assign(item, { status: "active", sub_status: [] });
      }
      return [200, item];
    }
    if (c.path === "/orders/search") {
      return [200, { results: [{ id: 9, status: "paid", date_created: "2026-12-20T10:00:00.000-04:00", total_amount: 5000, tags: ["paid", "fraud_risk_detected"],
        order_items: [{ item: { id: "MLC1", title: "Galleta", seller_sku: "GAL-1" }, quantity: 2, unit_price: 2500 }] }], paging: { total: 1 } }];
    }
    if (c.path === "/questions/search") return [200, { total: 1, questions: [{ id: 77, item_id: "MLC1", status: "UNANSWERED", text: "¿Tiene gluten?", date_created: "2026-12-20T10:00:00.000-04:00", answer: null }] }];
    if (c.path === "/questions/77") return [200, { id: 77, item_id: "MLC1", seller_id: USER, status: "UNANSWERED", text: "¿Tiene gluten?" }];
    if (c.path === "/answers") return [200, { id: 77, status: "ANSWERED" }];
    if (c.path === "/users/test_user") return [201, { id: 5, nickname: "TETE5", password: "clave-secreta", site_status: "active" }];
    return [404, { message: `sin ruta ${c.method} ${c.path}`, status: 404 }];
  }
}

export const PRODUCT = `# comentario que se conserva
sku: GAL-1
name: Galleta de avena
category_id: MLC100
price: 5000 # pesos
available_quantity: 10
pictures:
  - images/GAL-1/1.jpg
attributes:
  BRAND: Propia
  GTIN: "0780000000017"
package: { height_cm: 5, width_cm: 10, length_cm: 15, weight_g: 200 }
description: |
  Galleta de avena.
`;

/** Espacio de trabajo y configuración temporales, con sesión iniciada. */
export class Sandbox {
  readonly root = mkdtempSync(join(tmpdir(), "meli-ws-"));
  readonly config = mkdtempSync(join(tmpdir(), "meli-cfg-"));
  constructor(readonly mock: MockMeli) {
    for (const d of ["products", "bases", "images/GAL-1", "state"]) mkdirSync(join(this.root, d), { recursive: true });
    cpSync(join(REPO, "bases/default.yaml"), join(this.root, "bases/default.yaml"));
    cpSync(join(REPO, "products/_plantilla.yaml"), join(this.root, "products/_plantilla.yaml"));
    writeFileSync(join(this.root, "images/GAL-1/1.jpg"), "foto-1");
    this.write("products/gal-1.yaml", PRODUCT);
    writeFileSync(join(this.config, "app.json"), JSON.stringify({ client_id: "app", client_secret: "secreto", redirect_uri: "https://localhost/callback", pkce: true }));
    this.session(3_600_000);
  }
  session(ttl: number, access = this.mock.access) {
    writeFileSync(join(this.config, "tokens.default.json"), JSON.stringify({ access_token: access, refresh_token: this.mock.refresh, expires_at: Date.now() + ttl, user_id: USER }));
  }
  write(file: string, text: string) {
    writeFileSync(join(this.root, file), text);
  }
  read(file: string) {
    return readFileSync(join(this.root, file), "utf8");
  }
  state() {
    return JSON.parse(this.read("state/default.json"));
  }

  run(...args: string[]): Promise<{ code: number; out: string; err: string; json: any }> {
    return new Promise((done) => {
      const p = spawn(process.execPath, [join(REPO, "dist/cli.js"), ...args], {
        cwd: this.root,
        env: { ...process.env, MELI_API_BASE: this.mock.base, MELI_CONFIG_DIR: this.config, MELI_BACKOFF_MS: "1", MELI_PROFILE: "default", NO_PROXY: "*" },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let out = "";
      let err = "";
      p.stdout.on("data", (d) => (out += d));
      p.stderr.on("data", (d) => (err += d));
      p.on("close", (code) => {
        let json: any;
        try {
          json = JSON.parse(out);
        } catch {
          /* salida de texto */
        }
        done({ code: code!, out, err, json });
      });
    });
  }
  /** Vista previa y luego la misma orden con el id confirmado. */
  async confirmed(...args: string[]) {
    const preview = await this.run("--json", ...args);
    if (preview.code !== 2) throw new Error(`se esperaba vista previa: ${preview.out}${preview.err}`);
    return this.run("--json", ...args, "--confirm", preview.json.confirm_id);
  }
}
