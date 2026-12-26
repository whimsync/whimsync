import { expect, test } from "bun:test";
import {
  CognitiveExtractionResultJsonSchema,
  resolveDreamingConfig,
  SummaryJsonSchema,
} from "@whimsync/core";
import { buildExtractionUnits } from "../cognitive/contextPrep";
import { structuredInference } from "../services/structuredInference";

test("adaptive packing estimates qualified bytes, preserves oversized chunks and respects explicit chunk limits", () => {
  const chunks = [
    "a",
    "ignored".repeat(200),
    "b",
    "c",
    "字".repeat(80),
    "d",
  ].map((text, index) => ({ index, text, id: String(index) }));
  const decisions = chunks.map((c) => ({
    chunkId: c.id,
    kept: c.index !== 1,
    score: null,
  }));
  function packed(limit?: string) {
    const { context } = resolveDreamingConfig({
      DREAM_CONTEXT_TARGET_TOKENS: "10",
      DREAM_CONTEXT_MAX_GROUP_CHUNKS: limit,
    });
    return buildExtractionUnits({ chunks, decisions }, context).map((u) =>
      u.chunks.map((c) => c.index),
    );
  }
  expect(packed()).toEqual([[0, 2], [3], [4], [5]]);
  expect(packed("1")).toEqual([[0], [2], [3], [4], [5]]);
  expect(() =>
    resolveDreamingConfig({ DREAM_CONTEXT_TARGET_TOKENS: "0" }),
  ).toThrow();
});
test("stage-specific provider configuration and structured responses", async () => {
  const cfg = resolveDreamingConfig({
    DREAM_SUMMARY_PROVIDER: "openai",
    DREAM_SUMMARY_MODEL: "gpt-6-luna",
    DREAM_SUMMARY_REASONING: "low",
    DREAM_CONSOLIDATION_PROVIDER: "anthropic",
    DREAM_CONSOLIDATION_MODEL: "claude-haiku-5-5",
    DREAM_CONSOLIDATION_REASONING: "medium",
  });
  const old = [process.env.OPENAI_API_KEY, process.env.ANTHROPIC_API_KEY];
  try {
    process.env.OPENAI_API_KEY = "test-openai";
    process.env.ANTHROPIC_API_KEY = "test-claude";
    const base = {
      system: "instructions",
      input: "source",
      maxOutputTokens: 8192,
    };
    const reply = await structuredInference(
      { ...base, ...cfg.summary, schema: SummaryJsonSchema },
      async (url, init) => {
        expect(url).toBe("https://api.openai.com/v1/responses");
        const body = JSON.parse(String(init.body));
        expect(body).toMatchObject({
          store: false,
          model: "gpt-6-luna",
          reasoning: { effort: "low" },
          text: { format: { type: "json_schema", strict: true } },
        });
        return Response.json({
          status: "completed",
          output: [
            { type: "reasoning" },
            {
              type: "message",
              content: [
                {
                  type: "output_text",
                  text: '{"summary":"test","contentType":"other"}',
                },
              ],
            },
          ],
        });
      },
    );
    expect(reply).toMatchObject({ summary: "test" });
    const req = {
      ...base,
      ...cfg.consolidation,
      schema: CognitiveExtractionResultJsonSchema,
    };
    const result = await structuredInference(req, async (url, init) => {
      expect(url).toBe("https://api.anthropic.com/v1/messages");
      const body = JSON.parse(String(init.body));
      expect(body).toMatchObject({
        model: "claude-haiku-5-5",
        thinking: { type: "adaptive" },
        output_config: { effort: "medium", format: { type: "json_schema" } },
      });
      expect(
        body.output_config.format.schema.properties.mutations.items.required,
      ).toContain("replacementTempId");
      return Response.json({
        stop_reason: "end_turn",
        content: [
          { type: "thinking" },
          { type: "text", text: '{"claims":[]}' },
        ],
      });
    });
    expect(result).toEqual({ claims: [] });
    await expect(
      structuredInference(req, async () =>
        Response.json({ stop_reason: "max_tokens" }),
      ),
    ).rejects.toThrow("Incomplete");
  } finally {
    for (const [index, key] of [
      "OPENAI_API_KEY",
      "ANTHROPIC_API_KEY",
    ].entries()) {
      if (old[index] === undefined) delete process.env[key];
      else process.env[key] = old[index];
    }
  }
});
