import { getStartOfDayEpochSeconds } from "./timezone.js";
import type { FactCollection, FactDay } from "./types.js";

interface ResolvedFactDay {
  key: string | null;
  day: FactDay;
}

export function resolveActualFactDay(
  factData: FactCollection | null | undefined,
  now = new Date(),
  timeZone = "Europe/Kyiv",
): ResolvedFactDay {
  if (!factData || typeof factData !== "object") {
    return { key: null, day: {} };
  }

  const target = getStartOfDayEpochSeconds(now, timeZone);
  const match = factData[String(target)];
  return match && typeof match === "object"
    ? { key: String(target), day: match }
    : { key: null, day: {} };
}
