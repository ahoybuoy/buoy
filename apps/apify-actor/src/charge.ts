import type { ChargeEventName, ChargeOutcome } from "./types.js";

export type ChargeAdapter = (
  eventName: ChargeEventName,
  options?: { count?: number; requestId?: string },
) => Promise<ChargeOutcome>;

let adapter: ChargeAdapter | null = null;

export function setChargeAdapter(next: ChargeAdapter | null): void {
  adapter = next;
}

function runningOnApify(): boolean {
  return (
    process.env.APIFY_IS_AT_HOME === "1" ||
    Boolean(process.env.ACTOR_ID) ||
    Boolean(process.env.APIFY_TOKEN)
  );
}

function localPayPerEventTest(): boolean {
  const value = process.env.ACTOR_TEST_PAY_PER_EVENT;
  return value === "1" || value === "true";
}

/**
 * Charge a Pay-Per-Event unit. Local runs outside Apify skip charging so
 * developers can exercise the Actor without billing errors.
 */
export async function chargeEvent(
  eventName: ChargeEventName,
  options?: { count?: number; requestId?: string },
): Promise<ChargeOutcome> {
  if (adapter) return adapter(eventName, options);

  if (!runningOnApify() && !localPayPerEventTest()) {
    return { eventChargeLimitReached: false, chargedCount: 0, skipped: true };
  }

  try {
    const { Actor } = await import("apify");
    const result = await Actor.charge({
      eventName,
      count: options?.count ?? 1,
      ...(options?.requestId ? { requestId: options.requestId } : {}),
    });
    return {
      eventChargeLimitReached: Boolean(result.eventChargeLimitReached),
      chargedCount: result.chargedCount ?? 0,
    };
  } catch (error) {
    if (!runningOnApify()) {
      return { eventChargeLimitReached: false, chargedCount: 0, skipped: true };
    }
    throw error;
  }
}

export class ChargeLimitError extends Error {
  constructor(eventName: string) {
    super(`Charge limit reached for event "${eventName}"`);
    this.name = "ChargeLimitError";
  }
}

export async function chargeOrThrow(
  eventName: ChargeEventName,
  options?: { count?: number; requestId?: string },
): Promise<ChargeOutcome> {
  const result = await chargeEvent(eventName, options);
  if (result.eventChargeLimitReached) throw new ChargeLimitError(eventName);
  return result;
}
