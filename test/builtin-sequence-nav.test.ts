import { describe, expect, it } from "vitest";
import { builtinSequenceNav } from "../src/builtin/sequence-decl.js";

describe("builtin sequence nav contribution — recursive core-owned shape", () => {
  it("emits group_path, never legacy sibling_id, and clamps last inside settings", () => {
    const contribution = builtinSequenceNav({ actor: () => "test", schemas: ["crm"] }) as unknown as Record<string, unknown>;
    expect(contribution.sibling_id).toBeUndefined();
    expect(contribution.group_path).toEqual(["settings"]);
    expect(contribution.leaf_id).toBe("sequences");
    expect(contribution.label_key).toBe("crm.settings.nav.sequences");
    expect(contribution.icon).toBe("sequence-numeric-right");
    expect(contribution.entity).toBe("sequence");
    expect(contribution.order).toBe(1_000_000);
  });
});
