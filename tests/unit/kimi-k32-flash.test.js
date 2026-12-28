import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getCapabilitiesForModel, setCatalogSource } from "open-sse/providers/capabilities.js";
import { getModelsByProviderId } from "open-sse/config/providerModels.js";

const { combos } = vi.hoisted(() => ({
  combos: [
    { name: ".kimi-flash", models: ["kimi/k3.2-flash"] },
    { name: "inferred", models: ["kimi/k3.2-flash", "gpt-6.3-astra"] },
    { name: "explicit", models: ["kimi/k3.2-flash", "codex/gpt-6.3-astra"] },
    { name: "nested", models: ["kimi/k3.1-pro", ".kimi-flash"] },
    { name: "pinned-nested", models: [".kimi-flash(low)"] },
    { name: "pinned-parent", models: [".kimi-flash", "pinned-nested"] },
    { name: "mixed", models: [".kimi-flash", "kimi/k3.2-unknown"] },
    { name: "fixed", models: ["kimi/k3.2-flash(high)"] },
    { name: "loop", models: [".kimi-flash", "loop"] },
    { name: "only-loop", models: ["only-loop"] },
    { name: "indirect-left", models: ["indirect-right", ".kimi-flash"] },
    { name: "indirect-right", models: ["indirect-left"] },
    { name: "empty", models: [] },
    { name: "empty-first", models: ["empty", ".kimi-flash", ""] },
    { name: "empty-last", models: ["", ".kimi-flash", "empty"] },
    { name: "empty-pinned", models: ["empty(low)", ".kimi-flash"] },
    { name: "loop-pinned", models: ["only-loop(low)", ".kimi-flash"] },
    { name: "empty-mixed-first", models: ["empty", ".kimi-flash", "kimi/k3.2-unknown"] },
    { name: "empty-mixed-last", models: [".kimi-flash", "kimi/k3.2-unknown", "empty"] },
    { name: "alias-string", models: ["flash-string"] },
    { name: "alias-object", models: ["flash-object"] },
    { name: "alias-pinned", models: ["flash-pinned"] },
    { name: "collision", models: [".kimi-flash"] },
    { name: "compatible", models: ["kimi/k3.2-flash", "desk/gpt-5.6"] },
    { name: "compatible-leaf", models: ["desk/gpt-5.6"] },
    { name: "compatible-nested", models: ["compatible-leaf"] },
    { name: "provider-prefix-collision", models: ["kimi/gpt-5.6"] },
    { name: "bazaar-alias", models: ["kimi/k3.2-flash", "bazaar-link/minimax-m3.1-flash"] },
    { name: "bazaar-canonical", models: ["kimi/k3.2-flash", "bazaarlink/minimax-m3.1-flash"] },
  ],
}));
vi.mock("@/lib/localDb", () => ({
  getProviderConnections: async () => [
    { id: "kimi-test", provider: "kimi", isActive: true },
    { id: "desk-test", provider: "openai-compatible-chat-123", isActive: true, providerSpecificData: { prefix: "desk", enabledModels: ["gpt-5.6"] } },
    { id: "collision-test", provider: "openai-compatible-chat-456", isActive: true, providerSpecificData: { prefix: "kimi", enabledModels: ["gpt-5.6"] } },
    { id: "bazaar-test", provider: "bazaarlink", isActive: true },
    { id: "bazaar-collision-test", provider: "openai-compatible-chat-789", isActive: true, providerSpecificData: { prefix: "bazaar-link", enabledModels: ["minimax-m3.1-flash"] } },
  ],
  getCombos: async () => combos,
  getCustomModels: async () => [],
  getModelAliases: async () => ({
    "flash-string": "kimi/k3.2-flash",
    "flash-object": { provider: "kimi", model: "k3.2-flash" },
    "flash-pinned": "kimi/k3.2-flash(high)",
    ".kimi-flash": "kimi/k3.2-unknown",
    ".kimi-flash(low)": "kimi/k3.2-unknown",
  }),
}));
vi.mock("@/lib/disabledModelsDb", () => ({ getDisabledModels: async () => ({}) }));
vi.mock("@/lib/db/repos/connectionsRepo.js", () => ({ readProviderCatalogs: async () => new Map() }));

const { buildModelsList } = await import("../../src/app/api/v1/models/route.js");
const LEVELS = ["low", "high", "max"];

beforeEach(() => vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("Unexpected network request"))));
afterEach(() => {
  vi.unstubAllGlobals();
  setCatalogSource(null);
});

