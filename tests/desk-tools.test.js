import { describe, expect, it } from "vitest";
import {
  draftMarkdown,
  readDraft,
  workOn,
} from "../public/mobile/desk-tools.js";

describe("workbench without connected books", () => {
  it("builds and revises a close checklist from an empty session", () => {
    const close = workOn("Plan month-end close for our retail business").draft;
    expect(close.steps.some((s) => s.text.includes("inventory"))).toBe(true);
    const assigned = workOn("Assign step 1 to Riya", close).draft;
    const completed = workOn("Mark step 1 done", assigned).draft;
    const revised = workOn(
      "Add a step to archive the signed report",
      completed,
    ).draft;
    expect(workOn("What is next?", revised).answer).toContain(
      revised.steps[1].text,
    );
    expect(draftMarkdown(revised)).toContain(
      "- [x] " + close.steps[0].text + " — Riya",
    );
    expect(draftMarkdown(revised)).toContain("archive the signed report");
    expect(close.steps[0].done).toBe(false);
    expect(workOn("Assign step 90 to Ana", revised).draft).toBeUndefined();
  });
  it("uses an approval threshold only when supplied and retains it on follow-up", () => {
    const first = workOn("Design a purchase approval workflow").draft;
    expect(draftMarkdown(first)).not.toContain("₹");
    const supplied = workOn("Require approval above ₹50,000", first).draft;
    expect(draftMarkdown(supplied)).toContain("above ₹50,000");
    expect(
      draftMarkdown(workOn("Show the approval workflow", supplied).draft),
    ).toContain("above ₹50,000");
  });
  it("explains concepts without reading records and asks for records for an actual balance", () => {
    expect(workOn("What is a balance sheet?").answer).toContain(
      "assets = liabilities + equity",
    );
    expect(workOn("What is my balance?").records).toBe(true);
    expect(workOn("Explain cash flow versus profit").answer).toContain(
      "on credit",
    );
    expect(
      workOn("Write a guide to interviewing a bookkeeper").needsModel,
    ).toBe(true);
  });
  it("only turns a model reply into an editable draft when it contains actionable list items", () => {
    expect(readDraft("Some prose")).toBeNull();
    const draft = readDraft(
      "## Accrual review\n- Identify recurring costs\n2. Review cut-off dates",
    );
    expect(draft.steps).toHaveLength(2);
    expect(draftMarkdown(draft)).toContain("# Accrual review");
  });
});
