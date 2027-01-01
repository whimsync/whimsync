import type { InferenceOptions } from "@whimsync/core";
import {
  type CandidateClaim,
  type CognitiveExtractionResult,
  CognitiveExtractionResultJsonSchema,
  CognitiveExtractionResultSchema,
  type ModelUsage,
} from "@whimsync/core";
import {
  buildCognitiveExtractionPrompt,
  type ExtractionPromptContext,
  systemInstructionFor,
} from "../prompts/prompts";
import { structuredInference } from "./structuredInference";

export interface ExtractionOptions
  extends ExtractionPromptContext,
    Partial<InferenceOptions> {
  model?: string;
  temperature?: number;
  maxOutputTokens?: number;
  /** Receives the call's token usage. */
  onUsage?: (usage: ModelUsage) => void;
}

export async function executeStructuredExtraction(
  episodeText: string,
  candidateClaims: CandidateClaim[],
  options: ExtractionOptions = {},
): Promise<CognitiveExtractionResult> {
  const model = options.model ?? (process.env.LLM_MODEL as string);
  const promptText = buildCognitiveExtractionPrompt(
    episodeText,
    candidateClaims,
    options,
  );

  const rawJson = await structuredInference({
    model,
    provider: options.provider,
    reasoning: options.reasoning,
    thinkingBudget: options.thinkingBudget,
    system: systemInstructionFor(
      options.sourceContexts,
      candidateClaims.length > 0,
    ),
    input: promptText,
    schema: CognitiveExtractionResultJsonSchema,
    temperature: options.temperature,
    maxOutputTokens: options.maxOutputTokens ?? 32768,
    onUsage: options.onUsage,
  });
  return CognitiveExtractionResultSchema.parse(rawJson);
}
