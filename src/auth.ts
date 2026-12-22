import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, openSync, closeSync, writeSync, rmSync, statSync } from "node:fs";
import { dirname } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import {
  AUTH_URL,
  apiBase,
  loadApp,
  loadTokens,
  loginCmd,
  paths,
  writeSecret,
  type AppCredentials,
  type Tokens,
} from "./config.js";
import { ApiError, EXIT, MeliError, NetworkError } from "./errors.js";

/** Se renueva un poco antes del vencimiento (el access token dura 6 horas). */
const EXPIRY_MARGIN_MS = 5 * 60_000;
const LOCK_STALE_MS = 90_000;
const REQUEST_TIMEOUT_MS = 30_000;

export interface LoginAttempt {
  url: string;
  state: string;
  verifier?: string;
}

export function startLogin(app: AppCredentials): LoginAttempt {
  const state = randomBytes(24).toString("base64url");
  const url = new URL(AUTH_URL);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", app.client_id);
  url.searchParams.set("redirect_uri", app.redirect_uri);
  url.searchParams.set("state", state);
  if (!app.pkce) return { url: url.toString(), state };
  const verifier = randomBytes(48).toString("base64url");
  url.searchParams.set("code_challenge", createHash("sha256").update(verifier).digest("base64url"));
  url.searchParams.set("code_challenge_method", "S256");
  return { url: url.toString(), state, verifier };
}

/** Saca el code de la URL a la que redirigió Mercado Libre y comprueba el state. */
export function readCallback(pasted: string, attempt: LoginAttempt): string {
  let url: URL;
  try {
    url = new URL(pasted.trim());
  } catch {
    throw new MeliError("Pega la URL completa de la barra de direcciones, desde https://");
  }
  const error = url.searchParams.get("error");
  if (error) throw new MeliError(`Mercado Libre rechazó la autorización: ${error}`, EXIT.auth);
  if (url.searchParams.get("state") !== attempt.state) {
    throw new MeliError("La URL no corresponde a este intento (state distinto). Vuelve a correr el login.", EXIT.auth);
  }
  const code = url.searchParams.get("code");
  if (!code) throw new MeliError("La URL no trae el parámetro code", EXIT.auth);
  return code;
}

async function tokenRequest(params: Record<string, string>): Promise<Tokens> {
  let res: Response;
  try {
    res = await fetch(`${apiBase()}/oauth/token`, {
      method: "POST",
      headers: { accept: "application/json", "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(params),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (e) {
    throw new NetworkError("POST", "/oauth/token", e);
  }
  const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) throw new ApiError(res.status, "POST", "/oauth/token", body);
  return {
    access_token: String(body.access_token),
    refresh_token: body.refresh_token ? String(body.refresh_token) : undefined,
    expires_at: Date.now() + Number(body.expires_in ?? 21600) * 1000,
    user_id: Number(body.user_id),
  };
}

export async function finishLogin(app: AppCredentials, code: string, attempt: LoginAttempt): Promise<Tokens> {
  return tokenRequest({
    grant_type: "authorization_code",
    client_id: app.client_id,
    client_secret: app.client_secret,
    code,
    redirect_uri: app.redirect_uri,
    ...(attempt.verifier ? { code_verifier: attempt.verifier } : {}),
  });
}

/**
 * El refresh token sirve una sola vez. Dos procesos renovando a la vez (tu terminal y
 * Claude Code) dejarían a uno con un token muerto, así que la renovación va con lock.
 */
export async function withLock<T>(path: string, fn: () => Promise<T>, waitMs = 60_000): Promise<T> {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const deadline = Date.now() + waitMs;
  for (;;) {
    try {
      const fd = openSync(path, "wx", 0o600);
      writeSync(fd, String(process.pid));
      closeSync(fd);
      break;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      let age = 0;
      try {
        age = Date.now() - statSync(path).mtimeMs;
      } catch {
        continue; // lo liberaron recién
      }
      if (age > LOCK_STALE_MS) {
        rmSync(path, { force: true });
        continue;
      }
      if (Date.now() > deadline) throw new MeliError(`Otro proceso está renovando el token. Si no es así, borra ${path}`);
      await sleep(100);
    }
  }
  try {
    return await fn();
  } finally {
    rmSync(path, { force: true });
  }
}

/** Devuelve un access token vigente. `rejected` es uno que la API acaba de rechazar con 401. */
export async function getAccessToken(profile: string, rejected?: string): Promise<string> {
  const usable = (t: Tokens) => t.expires_at - EXPIRY_MARGIN_MS > Date.now() && t.access_token !== rejected;
  const current = loadTokens(profile);
  if (usable(current)) return current.access_token;

  return withLock(paths.lock(profile), async () => {
    // Otro proceso pudo renovarlo mientras esperábamos el lock.
    const latest = loadTokens(profile);
    if (usable(latest)) return latest.access_token;
    if (!latest.refresh_token) {
      throw new MeliError(
        `La sesión venció y no hay refresh token. Activa offline_access en la aplicación y corre: ${loginCmd(profile)}`,
        EXIT.auth,
      );
    }
    const app = loadApp();
    let next: Tokens;
    try {
      next = await tokenRequest({
        grant_type: "refresh_token",
        client_id: app.client_id,
        client_secret: app.client_secret,
        refresh_token: latest.refresh_token,
      });
    } catch (e) {
      if (e instanceof ApiError && e.status === 400) {
        throw new MeliError(`El refresh token ya no sirve (vencido, usado o revocado). Corre: ${loginCmd(profile)}`, EXIT.auth, e.body);
      }
      throw e;
    }
    writeSecret(paths.tokens(profile), next);
    return next.access_token;
  });
}
