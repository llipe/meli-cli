import type { Api } from "./api.js";
import { ApiError } from "./errors.js";
import type { Attribute } from "./workspace.js";

export interface RemoteItem {
  id: string;
  title: string;
  family_name?: string | null;
  seller_id: number;
  category_id: string;
  price: number;
  available_quantity: number;
  sold_quantity: number;
  listing_type_id: string;
  status: string;
  sub_status?: string[];
  permalink: string;
  pictures?: { id: string }[];
  attributes?: Attribute[];
  sale_terms?: Attribute[];
  warnings?: { code?: string; message?: string }[];
}

export type ItemSummary = Pick<
  RemoteItem,
  "id" | "title" | "status" | "sub_status" | "price" | "available_quantity" | "sold_quantity" | "permalink"
>;

const SUMMARY = ["id", "title", "status", "sub_status", "price", "available_quantity", "sold_quantity", "permalink"];
const BULK = 20;
const PAGE = 50;
/** Con offset, la búsqueda llega hasta 1.000 registros. */
const MAX_OFFSET = 1000;

export const getItem = (api: Api, id: string) => api.get<RemoteItem>(`/items/${id}`, { include_attributes: "all" });

/** Precio sin promoción. El campo price de /items está en retiro y puede traer el promocional. */
export async function getStandardPrice(api: Api, item: RemoteItem): Promise<number> {
  try {
    const r = await api.get<{ prices?: { type: string; amount: number; conditions?: { context_restrictions?: string[] } }[] }>(
      `/items/${item.id}/prices`,
    );
    const standard = (r.prices ?? []).filter((p) => p.type === "standard");
    const general = standard.find((p) => !p.conditions?.context_restrictions?.length);
    return (general ?? standard[0])?.amount ?? item.price;
  } catch (e) {
    if (e instanceof ApiError && e.status === 404) return item.price;
    throw e;
  }
}

export async function getDescription(api: Api, id: string): Promise<string | undefined> {
  try {
    return (await api.get<{ plain_text?: string }>(`/items/${id}/description`)).plain_text ?? "";
  } catch (e) {
    if (e instanceof ApiError && e.status === 404) return undefined;
    throw e;
  }
}

export async function getSummaries(api: Api, ids: string[]): Promise<{ found: ItemSummary[]; failed: { id: string; status: number }[] }> {
  const found: ItemSummary[] = [];
  const failed: { id: string; status: number }[] = [];
  for (let i = 0; i < ids.length; i += BULK) {
    const chunk = ids.slice(i, i + BULK);
    const rows = await api.get<{ id: string; status_code: number; body: ItemSummary }[]>("/items/bulk", {
      ids: chunk.join(","),
      attributes: SUMMARY.map((a) => `body.${a}`).join(","),
    });
    for (const r of rows) {
      if (r.status_code === 200) found.push(r.body);
      else failed.push({ id: r.id, status: r.status_code });
    }
  }
  return { found, failed };
}

/** Ids de las publicaciones de la cuenta, con filtros opcionales (status, seller_sku). */
export async function searchItemIds(api: Api, userId: number, filters: Record<string, string | undefined> = {}) {
  const ids: string[] = [];
  let total = 0;
  for (let offset = 0; offset < MAX_OFFSET; offset += PAGE) {
    const r = await api.get<{ results: string[]; paging: { total: number } }>(`/users/${userId}/items/search`, {
      ...filters,
      limit: PAGE,
      offset,
    });
    total = r.paging.total;
    ids.push(...r.results);
    if (r.results.length === 0 || ids.length >= total) break;
  }
  return { ids, total };
}
