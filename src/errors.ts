/** Error esperado: se muestra al usuario sin stack trace. */
export class MeliError extends Error {
  constructor(
    message: string,
    readonly exitCode = 1,
    readonly details?: unknown,
  ) {
    super(message);
    this.name = "MeliError";
  }
}

export const EXIT = { ok: 0, error: 1, needsConfirm: 2, auth: 3 } as const;

export interface ApiCause {
  type?: string;
  code?: string;
  message?: string;
  references?: string[];
}

/** Respuesta HTTP de error de Mercado Libre. */
export class ApiError extends MeliError {
  readonly causes: ApiCause[];
  constructor(
    readonly status: number,
    readonly method: string,
    readonly path: string,
    readonly body: unknown,
  ) {
    const b = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
    const causes = Array.isArray(b.cause) ? (b.cause as ApiCause[]) : [];
    const lines = causes.map((c) => `  - [${c.type ?? "error"}] ${c.code ?? ""}: ${c.message ?? ""}`);
    const head = [b.message, b.error].filter((x) => typeof x === "string" && x).join(" / ");
    super(
      [`Mercado Libre respondió ${status} a ${method} ${path}${head ? `: ${head}` : ""}`, ...lines].join("\n"),
      status === 401 ? EXIT.auth : EXIT.error,
      body,
    );
    this.name = "ApiError";
    this.causes = causes;
  }
}

/** No llegó respuesta: en una escritura no se sabe si Mercado Libre la procesó. */
export class NetworkError extends MeliError {
  constructor(method: string, path: string, cause: unknown) {
    const c = cause as { message?: string; cause?: { code?: string; message?: string } };
    super(`Sin respuesta de ${method} ${path}: ${c?.cause?.code ?? c?.cause?.message ?? c?.message ?? "error de red"}`);
    this.name = "NetworkError";
  }
}
