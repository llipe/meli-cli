import assert from "node:assert/strict";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { MockMeli, PRODUCT, Sandbox } from "./mock.js";

let mock: MockMeli;
let box: Sandbox;
beforeEach(async () => {
  mock = await new MockMeli().start();
  box = new Sandbox(mock);
});
afterEach(() => mock.stop());

test("apply sin --confirm muestra la vista previa y no escribe nada", async () => {
  const r = await box.run("--json", "apply");
  assert.equal(r.code, 2);
  assert.equal(r.json.needs_confirmation, true);
  assert.equal(r.json.steps[0].action, "publicar (nueva publicación)");
  assert.deepEqual(mock.writes(), []);
});

test("publica: sube la foto, manda family_name, guarda el estado y la descripción", async () => {
  const r = await box.confirmed("apply");
  assert.equal(r.code, 0, r.out + r.err);
  const post = mock.calls.find((c) => c.path === "/items" && c.method === "POST")!.body;
  assert.equal(post.family_name, "Galleta de avena");
  assert.ok(!("title" in post));
  assert.equal(post.currency_id, "CLP");
  assert.match(post.pictures[0].id, /^pic-/);
  const attr = (id: string) => post.attributes.find((a: any) => a.id === id)?.value_name;
  assert.equal(attr("GTIN"), "0780000000017", "conserva el cero inicial");
  assert.equal(attr("SELLER_PACKAGE_WEIGHT"), "200 g");
  assert.equal(attr("SELLER_SKU"), "GAL-1");
  assert.deepEqual(post.sale_terms.map((t: any) => t.id), ["WARRANTY_TYPE", "WARRANTY_TIME"]);
  const id = r.json.results[0].item_id;
  assert.equal(box.state().items["GAL-1"].item_id, id);
  assert.equal(mock.descriptions.get(id), "Galleta de avena.\n");

  const again = await box.run("--json", "apply");
  assert.equal(again.code, 0);
  assert.deepEqual(again.json.results, [], "aplicar de nuevo no cambia nada");
});

test("un vendedor del modelo anterior publica con title", async () => {
  mock.tags = [];
  await box.confirmed("apply");
  const post = mock.calls.find((c) => c.path === "/items" && c.method === "POST")!.body;
  assert.equal(post.title, "Galleta de avena");
  assert.ok(!("family_name" in post));
});

test("el id de confirmación deja de servir si algo cambia después de la vista previa", async () => {
  const preview = await box.run("--json", "apply");
  box.write("products/gal-1.yaml", PRODUCT.replace("5000", "500000"));
  const r = await box.run("--json", "apply", "--confirm", preview.json.confirm_id);
  assert.equal(r.code, 2);
  assert.match(r.json.error, /algo cambió/);
  assert.deepEqual(mock.writes(), []);
});

test("cambiar el contenido de una foto también invalida la confirmación", async () => {
  const preview = await box.run("--json", "apply");
  box.write("images/GAL-1/1.jpg", "otra foto");
  const r = await box.run("--json", "apply", "--confirm", preview.json.confirm_id);
  assert.equal(r.code, 2);
  assert.deepEqual(mock.writes(), []);
});

test("actualiza solo lo distinto y nunca pisa el stock", async () => {
  await box.confirmed("apply");
  const id = box.state().items["GAL-1"].item_id;
  mock.items.get(id).available_quantity = 3; // se vendieron 7
  mock.items.get(id).sold_quantity = 7;
  box.write("products/gal-1.yaml", PRODUCT.replace("price: 5000", "price: 6000").replace("BRAND: Propia", "BRAND: Otra").replace("name: Galleta", "name: Gran galleta"));
  mock.calls = [];
  const preview = await box.run("--json", "plan");
  assert.ok(preview.json.steps[0].notes.some((n: string) => n.startsWith("stock: hay 3")));
  assert.ok(preview.json.steps[0].notes.some((n: string) => n.startsWith("name: ya tiene ventas")));
  const r = await box.confirmed("apply");
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(mock.writes().map((c) => [c.method, c.path, c.body]), [
    ["PUT", `/items/${id}`, { price: 6000, attributes: [{ id: "BRAND", value_name: "Otra" }] }],
  ]);
  assert.equal(mock.items.get(id).available_quantity, 3);
});

test("cambia fotos, tipo de publicación y descripción de algo ya publicado", async () => {
  await box.confirmed("apply");
  const id = box.state().items["GAL-1"].item_id;
  box.write("images/GAL-1/1.jpg", "foto-2");
  box.write("products/gal-1.yaml", PRODUCT.replace("Galleta de avena.\n", "Nueva.\n") + "listing_type_id: gold_pro\n");
  mock.calls = [];
  const r = await box.confirmed("apply");
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(mock.writes().map((c) => `${c.method} ${c.path}`), [
    "POST /pictures/items/upload", `PUT /items/${id}`, `POST /items/${id}/listing_type`, `PUT /items/${id}/description`,
  ]);
  assert.equal((await box.run("--json", "plan")).json.steps[0].action, "sin cambios");
});

