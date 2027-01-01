import { ThinkingLevel } from "@google/genai";
import type { InferenceOptions, ModelUsage } from "@whimsync/core";
import { getAiClient } from "./aiClient";

interface RequestOptions extends Partial<InferenceOptions> {
  model: string;
  system: string;
  input: string;
  schema: object;
  maxOutputTokens: number;
  temperature?: number;
  timeoutMs?: number;
  onUsage?: (usage: ModelUsage) => void;
}

// Providers accept different JSON Schema subsets. The caller still applies the full Zod schema.
function portableSchema(schema: object) {
  return JSON.parse(
    JSON.stringify(schema, (key, value) => {
      if (
        ["$schema", "minimum", "maximum", "minLength", "maxLength"].includes(
          key,
        )
      )
        return undefined;
      // Optional fields in the extraction contract (replacementTempId) accept null.
      if (value?.type === "object" && value.properties)
        return {
          ...value,
          additionalProperties: false,
          required: Object.keys(value.properties),
        };
      return value;
    }),
  );
}

interface Reply {
  status?: string;
  stop_reason?: string;
  usage?: { input_tokens: number; output_tokens: number };
  content?: { type: string; text?: string }[];
  output?: { type: string; content?: { type: string; text?: string }[] }[];
}

const GEMINI_LEVEL_ONLY_MODEL = /(?:^|\/)gemini-(?:[3-9]|helium|neon)\b/i;

const GEMINI_THINKING_LEVEL: Record<
  Exclude<NonNullable<InferenceOptions["reasoning"]>, "default">,
  ThinkingLevel
> = {
  minimal: ThinkingLevel.MINIMAL,
  low: ThinkingLevel.LOW,
  medium: ThinkingLevel.MEDIUM,
  high: ThinkingLevel.HIGH,
};

function geminiThinkingConfig(
  model: string,
  effort:
    | Exclude<NonNullable<InferenceOptions["reasoning"]>, "default">
    | undefined,
  thinkingBudget: number | undefined,
) {
  if (thinkingBudget !== undefined) {
    if (effort) {
      throw Error(
        "Cannot set both reasoning (thinkingLevel) and thinkingBudget for Gemini",
      );
    }
    if (GEMINI_LEVEL_ONLY_MODEL.test(model)) {
      throw Error(
        `${model} does not support thinkingBudget; use reasoning ("minimal" | "low" | "medium" | "high") instead`,
      );
    }
    return { thinkingConfig: { thinkingBudget } };
  }
  return effort
    ? { thinkingConfig: { thinkingLevel: GEMINI_THINKING_LEVEL[effort] } }
    : {};
}

export async function structuredInference(
  req: RequestOptions,
  transport: (url: string, options: RequestInit) => Promise<Response> = fetch,
): Promise<unknown> {
  const {
    model,
    provider = "gemini",
    reasoning = "default",
    thinkingBudget,
    maxOutputTokens,
  } = req;
  const effort = reasoning === "default" ? undefined : reasoning;
  const usage = (inputTokens = 0, outputTokens = 0) =>
    req.onUsage?.({ model, calls: 1, inputTokens, outputTokens });
  if (provider === "gemini") {
    const res = await getAiClient().models.generateContent({
      model,
      contents: req.input,
      config: {
        systemInstruction: req.system,
        responseMimeType: "application/json",
        responseJsonSchema: req.schema,
        temperature: req.temperature ?? 0,
        ...(req.timeoutMs ? { httpOptions: { timeout: req.timeoutMs } } : {}),
        ...(maxOutputTokens ? { maxOutputTokens } : {}),
        ...geminiThinkingConfig(model, effort, thinkingBudget),
      },
    });
    const meta = res.usageMetadata;
    usage(
      meta?.promptTokenCount,
      (meta?.candidatesTokenCount ?? 0) + (meta?.thoughtsTokenCount ?? 0),
    );
    const finish = res.candidates?.[0]?.finishReason;
    if (finish && finish !== "STOP")
      throw Error(`Gemini generation stopped: ${finish}`);
    if (!res.text) throw Error("Empty Gemini response");
    return JSON.parse(res.text);
  }
  const claude = provider === "anthropic";
  const key = claude
    ? process.env.ANTHROPIC_API_KEY
    : process.env.OPENAI_API_KEY;
  if (!key) throw Error(`Missing API key for ${provider}`);
  if (claude && !maxOutputTokens)
    throw Error("Anthropic requires a positive max_tokens setting");
  if (claude && effort === "minimal")
    throw Error('Anthropic does not support reasoning="minimal"');
  const schema = portableSchema(req.schema);
  const headers: Record<string, string> = {
    "content-type": "application/json",
  };
  if (claude) {
    headers["x-api-key"] = key;
    headers["anthropic-version"] = "2023-06-01";
  } else headers.authorization = `Bearer ${key}`;
  const body = claude
    ? {
        model,
        system: req.system,
        messages: [{ role: "user", content: req.input }],
        max_tokens: maxOutputTokens,
        ...(effort ? { thinking: { type: "adaptive" } } : {}),
        output_config: { effort, format: { type: "json_schema", schema } },
      }
    : {
        model,
        store: false,
        instructions: req.system,
        input: req.input,
        max_output_tokens: maxOutputTokens || undefined,
        reasoning: effort ? { effort } : undefined,
        text: {
          format: {
            type: "json_schema",
            name: "whimsync",
            strict: true,
            schema,
          },
        },
      };
  const response = await transport(
    claude
      ? "https://api.anthropic.com/v1/messages"
      : "https://api.openai.com/v1/responses",
    {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(req.timeoutMs ?? 300000),
    },
  );
  if (!response.ok) throw Error(`${provider} returned HTTP ${response.status}`);
  const result = (await response.json()) as Reply;
  usage(result.usage?.input_tokens, result.usage?.output_tokens);
  if (
    claude ? result.stop_reason !== "end_turn" : result.status !== "completed"
  )
    throw Error(`Incomplete ${provider} response`);
  const text = claude
    ? result.content?.find((c) => c.type === "text")?.text
    : result.output
        ?.find((c) => c.type === "message")
        ?.content?.find((c) => c.type === "output_text")?.text;
  if (!text) throw Error(`Missing structured response from ${provider}`);
  return JSON.parse(text);
}
