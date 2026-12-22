import { readFileSync } from "node:fs";
import { basename, extname } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { getAccessToken } from "./auth.js";
import { apiBase } from "./config.js";
import { ApiError, NetworkError } from "./errors.js";

type Query = Record<string, string | number | undefined>;
const MAX_RETRIES = 3;
const TIMEOUT_MS = 60_000;

export class Api {
  constructor(readonly profile: string) {}

  get<T>(path: string, query?: Query): Promise<T> {
    return this.request<T>("GET", path, { query });
  }
  post<T>(path: string, body: unknown): Promise<T> {
    return this.request<T>("POST", path, { body });
  }
  put<T>(path: string, body: unknown, query?: Query): Promise<T> {
    return this.request<T>("PUT", path, { body, query });
  }

  async upload<T>(path: string, file: string): Promise<T> {
    const type = extname(file).toLowerCase() === ".png" ? "image/png" : "image/jpeg";
    const form = new FormData();
    form.append("file", new Blob([readFileSync(file)], { type }), basename(file));
    return this.request<T>("POST", path, { form });
  }

  private async request<T>(
    method: string,
    path: string,
    opts: { query?: Query; body?: unknown; form?: FormData },
  ): Promise<T> {
    const url = new URL(apiBase() + path);
    for (const [k, v] of Object.entries(opts.query ?? {})) if (v !== undefined) url.searchParams.set(k, String(v));

    let token = await getAccessToken(this.profile);
    let renewed = false;
    for (let attempt = 0; ; attempt++) {
      let res: Response;
      try {
        res = await fetch(url, {
          method,
          headers: {
            accept: "application/json",
            authorization: `Bearer ${token}`,
            ...(opts.body !== undefined ? { "content-type": "application/json; charset=utf-8" } : {}),
          },
          body: opts.form ?? (opts.body !== undefined ? JSON.stringify(opts.body) : undefined),
          signal: AbortSignal.timeout(TIMEOUT_MS),
        });
      } catch (e) {
        if (method === "GET" && attempt < MAX_RETRIES) {
          await sleep(backoff(attempt));
          continue;
        }
        throw new NetworkError(method, path, e);
      }

      if (res.status === 401 && !renewed) {
        renewed = true;
        token = await getAccessToken(this.profile, token);
        continue;
      }
      // Un 429 se rechaza antes de procesarse: se puede repetir siempre.
      // Un 5xx en una escritura pudo haberse aplicado: solo se repiten las lecturas.
      if (attempt < MAX_RETRIES && (res.status === 429 || (res.status >= 500 && method === "GET"))) {
        const after = Number(res.headers.get("retry-after"));
        await sleep(after > 0 ? Math.min(after, 60) * 1000 : backoff(attempt));
        continue;
      }

      const text = await res.text();
      let data: unknown = text;
      try {
        data = text ? JSON.parse(text) : undefined;
      } catch {
        /* respuesta que no es JSON: se entrega como texto */
      }
      if (!res.ok) throw new ApiError(res.status, method, path, data);
      return data as T;
    }
  }
}

const backoff = (attempt: number) => Number(process.env.MELI_BACKOFF_MS ?? 1000) * 2 ** attempt;
