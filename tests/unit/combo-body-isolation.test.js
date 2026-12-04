import { expect, it, vi } from "vitest";
import { handleComboChat, handleFusionChat } from "../../open-sse/services/combo.js";

const log = { info: vi.fn(), warn: vi.fn(), debug: vi.fn() };
const image = () => ({ type: "image_url", image_url: { url: "data:image/png;base64,fixture" } });
const request = () => ({
  model: "combo-fixture",
  stream: true,
  messages: [{ role: "user", content: [{ type: "text", text: "Describe it." }, image()] }],
});
const media = (body) => body.messages[0].content[1];
const answer = (content) => Response.json({ choices: [{ message: { role: "assistant", content } }] });

it("runs the next combo candidate with the original nested media", async () => {
  const body = request();
  const observations = [];
  const handleSingleModel = async (attempt, model) => {
    observations.push([model, structuredClone(media(attempt))]);
    if (model === "p/first") {
      media(attempt).image_url.url = "data:image/png;base64,changed";
      return Response.json({ error: { message: "Account exhausted" } }, { status: 429 });
    }
    media(attempt).image_url.url = "data:image/png;base64,second";
    return answer("Second candidate");
  };
  const response = await handleComboChat({ body, models: ["p/first", "p/second"], handleSingleModel, log });
  expect(response.status).toBe(200);
  expect(observations).toEqual([["p/first", image()], ["p/second", image()]]);
  expect(body).toEqual(request());
});

it("isolates fusion panel calls and the judge from each other's nested changes", async () => {
  const body = request();
  const secondMutated = Promise.withResolvers();
  const observations = new Map();
  const handleSingleModel = async (attempt, model) => {
    observations.set(model, { image: structuredClone(media(attempt)), stream: attempt.stream });
    if (model === "p/first") {
      media(attempt).image_url.url = "data:image/png;base64,first";
      await secondMutated.promise;
      observations.get(model).after = media(attempt).image_url.url;
    } else if (model === "p/second") {
      media(attempt).image_url.url = "data:image/png;base64,second";
      secondMutated.resolve();
    } else {
      observations.get(model).prompt = attempt.messages.at(-1).content;
      media(attempt).image_url.url = "data:image/png;base64,judge";
    }
    return answer(model);
  };
  const response = await handleFusionChat({
    body, models: ["p/first", "p/second"], judgeModel: "p/judge", handleSingleModel, log, comboName: "fusion-fixture",
  });
  expect(response.status).toBe(200);
  expect([...observations.keys()]).toEqual(["p/first", "p/second", "p/judge"]);
  expect(observations.get("p/first")).toEqual({ image: image(), stream: false, after: "data:image/png;base64,first" });
  expect(observations.get("p/second")).toEqual({ image: image(), stream: false });
  expect(observations.get("p/judge")).toMatchObject({ image: image(), stream: true, prompt: expect.stringContaining("Source 1") });
  expect(body).toEqual(request());
});

it("does not inherit another tenant's sticky model for the same client session", async () => {
  const chosen = [];
  const run = (tenant, choice) => handleComboChat({
    body: request(), models: ["p/first", "p/second"], log,
    comboName: "sticky-tenant-fixture", comboStrategy: "smart", smartPolicy: "strict",
    sessionId: "same-client-session", tenant,
    resolveSmartChoice: async () => ({ choice, confidence: 1 }),
    handleSingleModel: async (_body, model) => { chosen.push(model); return answer(model); },
  });
  await run("trusted-fixture-a", "p/first");
  await run("trusted-fixture-b", "p/second");
  await run("trusted-fixture-a", "p/second");
  expect(chosen).toEqual(["p/first", "p/second", "p/first"]);
});
