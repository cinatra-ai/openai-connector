/**
 * Security proof, by behaviour: every road that saves or clears the OpenAI
 * credentials runs behind the host's manage guard.
 *
 * Saving and clearing each have three roads, and the test takes each one from
 * where its caller takes it:
 *   - the server actions that `../actions` exports, guarded by the REAL
 *     `requireExtensionAction` of the extension SDK (a recording guard is bound
 *     to its host slot);
 *   - the actions on the `llm-provider-surface` provider and the named actions
 *     of the setup page, both as `register(ctx)` REGISTERED them, guarded by
 *     the host's action-guard service.
 *
 * Every host port, the network and the redirect record their calls. For each
 * road:
 *   - the guard denies: the action rejects with the guard's error and the guard
 *     call is the only recorded call (so the guard also comes first and is
 *     awaited);
 *   - the guard is absent: the action rejects and nothing is called;
 *   - the guard allows: it was asked for "manage" on this package before
 *     anything else, and the write IS reached (so the two denials prove
 *     something).
 *
 * Where it runs: this repository's own CI skips its tests (it declares host
 * packages as optional peers), and the host's extension suites run them at the
 * commit the host pins.
 */
import {
  _resetExtensionActionGuardForTests,
  setExtensionActionGuard,
} from "@cinatra-ai/sdk-extensions";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const PACKAGE_NAME = "@cinatra-ai/openai-connector";
const DENIED = "denied by the host guard";
const API_KEY = "sk-test";

/** Every call on a port, in order. */
const { calls } = vi.hoisted(() => ({
  calls: [] as Array<{ port: string; args: unknown[] }>,
}));

// Next's redirect ends an action by throwing an error with this digest.
vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    calls.push({ port: "redirect", args: [url] });
    throw Object.assign(new Error("redirect"), { digest: `NEXT_REDIRECT;replace;${url};307;` });
  },
}));

import * as serverActions from "../actions";
import { makeOpenAIConnectionActions } from "../actions-core";
import { _resetOpenAIDepsForTests } from "../deps";
import { register } from "../register";

type Guard = "allows" | "denies" | "absent";
type ProviderActions = {
  saveConnection: (formData: FormData) => Promise<unknown>;
  clearConnection: () => Promise<unknown>;
};

/** A host port whose every method records its call before it answers. */
function port(name: string, members: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(members).map(([key, member]) => [
      key,
      typeof member === "function"
        ? (...args: unknown[]) => {
            calls.push({ port: `${name}.${key}`, args });
            return member(...args);
          }
        : member,
    ]),
  );
}

/** Activate the connector on a fake host; returns what it registered. */
function activate(guard: Guard) {
  const requireGuard = async (...args: unknown[]) => {
    calls.push({ port: "guard", args });
    // Settles on a later tick, so an action that does not await it goes on.
    await new Promise((resolve) => setTimeout(resolve, 0));
    if (guard === "denies") throw new Error(DENIED);
  };
  const services: Record<string, unknown> = {
    "@cinatra-ai/host:connector-config": port("config", {
      read: (_key: string, fallback: unknown) => fallback,
      write: () => {},
    }),
    "@cinatra-ai/host:secrets-codec": port("codec", {
      encryptSecret: () => ({ ciphertext: "sealed", iv: "iv" }),
    }),
    "@cinatra-ai/host:mcp-self-client": port("selfClient", { buildHeaders: () => ({}) }),
    "@cinatra-ai/host:runtime-mode": port("runtime", { isDevelopment: () => false }),
    "@cinatra-ai/host:notifications": port("notifications", { create: async () => {} }),
    "nango-system": port("nango", {
      isNangoConfigured: () => true,
      getPrimarySavedNangoConnection: () => ({ providerConfigKey: "p", connectionId: "old" }),
      ensureNangoIntegration: async () => ({}),
      importNangoConnection: async () => ({}),
      getNangoCredentials: async () => ({ apiKey: API_KEY }),
      saveNangoConnectionRecord: async () => ({}),
      deleteNangoConnectionStrict: async () => ({}),
      removeNangoConnectionRecord: async () => ({}),
      providerConfigKeys: { openai: "openai-config" },
      connectionIds: { openai: "openai-connection" },
    }),
  };
  _resetExtensionActionGuardForTests();
  if (guard !== "absent") {
    services["@cinatra-ai/host:extension-action-guard"] = { require: requireGuard };
    setExtensionActionGuard(requireGuard);
  }

  const providers: Array<{ capability: string; impl: unknown }> = [];
  const uiActions: Array<{ id: string; handler: (input: unknown) => Promise<unknown> }> = [];
  register({
    capabilities: {
      registerProvider: (capability: string, provider: { impl: unknown }) =>
        providers.push({ capability, impl: provider.impl }),
      resolveProviders: (capability: string) =>
        services[capability] ? [{ packageName: "host", impl: services[capability] }] : [],
    },
    logger: port("logger", { capture: async () => {}, captureDirectory: () => "" }),
    ui: { registerAction: (action: (typeof uiActions)[number]) => uiActions.push(action) },
  } as unknown as Parameters<typeof register>[0]);

  calls.length = 0;
  const surfaces = providers.filter((entry) => entry.capability === "llm-provider-surface");
  expect(surfaces, "the provider surface is registered exactly once").toHaveLength(1);
  return {
    uiActions,
    providerActions: (surfaces[0]!.impl as { actions: ProviderActions }).actions,
    uiHandler: (id: string) => {
      const matches = uiActions.filter((action) => action.id === id);
      expect(matches, `"${id}" is registered exactly once`).toHaveLength(1);
      return matches[0]!.handler;
    },
  };
}

