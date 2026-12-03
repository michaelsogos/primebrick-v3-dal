/**
 * Task 10 — the DEV doc contract: intent + compliance, never drifting.
 *
 * The dev-guide audit-trail page is the engineering reference for WHY the
 * audit machinery is built the way it is and HOW compliance is applied.
 * This spec guards the two failure modes that matter:
 *
 *   1. INTENT/COMPLIANCE ABSENT — a purely mechanical doc teaches the how
 *      and invites "fixes" that violate the legal constraint.
 *   2. DRIFT — the doc's SQL example must carry the columns the mechanism
 *      actually writes (changed_by_name exists since the snapshot feature).
 *
 * RED: the current page is mechanical-only and its SQL predates the snapshot.
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const docPath = join(here, "..", "docs", "dev-guide", "audit-trail.mdx");

describe("dev-guide audit-trail.mdx — intent + compliance contract", () => {
  const doc = readFileSync(docPath, "utf8");

  it("explains the INTENT — why attribution is frozen at write time", () => {
    expect(
      /frozen|write-time|snapshot/i.test(doc),
      "the doc must explain the frozen write-time attribution design",
    ).toBe(true);
  });

  it("carries the GDPR compliance application — erasure vs operational attribution", () => {
    expect(doc, "the doc must cite the art. 17(3) erasure exceptions").toMatch(/17\(3\)/);
    expect(doc, "the doc must cite the CGUE C-484/24 precedent").toMatch(/C-484\/24/);
  });

  it("carries the canonical art. 30 record-keeping phrasing", () => {
    expect(doc, "the canonical art. 30 phrasing must be present for citation").toMatch(/art\.\s*30|article\s*30/i);
  });

  it("SQL example is not drifted — includes changed_by_name", () => {
    expect(
      doc,
      "the audit table SQL example must include changed_by_name — the column the mechanism writes",
    ).toMatch(/changed_by_name/);
  });

  it("documents the 12-month default retention and its governance", () => {
    expect(doc, "the doc must state the retention default").toMatch(/12 months/);
    expect(doc, "the doc must name the retention governance path").toMatch(/@AuditTrail/);
  });
});
