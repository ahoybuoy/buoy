import { afterEach, describe, expect, it, vi } from "vitest";
import {
  chargeEvent,
  chargeOrThrow,
  setChargeAdapter,
  ChargeLimitError,
} from "../charge.js";
import { CHARGE_EVENTS } from "../types.js";

afterEach(() => {
  setChargeAdapter(null);
});

describe("pay-per-event charging", () => {
  it("skips charging when running locally outside Apify", async () => {
    const result = await chargeEvent(CHARGE_EVENTS.lightRead);
    expect(result.skipped).toBe(true);
    expect(result.eventChargeLimitReached).toBe(false);
  });

  it("invokes the mocked charge adapter for audits", async () => {
    const adapter = vi.fn(async () => ({
      eventChargeLimitReached: false,
      chargedCount: 1,
    }));
    setChargeAdapter(adapter);
    const result = await chargeEvent(CHARGE_EVENTS.driftAudit, {
      requestId: "req-1",
    });
    expect(adapter).toHaveBeenCalledWith(CHARGE_EVENTS.driftAudit, {
      requestId: "req-1",
    });
    expect(result.chargedCount).toBe(1);
  });

  it("throws when the mocked charge limit is reached", async () => {
    setChargeAdapter(async () => ({
      eventChargeLimitReached: true,
      chargedCount: 0,
    }));
    await expect(
      chargeOrThrow(CHARGE_EVENTS.driftAudit),
    ).rejects.toBeInstanceOf(ChargeLimitError);
  });
});
