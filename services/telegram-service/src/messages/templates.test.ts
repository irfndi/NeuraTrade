import { describe, expect, test } from "bun:test";
import {
  formatMilestoneAlertMessage,
  formatQuestProgressMessage,
  formatRiskEventMessage,
} from "./templates";

describe("message templates", () => {
  test("formats quest progress and computes percent when omitted", () => {
    const output = formatQuestProgressMessage({
      questId: "q-1",
      questName: "Volume Sprint",
      current: 3,
      target: 8,
      timeRemaining: "2h 10m",
    });

    expect(output).toContain("Progress: 3/8 (38%)");
    expect(output).toContain("Time remaining: 2h 10m");
  });

  test("omits optional milestone sections when empty", () => {
    const output = formatMilestoneAlertMessage({
      amount: "500",
      phase: "Growth",
    });

    expect(output).toContain("Amount: $500");
    expect(output).toContain("Phase: Growth");
    expect(output).not.toContain("Next Target:");
    expect(output).not.toContain("Note:");
  });

  test("risk event detail keys render in sorted order regardless of insertion order", () => {
    const base = {
      eventType: "kill_switch",
      severity: "critical" as const,
      message: "All positions were closed automatically.",
      timestamp: "2026-02-12T03:05:00Z",
    };
    const forward = formatRiskEventMessage({
      ...base,
      details: { alpha: "triggered", zeta: "18%" },
    });
    const reversed = formatRiskEventMessage({
      ...base,
      details: { zeta: "18%", alpha: "triggered" },
    });

    expect(reversed).toBe(forward);
    expect(forward.indexOf("• alpha: triggered")).toBeLessThan(
      forward.indexOf("• zeta: 18%"),
    );
  });
});
