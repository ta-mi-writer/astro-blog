import { defineMiddleware } from "astro:middleware";

/** 共有キャッシュ（Workers のエッジ）向けの TTL。 */
const CACHE_CONTROL =
  "public, max-age=0, s-maxage=60, stale-while-revalidate=300";

/**
 * キャッシュ対象かどうかを URL のクエリだけで判定する。
 * - `page` 以外のキーがある場合は対象外
 * - `page` がある場合は 1〜100 の整数のみ対象（カーディナリティ爆発の防止）
 */
function isCacheableUrl(url: URL): boolean {
  for (const key of url.searchParams.keys()) {
    if (key !== "page") return false;
  }

  const page = url.searchParams.get("page");
  if (page === null) return true;
  if (!/^[0-9]+$/.test(page)) return false;

  const pageNumber = Number(page);
  return pageNumber >= 1 && pageNumber <= 100;
}

/** 元のレスポンスを壊さずにヘッダを追加した新しいレスポンスを返す。 */
function withHeaders(
  response: Response,
  extra: Record<string, string>,
): Response {
  const headers = new Headers(response.headers);
  for (const [name, value] of Object.entries(extra)) {
    headers.set(name, value);
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

type WaitUntilFn = (promise: Promise<unknown>) => void;

/** Cloudflare の ExecutionContext から waitUntil を取り出す（無ければ no-op）。 */
function resolveWaitUntil(context: unknown): WaitUntilFn {
  const locals = (context as { locals?: Record<string, unknown> }).locals;
  const runtime = locals?.runtime as
    | { cfContext?: { waitUntil?: WaitUntilFn } }
    | undefined;
  const candidates = [
    runtime?.cfContext,
    locals?.cfContext as { waitUntil?: WaitUntilFn } | undefined,
  ];
  for (const candidate of candidates) {
    if (candidate && typeof candidate.waitUntil === "function") {
      const waitUntil = candidate.waitUntil;
      return (promise) => waitUntil.call(candidate, promise);
    }
  }
  return (promise) => {
    void promise.catch(() => {});
  };
}

export const onRequest = defineMiddleware(async (context, next) => {
  const { request } = context;

  // GET 以外（POST や HEAD など）は対象外
  if (request.method !== "GET") return next();

  // astro dev など Cache API が無い環境では素通し
  if (typeof caches === "undefined") return next();

  const url = new URL(request.url);
  if (!isCacheableUrl(url)) return next();

  const cache = (caches as unknown as { default: Cache }).default;
  const key = new Request(request.url, { method: "GET" });

  const hit = await cache.match(key);
  if (hit) {
    return withHeaders(hit, { "x-cache": "HIT" });
  }

  const response = await next();

  // 200 の HTML だけをキャッシュする（404 などは対象外）
  if (response.status !== 200) return response;
  const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
  if (!contentType.includes("text/html")) return response;

  const miss = withHeaders(response, {
    "Cache-Control": CACHE_CONTROL,
    "x-cache": "MISS",
  });

  const waitUntil = resolveWaitUntil(context);
  waitUntil(cache.put(key, miss.clone()).catch(() => {}));

  return miss;
});