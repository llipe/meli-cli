import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { finishLogin, readCallback, startLogin } from "../src/auth.js";
import { apiBase } from "../src/config.js";
import { MockMeli, Sandbox } from "./mock.js";

const app = { client_id: "app", client_secret: "secreto", redirect_uri: "https://localhost/callback", pkce: true };
let mock: MockMeli;
let box: Sandbox;
beforeEach(async () => {
  mock = await new MockMeli().start();
  box = new Sandbox(mock);
});
afterEach(() => mock.stop());
const tokens = () => JSON.parse(readFileSync(join(box.config, "tokens.default.json"), "utf8"));

test("login: URL de Chile con state y PKCE, y canje del code", async () => {
  const a = startLogin(app);
  const url = new URL(a.url);
  assert.equal(url.origin + url.pathname, "https://auth.mercadolibre.cl/authorization");
  assert.equal(url.searchParams.get("redirect_uri"), app.redirect_uri);
  assert.equal(url.searchParams.get("code_challenge"), createHash("sha256").update(a.verifier!).digest("base64url"));
  const code = readCallback(`https://localhost/callback?code=TG-1&state=${a.state}`, a);
  assert.throws(() => readCallback("https://localhost/callback?code=TG-1&state=otro", a), /state distinto/);
  assert.throws(() => readCallback("TG-1", a), /URL completa/);

  process.env.MELI_API_BASE = mock.base;
  const t = await finishLogin(app, code, a);
  delete process.env.MELI_API_BASE;
  assert.equal(t.refresh_token, mock.refresh);
  const body = mock.calls[0]!.body;
  assert.equal(body.code_verifier, a.verifier);
  assert.equal(body.grant_type, "authorization_code");
});

test("un token vencido se renueva y el refresh token nuevo queda guardado", async () => {
  box.session(-1000);
  assert.equal((await box.run("auth", "status")).code, 0);
  assert.equal(mock.refreshes, 1);
  assert.equal(tokens().refresh_token, mock.refresh);
  assert.equal(statSync(join(box.config, "tokens.default.json")).mode & 0o777, 0o600);
});

test("varios procesos a la vez renuevan una sola vez", async () => {
  box.session(-1000);
  const rs = await Promise.all(Array.from({ length: 6 }, () => box.run("auth", "status")));
  assert.deepEqual(rs.map((r) => r.code), [0, 0, 0, 0, 0, 0], rs.map((r) => r.err).join());
  assert.equal(mock.refreshes, 1);
});

test("un token revocado antes de tiempo (401) se renueva y se repite la llamada", async () => {
  box.session(3_600_000, "access-viejo");
  assert.equal((await box.run("auth", "status")).code, 0);
  assert.equal(mock.refreshes, 1);
});

test("si el refresh token ya no sirve, pide iniciar sesión", async () => {
  box.session(-1000);
  mock.refresh = "otro";
  const r = await box.run("auth", "status");
  assert.equal(r.code, 3);
  assert.match(r.err, /meli auth login/);
});

test("un lock abandonado no bloquea para siempre", async () => {
  box.session(-1000);
  const lock = join(box.config, "tokens.default.lock");
  writeFileSync(lock, "1");
  const old = new Date(Date.now() - 600_000);
  utimesSync(lock, old, old);
  assert.equal((await box.run("auth", "status")).code, 0);
});

test("reintenta lecturas con 429 y 5xx", async () => {
  let n = 0;
  mock.intercept = (c) => (c.path === "/users/111" && n++ < 2 ? [n === 1 ? 429 : 503, {}] : undefined);
  assert.equal((await box.run("auth", "status")).code, 0);
  assert.equal(n, 3);
});

test("los secretos no aparecen en la salida, y la API solo se puede desviar a localhost", async () => {
  mock.intercept = (c) => (c.path === "/users/111" ? [403, { message: "forbidden" }] : undefined);
  const r = await box.run("--json", "status");
  assert.ok(!/access-|refresh-|secreto/.test(r.out + r.err));
  process.env.MELI_API_BASE = "https://ejemplo.com";
  assert.throws(() => apiBase(), /servidor local/);
  delete process.env.MELI_API_BASE;
});
