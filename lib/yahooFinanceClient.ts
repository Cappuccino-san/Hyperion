/**
 * Shared Yahoo Finance Chart API client with canonical index symbol mapping,
 * Chrome browser headers, automatic query1 -> query2 host failover, and
 * clean AbortSignal + per-request timeout handling.
 */

export const YAHOO_BROWSER_HEADERS: Readonly<Record<string, string>> = {
  Accept: "application/json",
  "Accept-Language": "en-US,en;q=0.9",
  "User-Agent":
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
};

const YAHOO_INDEX_SYMBOL_MAP: Record<string, string> = {
  SPX: "^GSPC",
  SPXW: "^GSPC",
  NDX: "^NDX",
  NDXP: "^NDX",
  VIX: "^VIX",
  RUT: "^RUT",
  DJI: "^DJI",
};

const YAHOO_CHART_HOSTS = [
  "query1.finance.yahoo.com",
  "query2.finance.yahoo.com",
] as const;

export function mapTickerToYahooSymbol(ticker: string): string {
  const cleaned = ticker.trim().toUpperCase();
  if (!cleaned) return cleaned;
  if (cleaned.startsWith("^")) return cleaned;
  return YAHOO_INDEX_SYMBOL_MAP[cleaned] ?? cleaned;
}

function createLinkedSignal(
  parentSignal?: AbortSignal,
  timeoutMs?: number
): { signal?: AbortSignal; cleanup: () => void } {
  if (!parentSignal && !(timeoutMs && timeoutMs > 0)) {
    return { signal: undefined, cleanup: () => {} };
  }
  if (!parentSignal && timeoutMs && timeoutMs > 0) {
    return { signal: AbortSignal.timeout(timeoutMs), cleanup: () => {} };
  }
  if (parentSignal && !(timeoutMs && timeoutMs > 0)) {
    return { signal: parentSignal, cleanup: () => {} };
  }

  const controller = new AbortController();
  const onParentAbort = () => controller.abort(parentSignal?.reason);
  if (parentSignal?.aborted) {
    controller.abort(parentSignal.reason);
    return { signal: controller.signal, cleanup: () => {} };
  }
  parentSignal?.addEventListener("abort", onParentAbort, { once: true });
  const timer = setTimeout(() => {
    controller.abort(new DOMException("TimeoutError", "TimeoutError"));
  }, timeoutMs);

  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer);
      parentSignal?.removeEventListener("abort", onParentAbort);
    },
  };
}

export interface YahooChartFetchOptions {
  interval: string;
  range: string;
  includePrePost?: boolean;
  timeoutMs?: number;
  signal?: AbortSignal;
  logTag?: string;
}

export interface YahooChartFetchResult {
  json: any;
  result: any;
  host: string;
  lastStatus: number;
  lastError: string;
}

/**
 * Fetches Yahoo Finance v8 chart JSON with automatic query1 -> query2 failover.
 * Returns `{ json, result, host }` on success, or `{ json: null, result: null, ... }`
 * when both hosts fail (re-throws if the caller's AbortSignal aborted).
 */
export async function fetchYahooChartJson(
  tickerOrYahooSym: string,
  options: YahooChartFetchOptions
): Promise<YahooChartFetchResult> {
  const yahooSymbol = mapTickerToYahooSymbol(tickerOrYahooSym);
  const query = new URLSearchParams({
    interval: options.interval,
    range: options.range,
  });
  if (typeof options.includePrePost === "boolean") {
    query.set("includePrePost", String(options.includePrePost));
  }

  let lastStatus = 0;
  let lastError = "";

  for (const host of YAHOO_CHART_HOSTS) {
    if (options.signal?.aborted) {
      throw options.signal.reason ?? new DOMException("Aborted", "AbortError");
    }

    const url = `https://${host}/v8/finance/chart/${encodeURIComponent(
      yahooSymbol
    )}?${query.toString()}`;
    const linked = createLinkedSignal(options.signal, options.timeoutMs);

    try {
      const res = await fetch(url, {
        headers: YAHOO_BROWSER_HEADERS,
        cache: "no-store",
        signal: linked.signal,
      });

      if (!res.ok) {
        lastStatus = res.status;
        if (options.logTag) {
          console.warn(
            `[${options.logTag}] Yahoo ${host} ${yahooSymbol} ${options.interval} HTTP ${res.status}`
          );
        }
        continue;
      }

      const json = await res.json();
      const result = json?.chart?.result?.[0];
      if (result) {
        return {
          json,
          result,
          host,
          lastStatus: res.status,
          lastError: "",
        };
      }
      lastError = "empty chart result";
    } catch (err) {
      if (options.signal?.aborted) {
        throw err;
      }
      lastError = err instanceof Error ? err.message : String(err);
      if (options.logTag) {
        console.warn(
          `[${options.logTag}] Yahoo ${host} ${yahooSymbol} ${options.interval} fetch error: ${lastError}`
        );
      }
    } finally {
      linked.cleanup();
    }
  }

  return {
    json: null,
    result: null,
    host: "",
    lastStatus,
    lastError,
  };
}
