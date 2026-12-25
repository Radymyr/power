import chromium from "@sparticuz/chromium";
import { chromium as playwrightChromium, type Page } from "playwright-core";
import type { FactCollection } from "./types.js";

const DTEK_URL = "https://www.dtek-dnem.com.ua/ua/shutdowns";

interface FetchDtekParams {
  city: string;
  street: string;
}

interface DtekAjaxResponse {
  data: Record<string, unknown>;
  fact: {
    data: FactCollection;
  };
}

async function waitForCsrfToken(page: Page, timeoutMs = 15_000): Promise<string> {
  await page.waitForLoadState("domcontentloaded");

  const token = await page
    .waitForFunction(
      () => {
        const meta = document.querySelector('meta[name="csrf-token"]');
        if (meta?.getAttribute("content")) return meta.getAttribute("content");
        const win = window as Window & {
          _csrfToken?: string;
          csrfToken?: string;
        };
        if (typeof win._csrfToken === "string" && win._csrfToken.length > 0) {
          return win._csrfToken;
        }
        if (typeof win.csrfToken === "string" && win.csrfToken.length > 0) {
          return win.csrfToken;
        }
        const cookieMap = document.cookie.split("; ").reduce<Record<string, string>>((acc, chunk) => {
          const [name, value] = chunk.split("=");
          if (name && value) acc[name] = value;
          return acc;
        }, {});
        return cookieMap._csrf ?? cookieMap["XSRF-TOKEN"] ?? cookieMap.csrf ?? null;
      },
      undefined,
      { timeout: timeoutMs },
    )
    .catch(() => null);

  if (!token) {
    throw new Error("CSRF token not found after waiting");
  }

  const value = await token.jsonValue();
  if (typeof value !== "string" || !value.trim()) {
    throw new Error("CSRF token is empty");
  }

  return value;
}

async function postDtekAjax(
  page: Page,
  csrfToken: string,
  bodyStr: string,
): Promise<string> {
  return page.evaluate(
    async ({ token, body }) => {
      const response = await fetch("/ua/ajax", {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8",
          "X-Requested-With": "XMLHttpRequest",
          "X-CSRF-Token": token,
        },
        body,
      });
      return response.text();
    },
    { token: csrfToken, body: bodyStr },
  );
}

async function fetchOnce(
  params: FetchDtekParams,
): Promise<DtekAjaxResponse> {
  let browser;
  try {
    console.info("DTEK Chromium launch", { rss: process.memoryUsage().rss });
    browser = await playwrightChromium.launch({
      args: chromium.args,
      executablePath: await chromium.executablePath(),
      headless: true,
    });

    const context = await browser.newContext({
      userAgent:
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36",
    });
    await context.addInitScript(() => {
      Object.defineProperty(navigator, "webdriver", { get: () => false });
    });

    await context.route("**/*", route => {
      const type = route.request().resourceType();
      return ["image", "font", "media"].includes(type)
        ? route.abort()
        : route.continue();
    });
    const page = await context.newPage();
    await page.goto(DTEK_URL, { waitUntil: "domcontentloaded", timeout: 15000 });

    const csrfToken = await waitForCsrfToken(page);

    const body = new URLSearchParams();
    body.append("method", "getHomeNum");
    body.append("data[0][name]", "city");
    body.append("data[0][value]", params.city);
    body.append("data[1][name]", "street");
    body.append("data[1][value]", params.street);
    body.append("data[2][name]", "updateFact");
    body.append("data[2][value]", new Date().toLocaleString("uk-UA"));

    let rawResponse = "";
    let lastError: Error | null = null;

    for (let attempt = 1; attempt <= 3; attempt += 1) {
      try {
        rawResponse = await postDtekAjax(page, csrfToken, body.toString());
        const parsed = JSON.parse(rawResponse) as DtekAjaxResponse;
        return parsed;
      } catch (error) {
        lastError =
          error instanceof Error ? error : new Error("Unknown AJAX error");
        await page.waitForTimeout(500 * attempt);
      }
    }

    throw new Error(
      `Invalid DTEK response after retries: ${
        lastError?.message ?? rawResponse.slice(0, 200)
      }`,
    );
  } finally {
    if (browser) {
      await browser.close().then(() => console.info("DTEK Chromium closed", { rss: process.memoryUsage().rss })).catch(error => console.warn("Chromium close failed", error));
    }
  }
}

const cache = new Map<string, { expires: number; value: DtekAjaxResponse }>();
const pending = new Map<string, Promise<DtekAjaxResponse>>();
let browserQueue: Promise<void> = Promise.resolve();

async function withBrowserSlot<T>(run: () => Promise<T>): Promise<T> {
  const previous = browserQueue;
  let release!: () => void;
  browserQueue = new Promise<void>(resolve => { release = resolve; });
  await previous;
  try { return await run(); } finally { release(); }
}

export async function fetchDtekData(params: FetchDtekParams): Promise<DtekAjaxResponse> {
  const key = JSON.stringify([params.city, params.street]);
  const now = Date.now();
  for (const [k, entry] of cache) if (entry.expires <= now) cache.delete(k);
  const cached = cache.get(key);
  if (cached) { console.info("DTEK cache hit"); return cached.value; }
  const existing = pending.get(key);
  if (existing) { console.info("DTEK pending hit"); return existing; }
  console.info("DTEK cache miss");
  const task = withBrowserSlot(async () => {
    let value: DtekAjaxResponse;
    try {
      value = await fetchOnce(params);
    } catch (error) {
      if (!(error instanceof Error) || !/ERR_INSUFFICIENT_RESOURCES|page.goto.*Timeout|Target page, context or browser has been closed/i.test(error.message)) throw error;
      console.warn("DTEK retry", error.message);
      await new Promise(resolve => setTimeout(resolve, 1000));
      value = await fetchOnce(params);
    }
    if (value?.data && typeof value.data === "object") {
      if (cache.size >= 100) cache.delete(cache.keys().next().value!);
      cache.set(key, { expires: Date.now() + 60000, value });
    }
    return value;
  });
  pending.set(key, task);
  try {
    return await task;
  } finally {
    pending.delete(key);
  }
}