test("avisa si Mercado Libre acepta el cambio pero ignora el precio", async () => {
  await box.confirmed("apply");
  mock.ignorePrice = true;
  const r = await box.confirmed("price", "GAL-1", "7000");
  assert.equal(r.code, 1);
  assert.match(r.json.results[0].messages.join(), /automatización de precios/);
  assert.match(box.read("products/gal-1.yaml"), /price: 5000/, "el archivo no cambia si el precio no quedó");
});

test("no duplica una publicación que ya existe con el mismo sku", async () => {
  const item = mock.addItem({ attributes: [{ id: "SELLER_SKU", value_name: "GAL-1" }] });
  const r = await box.run("--json", "apply");
  assert.equal(r.code, 1);
  assert.match(r.json.steps[0].blocked, new RegExp(`ya existe ${item.id}`));
  assert.equal((await box.run("link", "GAL-1", item.id)).code, 0);
  const plan = await box.run("--json", "plan");
  assert.equal(plan.json.steps[0].item_id, item.id);
  assert.ok(plan.json.steps[0].notes.some((n: string) => n.startsWith("fotos: esta publicación se enlazó")));
});

test("si se corta la conexión al publicar no reintenta y bloquea el segundo intento", async () => {
  mock.intercept = (c) => (c.path === "/items" && c.method === "POST" ? "drop" : undefined);
  const r = await box.confirmed("apply");
  assert.equal(r.code, 1);
  assert.equal(mock.calls.filter((c) => c.path === "/items" && c.method === "POST").length, 1);
  mock.intercept = undefined;
  const again = await box.run("--json", "apply");
  assert.equal(again.code, 1);
  assert.match(again.json.steps[0].blocked, /pudo haberse creado/);
  assert.equal((await box.run("unlink", "GAL-1")).code, 0);
  assert.equal((await box.run("--json", "apply")).code, 2);
});

test("un rechazo de POST /items no deja marca y permite corregir", async () => {
  mock.intercept = (c) => (c.path === "/items" && c.method === "POST" ? [400, { message: "Validation error", cause: [{ type: "error", code: "x", message: "marca no autorizada" }] }] : undefined);
  const r = await box.confirmed("apply");
  assert.match(r.json.results[0].messages.join(), /marca no autorizada/);
  mock.intercept = undefined;
  assert.equal((await box.confirmed("apply")).code, 0);
});

test("si falla la descripción, la publicación queda registrada y el plan la retoma", async () => {
  mock.intercept = (c) => (c.path.endsWith("/description") && c.method === "POST" ? [500, { message: "error" }] : undefined);
  const r = await box.confirmed("apply");
  assert.equal(r.code, 1);
  assert.ok(box.state().items["GAL-1"].item_id);
  mock.intercept = undefined;
  assert.deepEqual((await box.run("--json", "plan")).json.steps[0].changes.map((x: any) => x.field), ["description"]);
});

test("validate junta errores de categoría y del validador, y no escribe", async () => {
  mock.validateCauses = [{ type: "error", code: "item.price.invalid", message: "precio" }, { type: "warning", code: "w", message: "ojo" }];
  box.write("products/gal-1.yaml", PRODUCT.replace("  BRAND: Propia\n", "  SALE_FORMAT: Caja\n").replace("price: 5000", "price: 10"));
  const r = await box.run("--json", "validate");
  assert.equal(r.code, 1);
  const { errors, warnings } = r.json.results[0];
  assert.ok(errors.some((e: string) => e.includes("attributes.BRAND")));
  assert.ok(errors.some((e: string) => e.includes("el mínimo de la categoría")));
  assert.ok(errors.some((e: string) => e.includes("item.price.invalid")));
  assert.ok(!errors.some((e: string) => /pictures/i.test(e)), "las fotos aún no subidas no son error");
  assert.ok(warnings.some((w: string) => w.includes('"Caja" no está en la lista')));
  assert.deepEqual(mock.writes(), []);
});

test("los errores de los archivos se explican, y la plantilla no se publica", async () => {
  const cases: [string, RegExp][] = [
    [PRODUCT.replace('"0780000000017"', "0780000000017"), /GTIN: ponlo entre comillas/],
    [PRODUCT.replace("price: 5000", "price: 5000.5"), /price/],
    [PRODUCT.replace("sku:", "skuu: x\nsku:"), /skuu/],
    [PRODUCT.replace("Propia", "REEMPLAZAR"), /falta completar: attributes.BRAND/],
    [PRODUCT.replace("Galleta de avena.\n", "Galleta <b>rica</b>\n"), /texto plano/],
    [PRODUCT.replace("1.jpg", "9.jpg"), /no existe la foto/],
  ];
  for (const [text, expected] of cases) {
    box.write("products/gal-1.yaml", text);
    const r = await box.run("--json", "validate", "--offline");
    assert.equal(r.code, 1, text);
    assert.match(r.out, expected);
  }
  box.write("products/gal-1.yaml", box.read("products/_plantilla.yaml"));
  assert.match((await box.run("validate", "--offline")).err, /falta completar: sku/);
  assert.equal(mock.calls.length, 0, "offline no se conecta");
});

