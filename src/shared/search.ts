export const SEARCH_PATH = "/api/search";
export const SEARCH_QUERY_LIMIT = 200;

export type SearchRequest = { query: string };
export type SearchHit = { id: string; title: string; reason: string };
export type SearchFailure = "usage_limit" | "timeout" | "unavailable" | "error";
// searched は AI に渡した会話の数、total は中身のある会話の数。
export type SearchResponse =
  | { status: "ok"; hits: SearchHit[]; searched: number; total: number }
  | { status: SearchFailure; message: string };
