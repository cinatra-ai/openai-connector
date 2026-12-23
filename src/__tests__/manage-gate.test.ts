/**
 * Security proof: the connection write actions are gated on the manage
 * permission as their FIRST executable statement. They write workspace-wide
 * OpenAI credentials. All three layers are pinned:
 *   1. actions.ts binds the factory to the SDK gate
 *      `requireExtensionAction(OPENAI_PACKAGE_ID, "manage")`, and the const is
 *      this package's id;
 *   2. the actions-core bodies saveConnection and clearConnection gate FIRST on
 *      `await requireManage();`;
 *   3. the guard that register.ts injects calls
 *      `guard.require(PACKAGE_NAME, "manage")` and THROWS when the host service
 *      is absent (fail-closed).
 *
 * Where it runs: this repository's own CI skips its tests (it declares host
 * packages as optional peers), and the host's extension suites run them at the
 * commit the host pins.
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/** This package's own `src/`, relative to this test file. */
const SRC = join(dirname(fileURLToPath(import.meta.url)), "..");

function firstExecutableStatement(body: string): string {
  let s = body;
  for (;;) {
    const before = s;
    s = s.replace(/^\s+/, "");
    if (s.startsWith("//")) {
      const nl = s.indexOf("\n");
      s = nl === -1 ? "" : s.slice(nl + 1);
    } else if (s.startsWith("/*")) {
      const end = s.indexOf("*/");
      s = end === -1 ? "" : s.slice(end + 2);
    }
    if (s === before) break;
  }
  return s;
}

const ACTIONS_SOURCE = readFileSync(
  join(SRC, "actions.ts"),
  "utf-8",
);
const CORE_SOURCE = readFileSync(
  join(SRC, "actions-core.ts"),
  "utf-8",
);
const REGISTER_SOURCE = readFileSync(
  join(SRC, "register.ts"),
  "utf-8",
);

function extractCoreFunctionBody(source: string, fnName: string): string {
  const marker = `async function ${fnName}`;
  const start = source.indexOf(marker);
  if (start === -1) throw new Error(`fn ${fnName} not found`);
  let i = source.indexOf("{", start);
  const bodyStart = i;
  let depth = 0;
  for (; i < source.length; i++) {
    if (source[i] === "{") depth++;
    else if (source[i] === "}") {
      depth--;
      if (depth === 0) break;
    }
  }
  return source.slice(bodyStart + 1, i);
}

describe("openai connector actions — extension manage gate", () => {
  it("OPENAI_PACKAGE_ID resolves to the openai-connector package id", () => {
    expect(ACTIONS_SOURCE).toContain(`const OPENAI_PACKAGE_ID = "@cinatra-ai/openai-connector"`);
  });

  it('the "use server" build site binds the factory to the SDK manage gate', () => {
    expect(ACTIONS_SOURCE).toContain(
      `makeOpenAIConnectionActions(() =>
  requireExtensionAction(OPENAI_PACKAGE_ID, "manage"),
)`,
    );
  });

  // The surviving gated surface is exactly these two — saveSkillsSettings was
  // retired (see the REMOVAL PIN below).
  for (const fnName of ["saveConnection", "clearConnection"]) {
    it(`actions-core ${fnName}: the FIRST executable statement is the injected manage gate`, () => {
      const body = extractCoreFunctionBody(CORE_SOURCE, fnName);
      expect(firstExecutableStatement(body).startsWith("await requireManage();")).toBe(true);
    });
  }

  // REMOVAL PIN: this connector retired its `saveSkillsSettings` action. An
  // ungated skills mutation that comes back is a privilege escalation, so its
  // absence is pinned.
  it("the connector actions-core no longer defines a saveSkillsSettings action", () => {
    expect(CORE_SOURCE).not.toContain("saveSkillsSettings");
  });

  it("the serverEntry build site's guard requires manage on the right package and fails closed when absent", () => {
    expect(REGISTER_SOURCE).toContain('await guard.require(PACKAGE_NAME, "manage");');
    expect(REGISTER_SOURCE).toContain('const PACKAGE_NAME = "@cinatra-ai/openai-connector"');
    // Fail-closed branch: a missing host guard service throws BEFORE any body runs.
    expect(REGISTER_SOURCE).toMatch(
      /if \(!guard \|\| typeof guard\.require !== "function"\) \{[\s\S]{0,40}?throw new Error\(/,
    );
  });
});
