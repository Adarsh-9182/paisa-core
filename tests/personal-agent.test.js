import { describe, expect, it } from "vitest";
import { categoryProposals, localIntent, runFinanceTool } from "../public/mobile/agent.js";

const empty = { entries: [], profile: null, goals: [] };
const month = "2026-12";
const row = (id, date, description, rupees, category = "Uncategorized") =>
  ({ id, date, description, paise: String(BigInt(rupees) * 100n), category });

describe("personal finance agent", () => {
  it("asks for records or a reporting month when information is missing", () => {
    expect(runFinanceTool("cashflow", "", empty, month).answer).toContain("no recorded transactions");
    expect(runFinanceTool("compare", "", empty, "").answer).toContain("Choose a reporting month");
    expect(runFinanceTool("spending", "in November", empty, month).answer).toContain("correct year");
    expect(runFinanceTool("spending", "last month", empty, month).answer).toContain("2026-11");
  });

  const entries = [
    row("old", "2026-11-04", "Rent", -1000, "Housing"),
    row("new", "2026-12-04", "Rent", -1400, "Housing"),
    row("own", "2026-12-04", "Own transfer", -9000, "Transfers"),
    row("pay", "2026-12-01", "Salary", 50000, "Salary"),
  ];
  it("compares adjacent months with source rows and excludes marked transfers", () => {
    const result = runFinanceTool("compare", "Compare my spending with last month", { ...empty, entries }, month);
    expect(result.answer).toContain("The change was ₹400.");
    expect(result.answer).toContain("Housing (₹400)");
    expect(result.rows.map(r => r.id)).toEqual(["new", "old"]);
  });
  it("includes transfers in cash movement and restricts spending to the requested merchant", () => {
    const state = { ...empty, entries };
    expect(runFinanceTool("cashflow", "income", state, month).answer).toContain("net movement ₹39,600");
    expect(runFinanceTool("spending", "How much did I spend at Rent?", state, month).rows).toEqual([entries[1]]);
    expect(runFinanceTool("spending", "last month", state, month, "Housing").rows).toEqual([entries[0]]);
  });
  it("uses the saved plan for budgets and goal affordability", () => {
    const state = { ...empty, profile: { amount: "50000", expenses: "35000" },
      goals: [{ name: "Tuition", amount: "120000", saved: "0", months: "12" }] };
    expect(runFinanceTool("budget", "budget after spending", state, month).answer).toContain("planned balance of ₹15,000");
    const answer = runFinanceTool("goals", "my goals", state, month).answer;
    expect(answer).toContain("₹10,000 per month");
    expect(answer).toContain("planned balance is ₹5,000");
  });
  it("proposes only unambiguous, same-direction existing labels and leaves records untouched", () => {
    const source = row("known", "2026-11-01", "Corner Shop", -10, "Food");
    const match = row("match", "2026-12-02", "  CORNER   SHOP  ", -20);
    const records = [source, match, row("refund", "2026-12-03", "Corner Shop", 20),
      row("older", "2026-11-05", "Corner Shop", -1), row("new-name", "2026-12-05", "Elsewhere", -1)];
    expect(categoryProposals(records, month)).toEqual([{ id: "match", category: "Food", row: match, source }]);
    expect(match.category).toBe("Uncategorized");
    expect(categoryProposals([...records, { ...source, category: "Shopping" }], month)).toEqual([]);
  });
  it("declines unsupported questions and carries forward the previous tool on a follow-up", () => {
    expect(localIntent("what is my bank balance now?")).toBe("outside");
    expect(localIntent("what about last month?", "spending")).toBe("spending");
    expect(localIntent("my earned income")).toBe("cashflow");
  });
});