describe("Kimi Code K3.2 Flash metadata", () => {
  it("registers the exact model without assigning vision or reasoning to unknown K3.2 ids", () => {
    expect(getModelsByProviderId("kimi")).toContainEqual({ id: "k3.2-flash", name: "Kimi K3.2 Flash (Code)" });
    expect(getCapabilitiesForModel("kimi", "k3.2-unknown")).toMatchObject({ reasoning: false, vision: false });
    expect(getCapabilitiesForModel("kimi", "k3.2-flash(preview)")).toMatchObject({ reasoning: false, vision: false });
  });

  it("recognizes router effort suffixes for Kimi aliases without broadening other models", () => {
    for (const provider of ["kimi", "kmc", "kimi-coding"]) {
      for (const suffix of ["none", "off", "auto", "minimal", "low", "medium", "high", "xhigh", "max", "ultra", "8192", " LOW "]) {
        expect(getCapabilitiesForModel(provider, `k3.2-flash(${suffix}) `)).toMatchObject({
          reasoning: true, vision: true,
        });
      }
      expect(getCapabilitiesForModel(provider, "k3.2-unknown(low)")).toMatchObject({ reasoning: false, vision: false });
    }
  });

  it("advertises K3.2 Flash limits, modalities and levels for the model and its combo", async () => {
    const models = await buildModelsList(["llm"], { skipDynamicFetch: true });
    for (const id of ["kimi/k3.2-flash", ".kimi-flash"]) {
      expect(models.find(model => model.id === id)).toMatchObject({
        context_length: 1048576,
        max_completion_tokens: 131072,
        thinking_levels: LEVELS,
        capabilities: {
          reasoning: true,
          thinkingFormat: "kimi",
          thinkingCanDisable: false,
          vision: true,
          videoInput: true,
          contextWindow: 1048576,
          maxOutput: 131072,
        },
      });
    }
  });

  it("advertises only client-selectable levels shared by all combo seats", async () => {
    const models = await buildModelsList(["llm"], { skipDynamicFetch: true });
    for (const id of ["nested", "loop", "indirect-left", "indirect-right", "empty-first", "empty-last", "empty-pinned", "loop-pinned"]) {
      expect(models.find(model => model.id === id)?.thinking_levels).toEqual(LEVELS);
    }
    for (const id of ["mixed", "fixed", "alias-pinned", "only-loop", "empty", "empty-mixed-first", "empty-mixed-last", "pinned-nested", "pinned-parent"]) {
      const entry = models.find(model => model.id === id);
      expect(entry).toBeDefined();
      expect(entry).not.toHaveProperty("thinking_levels");
    }
  });

  it("uses the inferred provider's levels for bare combo seats", async () => {
    const models = await buildModelsList(["llm"], { skipDynamicFetch: true });
    const inferred = models.find(model => model.id === "inferred")?.thinking_levels;
    const explicit = models.find(model => model.id === "explicit")?.thinking_levels;
    expect(inferred).toEqual(explicit);
    expect(inferred).toEqual(LEVELS);
  });

  it("uses the compatible node's levels for a combo seat", async () => {
    const models = await buildModelsList(["llm"], { skipDynamicFetch: true });
    expect(models.find(model => model.id === "compatible")?.thinking_levels).toEqual(LEVELS);
    expect(models.find(model => model.id === "desk/gpt-5.6")?.thinking_levels).toContain("max");
    expect(models.find(model => model.id === "provider-prefix-collision")?.thinking_levels)
      .toEqual(["none", "minimal", "low", "medium", "high", "xhigh"]);
  });

  it("resolves extra provider aliases ahead of a colliding compatible prefix", async () => {
    const models = await buildModelsList(["llm"], { skipDynamicFetch: true });
    const alias = models.find(model => model.id === "bazaar-alias");
    const canonical = models.find(model => model.id === "bazaar-canonical");
    expect(alias.thinking_levels).toEqual(LEVELS);
    expect(canonical.thinking_levels).toEqual(LEVELS);
    expect(alias.context_length).toBe(1000000);
    expect(alias.context_length).toBe(canonical.context_length);
  });

  it("uses the compatible prefix for catalog limits in direct and nested combos", async () => {
    setCatalogSource({
      getModalities: () => null,
      getLimits: (provider, model) => provider === "desk" && model === "gpt-5.6"
        ? { contextWindow: 180000, maxOutput: 16000 } : null,
    });
    const models = await buildModelsList(["llm"], { skipDynamicFetch: true });
    for (const id of ["desk/gpt-5.6", "compatible-leaf", "compatible-nested"]) {
      expect(models.find(model => model.id === id)).toMatchObject({
        context_length: 180000,
        max_completion_tokens: 16000,
        capabilities: { contextWindow: 180000, maxOutput: 16000 },
      });
      expect(models.find(model => model.id === id)?.thinking_levels).toContain("max");
    }
  });

  it("uses the referenced combo profile for pinned nested seats without publishing a synthetic combo", async () => {
    const models = await buildModelsList(["llm"], { skipDynamicFetch: true });
    const direct = models.find(model => model.id === ".kimi-flash");
    for (const id of ["pinned-nested", "pinned-parent"]) {
      const entry = models.find(model => model.id === id);
      expect(entry.capabilities).toEqual(direct.capabilities);
      expect(entry.context_length).toBe(1048576);
      expect(entry.max_completion_tokens).toBe(131072);
      expect(entry).not.toHaveProperty("thinking_levels");
    }
    expect(models.find(model => model.id === ".kimi-flash(low)")).toBeUndefined();
  });

  it("resolves string and object aliases for both combo capability and level metadata without changing the stored seats", async () => {
    const before = structuredClone(combos);
    const models = await buildModelsList(["llm"], { skipDynamicFetch: true });
    const direct = models.find(model => model.id === ".kimi-flash");
    for (const id of ["alias-string", "alias-object", "collision"]) {
      const entry = models.find(model => model.id === id);
      expect(entry.capabilities).toEqual(direct.capabilities);
      expect(entry.context_length).toBe(direct.context_length);
      expect(entry.max_completion_tokens).toBe(direct.max_completion_tokens);
      expect(entry.thinking_levels).toEqual(direct.thinking_levels);
    }
    expect(combos).toEqual(before);
  });
});
