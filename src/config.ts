import { homedir } from "node:os";
import { join } from "node:path";
import { readJson, writeAtomic } from "./files.js";
import { EXIT, MeliError } from "./errors.js";

export const SITE = "MLC";
export const CURRENCY = "CLP";
export const AUTH_URL = "https://auth.mercadolibre.cl/authorization";

export interface AppCredentials {
  client_id: string;
  client_secret: string;
  redirect_uri: string;
  pkce: boolean;
}

export interface Tokens {
  access_token: string;
  refresh_token?: string;
  /** Epoch en milisegundos. */
  expires_at: number;
  user_id: number;
}

export function apiBase(): string {
  const override = process.env.MELI_API_BASE;
  if (!override) return "https://api.mercadolibre.com";
  // Solo para pruebas: un host remoto recibiría el token de la cuenta.
  if (!["127.0.0.1", "localhost"].includes(new URL(override).hostname)) {
    throw new MeliError("MELI_API_BASE solo acepta un servidor local (es para las pruebas)");
  }
  return override.replace(/\/$/, "");
}

export function configDir(): string {
  if (process.env.MELI_CONFIG_DIR) return process.env.MELI_CONFIG_DIR;
  return join(process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config"), "meli-cli");
}

const secret = (name: string) => join(configDir(), name);
export const paths = {
  app: () => secret("app.json"),
  tokens: (profile: string) => secret(`tokens.${profile}.json`),
  lock: (profile: string) => secret(`tokens.${profile}.lock`),
  testUsers: () => secret("test-users.json"),
};

export function checkProfile(profile: string): string {
  if (!/^[a-z0-9_-]+$/i.test(profile)) throw new MeliError(`Perfil inválido: ${profile}`);
  return profile;
}

export function writeSecret(path: string, data: unknown): void {
  writeAtomic(path, JSON.stringify(data, null, 2) + "\n", 0o600, 0o700);
}

export function loadApp(): AppCredentials {
  const app = readJson<AppCredentials>(paths.app());
  if (!app) throw new MeliError("Falta configurar la aplicación. Corre: meli auth setup", EXIT.auth);
  return app;
}

export function loadTokens(profile: string): Tokens {
  const t = readJson<Tokens>(paths.tokens(profile));
  if (!t) throw new MeliError(`No hay sesión en el perfil "${profile}". Corre: ${loginCmd(profile)}`, EXIT.auth);
  return t;
}

export const loginCmd = (profile: string) =>
  profile === "default" ? "meli auth login" : `meli --profile ${profile} auth login`;
