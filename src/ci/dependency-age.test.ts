import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

// SCARIFW-3366, case security:minimum-age-7-routine-3-security: a routine bump
// waits 7 days, a security fix 3 days. In this repo the two values live in
// different places. Dependabot's cooldown holds the routine 7 days on every
// ecosystem. .npmrc's min-release-age and scripts/check-dep-freshness.mjs stay
// at 3, the security floor, because an install-time or lockfile check cannot
// tell a routine bump from a security fix. These tests pin both sides.

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

interface DependabotEntry {
  "package-ecosystem": string;
  cooldown?: { "default-days"?: number };
  ignore?: Array<Record<string, unknown>>;
}

const updates = (
  parse(readFileSync(join(ROOT, ".github", "dependabot.yml"), "utf8")) as {
    updates: DependabotEntry[];
  }
).updates;

describe("dependabot.yml routine cooldown (SCARIFW-3366)", () => {
  it("covers the npm and github-actions ecosystems", () => {
    expect(updates.map((entry) => entry["package-ecosystem"]).sort()).toEqual([
      "github-actions",
      "npm",
    ]);
  });

  it.each(["npm", "github-actions"])("holds %s version updates for 7 days", (ecosystem) => {
    const entry = updates.find((e) => e["package-ecosystem"] === ecosystem);
    expect(entry?.cooldown?.["default-days"]).toBe(7);
  });

  it("scopes every ignore condition with update-types, so no security update is suppressed", () => {
    for (const entry of updates) {
      for (const condition of entry.ignore ?? []) {
        expect(condition["update-types"]).toEqual(expect.any(Array));
        expect((condition["update-types"] as unknown[]).length).toBeGreaterThan(0);
      }
    }
  });
});

describe("the 3-day security floor stays (SCARIFW-3366)", () => {
  it(".npmrc keeps min-release-age=3", () => {
    const settings = readFileSync(join(ROOT, ".npmrc"), "utf8")
      .split("\n")
      .filter((line) => !line.trim().startsWith("#"));
    expect(settings).toContain("min-release-age=3");
  });

  it("check-dep-freshness.mjs still defaults to 3 days", () => {
    const script = readFileSync(join(ROOT, "scripts", "check-dep-freshness.mjs"), "utf8");
    expect(script).toContain("const THRESHOLD_DAYS = Number(process.env.MIN_DEP_AGE_DAYS ?? 3);");
  });
});
