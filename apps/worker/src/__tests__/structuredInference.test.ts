import { expect, test } from "bun:test";
import { type GenerateContentConfig, ThinkingLevel } from "@google/genai";
import {
  CognitiveExtractionResultJsonSchema,
  resolveDreamingConfig,
  SummaryJsonSchema,
} from "@whimsync/core";
import { buildExtractionUnits } from "../cognitive/contextPrep";
import {
  buildCognitiveExtractionPrompt,
  systemInstructionFor,
} from "../prompts/prompts";
import { getAiClient } from "../services/aiClient";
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
      DREAM_CONTEXT_TARGET_TOKENS: "14",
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

test("Gemini thinkingConfig maps minimal to thinkingLevel and restricts thinkingBudget to legacy models", async () => {
  expect(() =>
    resolveDreamingConfig({
      DREAM_CONSOLIDATION_PROVIDER: "openai",
      DREAM_CONSOLIDATION_THINKING_BUDGET: "1024",
    }),
  ).toThrow("only supported for Gemini 2.5");
  expect(() =>
    resolveDreamingConfig({
      DREAM_CONSOLIDATION_PROVIDER: "gemini",
      DREAM_CONSOLIDATION_REASONING: "low",
      DREAM_CONSOLIDATION_THINKING_BUDGET: "1024",
    }),
  ).toThrow("cannot be combined");
  expect(() =>
    resolveDreamingConfig({
      DREAM_CONSOLIDATION_PROVIDER: "anthropic",
      DREAM_CONSOLIDATION_REASONING: "minimal",
    }),
  ).toThrow("Anthropic does not support");

  const cfgMinimal = resolveDreamingConfig({
    DREAM_CONSOLIDATION_PROVIDER: "gemini",
    DREAM_CONSOLIDATION_MODEL: "gemini-3.1-flash-lite",
    DREAM_CONSOLIDATION_REASONING: "minimal",
  });
  const cfgBudget = resolveDreamingConfig({
    DREAM_CONSOLIDATION_PROVIDER: "gemini",
    DREAM_CONSOLIDATION_MODEL: "gemini-2.5-flash",
    DREAM_CONSOLIDATION_THINKING_BUDGET: "1024",
  });
  expect(cfgBudget.consolidation.thinkingBudget).toBe(1024);

  const prevKey = process.env.GEMINI_API_KEY;
  process.env.GEMINI_API_KEY = prevKey ?? "test-gemini";
  const models = getAiClient().models;
  const origGenerate = models.generateContent;
  const seen: (GenerateContentConfig | undefined)[] = [];
  models.generateContent = (async (req) => {
    seen.push(req.config);
    return {
      text: '{"claims":[]}',
      candidates: [{ finishReason: "STOP" }],
      usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1 },
    };
  }) as typeof models.generateContent;
  try {
    const base = {
      system: "instructions",
      input: "source",
      schema: CognitiveExtractionResultJsonSchema,
      maxOutputTokens: 32768,
    };
    await structuredInference({ ...base, ...cfgMinimal.consolidation });
    await structuredInference({ ...base, ...cfgBudget.consolidation });
    expect(seen[0]?.thinkingConfig).toEqual({
      thinkingLevel: ThinkingLevel.MINIMAL,
    });
    expect(seen[1]?.thinkingConfig).toEqual({ thinkingBudget: 1024 });

    const prompt = buildCognitiveExtractionPrompt("passage", [], {
      sourceContexts: [{ index: 0, summary: "summary text", inline: true }],
      now: new Date("2027-01-01T00:00:00.000Z"),
    });
    expect(prompt.indexOf("context:\n")).toBeGreaterThanOrEqual(0);
    expect(prompt.indexOf("processing_time:\n")).toBeGreaterThan(
      prompt.indexOf("context:\n"),
    );

    const sys = systemInstructionFor(
      [{ index: 0, contentType: "conversation", summary: "" }],
      true,
    );
    expect(sys).toContain(
      "most recent occurrence strictly before the session date",
    );
    expect(sys).toContain('Only action="update" exists');
    expect(sys).toContain(
      "passage-support rules apply ONLY to NEW claims you extract from passages, not to prior candidates",
    );
    expect(sys).toContain(
      "Keep the occasion/reason and concrete named details",
    );
    expect(sys).toContain("Ex2 (short snippet, unrelated candidates");
    expect(sys).toContain("read-only background metadata");
    expect(sys).not.toContain("chunkIndex 0");
    expect(sys).not.toContain("retainedEvidence");

    const schemaJson = JSON.stringify(CognitiveExtractionResultJsonSchema);
    expect(schemaJson).toContain('"plan"');
    expect(schemaJson).not.toContain('"retract"');
    expect(schemaJson).not.toContain('"retainedEvidence"');
    expect(schemaJson).not.toContain("Never use 0 as a placeholder");
    expect(schemaJson).not.toContain("Episode Text");
    expect(schemaJson).toContain("MUST be an existing candidate UUID");

    await expect(
      structuredInference({
        ...base,
        provider: "gemini",
        model: "gemini-3.1-flash-lite",
        thinkingBudget: 1024,
      }),
    ).rejects.toThrow("does not support thinkingBudget");
    await expect(
      structuredInference({
        ...base,
        provider: "gemini",
        model: "gemini-helium",
        thinkingBudget: 1024,
      }),
    ).rejects.toThrow("does not support thinkingBudget");
  } finally {
    models.generateContent = origGenerate;
    if (prevKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = prevKey;
  }
});