beforeEach(() => {
  const models = { data: [{ id: "gpt-5.5" }] };
  vi.stubGlobal(
    "fetch",
    port("network", { fetch: async () => new Response(JSON.stringify(models)) }).fetch,
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
  _resetExtensionActionGuardForTests();
  _resetOpenAIDepsForTests();
});

type Registered = ReturnType<typeof activate>;

function credentials(): FormData {
  const formData = new FormData();
  formData.set("apiKey", API_KEY);
  return formData;
}

const SAVE_WRITES = ["network.fetch", "nango.importNangoConnection", "codec.encryptSecret", "config.write"];
const CLEAR_WRITES = ["nango.removeNangoConnectionRecord", "nango.deleteNangoConnectionStrict", "config.write"];

const WRITE_ROADS: Array<{
  road: string;
  run: (registered: Registered) => Promise<unknown>;
  writes: string[];
}> = [
  {
    road: "saving through the exported server action",
    run: () => serverActions.saveOpenAIConnectionAction(credentials()),
    writes: SAVE_WRITES,
  },
  {
    road: "saving through the provider surface",
    run: ({ providerActions }) => providerActions.saveConnection(credentials()),
    writes: SAVE_WRITES,
  },
  {
    road: "saving through the setup page's named action",
    run: ({ uiHandler }) => uiHandler("saveConnection")({ apiKey: API_KEY }),
    writes: SAVE_WRITES,
  },
  {
    road: "clearing through the exported server action",
    run: () => serverActions.clearOpenAIConnectionAction(),
    writes: CLEAR_WRITES,
  },
  {
    road: "clearing through the provider surface",
    run: ({ providerActions }) => providerActions.clearConnection(),
    writes: CLEAR_WRITES,
  },
  {
    road: "clearing through the setup page's named action",
    run: ({ uiHandler }) => uiHandler("clearConnection")({}),
    writes: CLEAR_WRITES,
  },
];

describe.each(WRITE_ROADS)("$road runs behind the host's manage guard", ({ run, writes }) => {
  it("rejects with the guard's error and touches nothing when the guard denies", async () => {
    const registered = activate("denies");
    await expect(run(registered)).rejects.toThrow(DENIED);
    expect(calls).toEqual([{ port: "guard", args: [PACKAGE_NAME, "manage"] }]);
  });

  it("fails closed and touches nothing when the guard is absent", async () => {
    const registered = activate("absent");
    await expect(run(registered)).rejects.toThrow(/guard/);
    expect(calls).toEqual([]);
  });

  it("reaches the write once the guard allows manage on this package", async () => {
    const registered = activate("allows");
    await run(registered).catch((error: { digest?: string }) => {
      if (!error.digest?.startsWith("NEXT_REDIRECT")) throw error;
    });
    expect(calls[0]?.port).toBe("guard");
    // A named action asks again in the shared body: every question is the same.
    for (const call of calls.filter((entry) => entry.port === "guard")) {
      expect(call.args).toEqual([PACKAGE_NAME, "manage"]);
    }
    expect(calls.map((call) => call.port)).toEqual(expect.arrayContaining(writes));
  });
});

// This connector retired its action that changed the skills settings. A skills
// change that comes back beside the credential actions is pinned as absent on
// every road.
it("no road offers a skills-settings action", () => {
  const { providerActions, uiActions } = activate("allows");
  const names = [
    ...Object.keys(serverActions),
    ...Object.keys(makeOpenAIConnectionActions(async () => {})),
    ...Object.keys(providerActions),
    ...uiActions.map((action) => action.id),
  ];
  expect(names).toEqual(expect.arrayContaining(["saveOpenAIConnectionAction", "saveConnection"]));
  expect(names.filter((name) => /skill/i.test(name))).toEqual([]);
});
