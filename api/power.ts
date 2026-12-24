import { fetchDtekData } from "../src/dtek-client.js";
import { resolveActualFactDay } from "../src/fact.js";
import { getCurrentPowerStatus } from "../src/power-status.js";
import type { VercelRequest, VercelResponse } from "@vercel/node";
import type { FactDay, FactCollection, PowerStatus } from "../src/types.js";

const DEFAULT_CITY = "Ваш город";
const DEFAULT_STREET = "Ваша улица";
const KYIV_TIMEZONE = "Europe/Kyiv";

function getHouseData(
  data: unknown,
  house: string,
): Record<string, unknown> {
  if (!data || typeof data !== "object") {
    return {};
  }

  const safeData = data as Record<string, unknown>;
  const match = safeData[house];
  if (match && typeof match === "object") {
    return match as Record<string, unknown>;
  }

  // Fallback: if API returns a single object instead of map by house.
  if (safeData.sub_type_reason && typeof safeData.sub_type_reason === "object") {
    return safeData;
  }

  return {};
}

function normalizeReason(reason: string): string[] {
  const trimmed = reason.trim();
  const variants = new Set<string>([trimmed]);
  if (trimmed.includes(".")) {
    variants.add(trimmed.replaceAll(".", "_"));
  }
  if (trimmed.includes("_")) {
    variants.add(trimmed.replaceAll("_", "."));
  }

  return Array.from(variants);
}

function extractSubTypeReasons(outages: Record<string, unknown>): (string | null)[] {
  const raw = outages.sub_type_reason;
  return Array.isArray(raw) ? raw.map(value => typeof value === "string" ? value : null) : [];
}

function resolvePowerStatus(
  factDay: FactDay,
  subTypeReason: string | null,
  tomorrow?: FactDay,
): PowerStatus {
  if (!subTypeReason) {
    return { has_power: null, next_off: null, next_on: null, next_off_date: null, next_on_date: null };
  }

  for (const reason of normalizeReason(subTypeReason)) {
    const status = getCurrentPowerStatus(factDay, {
      now: new Date(),
      timeZone: KYIV_TIMEZONE,
      typeReason: reason,
      tomorrow,
    });

    if (status.has_power !== null || status.next_off !== null || status.next_on !== null) {
      return status;
    }
  }

  return { has_power: null, next_off: null, next_on: null, next_off_date: null, next_on_date: null };
}

function isValidDtekPayload(data: unknown): data is { data: unknown; fact?: { data?: unknown } } {
  return !!data && typeof data === "object" && "data" in data;
}

export default async function handler(
  req: VercelRequest,
  res: VercelResponse,
): Promise<void> {
  const city =
    typeof req.query.city === "string" && req.query.city.trim()
      ? req.query.city.trim()
      : DEFAULT_CITY;
  const street =
    typeof req.query.street === "string" && req.query.street.trim()
      ? req.query.street.trim()
      : DEFAULT_STREET;
  const house =
    typeof req.query.house === "string" && req.query.house.trim()
      ? req.query.house.trim()
      : null;

  if (!house) {
    res.status(400).json({
      ok: false,
      error:
        "Потрібно вказати номер будинку (house), інакше неможливо точно визначити графік",
    });
    return;
  }

  const line = req.query.line ?? "1";
  if (typeof line !== "string" || !/^(all|[1-9][0-9]*)$/.test(line)) {
    res.status(400).json({ ok: false, error: "Invalid line parameter" });
    return;
  }

  try {
    const data = await fetchDtekData({ city, street });
    if (!isValidDtekPayload(data)) {
      res.status(502).json({
        ok: false,
        error: "Invalid DTEK payload",
        details: "Response structure does not contain data field",
        ...(req.query.debug === "1" ? { diagnostic: { payload_type: data === null ? "null" : Array.isArray(data) ? "array" : typeof data, keys: data && typeof data === "object" ? Object.keys(data).slice(0, 30) : [], fields: data && typeof data === "object" ? Object.fromEntries(Object.entries(data).slice(0, 30).map(([key, value]) => [key, Array.isArray(value) ? { type: "array", length: value.length } : { type: value === null ? "null" : typeof value }])) : {} } } : {}),
      });
      return;
    }

    const outages = getHouseData(data.data, house);
    const reasons = extractSubTypeReasons(outages);
    const selectedIndex = line === "all" ? 0 : Number(line) - 1;
    if (req.query.line !== undefined && line !== "all" && selectedIndex >= reasons.length) {
      res.status(400).json({ ok: false, error: "Requested line is unavailable" });
      return;
    }
    const subTypeReason = reasons[selectedIndex] ?? null;
    const resolvedFact = resolveActualFactDay(
      data.fact?.data as FactCollection | undefined,
      new Date(),
      KYIV_TIMEZONE,
    );
    const tomorrow = resolveActualFactDay(data.fact?.data as FactCollection | undefined, new Date(Date.now() + 86400000), KYIV_TIMEZONE).day;
    const powerStatus = resolvePowerStatus(resolvedFact.day, subTypeReason, tomorrow);

    const lines = reasons.map((reason, index) => ({ line: index + 1, sub_type_reason: reason, current_status: resolvePowerStatus(resolvedFact.day, reason, tomorrow) }));
    const scheduleFor = (reason: string | null, day: FactDay) => reason ? normalizeReason(reason).map(key => day[key]).find(Boolean) ?? null : null;
    const tomorrowFact = resolveActualFactDay(data.fact?.data as FactCollection | undefined, new Date(Date.now() + 86400000), KYIV_TIMEZONE);
    const schedule = [resolvedFact, tomorrowFact].map(fact => ({
      date: fact.key ? new Date(Number(fact.key) * 1000).toLocaleDateString("sv-SE", { timeZone: KYIV_TIMEZONE }) : null,
      lines: (line === "all" ? reasons.map((reason, index) => ({reason, index})) : [{reason: subTypeReason, index: selectedIndex}]).map(({reason, index}) => ({
        line: index + 1, sub_type_reason: reason, slots: scheduleFor(reason, fact.day)
      }))
    }));
    res.status(200).json({
      ok: true,
      address: `${city}, ${street}, ${house}`,
      now: new Date().toLocaleString("uk-UA", { timeZone: KYIV_TIMEZONE }),
      outages,
      sub_type_reason: subTypeReason,
      fact_day_key: resolvedFact.key,
      current_status: powerStatus,
      ...(req.query.schedule === "1" ? { schedule } : {}),
      ...(line === "all" ? { lines } : {}),
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unknown error";
    res.status(500).json({
      ok: false,
      error: "Failed to fetch DTEK data",
      details: message,
    });
  }
}

export const config = {
  api: {
    bodyParser: false,
  },
};