test("precio y stock cambian en Mercado Libre y en el archivo, con sus comentarios", async () => {
  await box.confirmed("apply");
  assert.equal((await box.confirmed("price", "GAL-1", "5990")).code, 0);
  assert.equal((await box.confirmed("stock", "GAL-1", "0")).json.results[0].status, "paused/out_of_stock");
  const blocked = await box.run("--json", "activate", "GAL-1");
  assert.match(blocked.json.steps[0].blocked, /no tiene stock/);
  assert.equal((await box.confirmed("stock", "GAL-1", "4")).json.results[0].status, "active");
  const yaml = box.read("products/gal-1.yaml");
  assert.match(yaml, /# comentario que se conserva/);
  assert.match(yaml, /price: 5990 # pesos/);
  assert.match(yaml, /available_quantity: 4/);
  assert.match(yaml, /GTIN: "0780000000017"/);
});

test("pausar, reactivar y cerrar; lo cerrado no se reabre", async () => {
  await box.confirmed("apply");
  const id = box.state().items["GAL-1"].item_id;
  await box.confirmed("pause", "GAL-1");
  assert.equal(mock.items.get(id).status, "paused");
  await box.confirmed("activate", "GAL-1");
  assert.equal(mock.items.get(id).status, "active");
  await box.confirmed("close", "GAL-1");
  assert.equal(mock.items.get(id).status, "closed");
  assert.match((await box.run("--json", "activate", "GAL-1")).json.steps[0].blocked, /no se puede reabrir/);
  assert.match((await box.run("--json", "apply")).json.steps[0].blocked, /no se puede reabrir/);
});

test("items lista más de una página en lotes de 20", async () => {
  for (let i = 0; i < 65; i++) mock.addItem();
  const r = await box.run("--json", "items");
  assert.equal(r.json.total, 65);
  assert.equal(r.json.shown, 65);
});

test("órdenes y preguntas; responder exige confirmación", async () => {
  assert.match((await box.run("orders", "--days", "7")).out, /FRAUDE: NO DESPACHAR.*2x GAL-1/);
  assert.match(mock.calls.at(-1)!.query["order.date_created.from"]!, /T\d\d:00:00\.000-00:00$/);
  assert.match((await box.run("questions")).out, /¿Tiene gluten\?/);
  assert.deepEqual(mock.writes(), []);
  const r = await box.confirmed("answer", "77", "Sí, contiene avena.");
  assert.equal(r.code, 0);
  assert.deepEqual(mock.writes().map((c) => c.body), [{ question_id: 77, text: "Sí, contiene avena." }]);
});

test("crear un usuario de test guarda la clave sin mostrarla", async () => {
  assert.equal((await box.run("--json", "test-user")).code, 1, "no se puede desde un usuario de test");
  mock.tags = ["user_product_seller"];
  const r = await box.confirmed("test-user");
  assert.ok(!r.out.includes("clave-secreta"));
  const file = join(box.config, "test-users.json");
  assert.match(readFileSync(file, "utf8"), /clave-secreta/);
  assert.equal(statSync(file).mode & 0o777, 0o600);
});

test("se niega a operar con una cuenta de otro país o distinta a la del estado", async () => {
  await box.confirmed("apply");
  const s = box.state();
  box.write("state/default.json", JSON.stringify({ ...s, user_id: 999 }));
  assert.match((await box.run("plan")).err, /es de la cuenta 999/);
  mock.site = "MLA";
  assert.match((await box.run("plan")).err, /es de MLA/);
});

test("sin sesión o sin terminal, dice qué hacer", async () => {
  const r = await box.run("--profile", "otro", "status");
  assert.equal(r.code, 3);
  assert.match(r.err, /meli --profile otro auth login/);
  assert.match((await box.run("auth", "setup")).err, /córrelo tú en una terminal/);
  assert.ok(!existsSync(join(box.config, "tokens.otro.json")));
});

test("un producto de prueba no se publica con otro perfil", async () => {
  box.write("products/gal-1.yaml", PRODUCT + "profile: test\n");
  assert.match((await box.run("apply")).err, /No hay productos/);
  assert.match((await box.run("apply", "GAL-1")).err, /es solo para el perfil test/);
  assert.deepEqual(mock.writes(), []);
});
