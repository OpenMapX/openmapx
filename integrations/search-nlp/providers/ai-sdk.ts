import type { IntegrationContext, NlpProvider } from "@openmapx/integration-framework";
import type { JSONValue, LanguageModel } from "ai";
import { normalizeSearchIntent, SearchIntentWireSchema } from "../intent-schema";
import { buildSystemPrompt, buildUserMessage } from "../prompt";
import {
  DEFAULT_OLLAMA_ENDPOINT,
  isPrivateEndpoint,
  type ProviderDefinition,
  providerLabel,
  providerProcessors,
  providerTimeoutMs,
} from "../provider-config";
import type { ParseContext } from "../types";

type AiProviderOptions = Record<string, Record<string, JSONValue>>;
type AiCoreModule = Pick<typeof import("ai"), "generateText" | "Output">;

let cachedAiCore: AiCoreModule | undefined;
let pendingAiCore: Promise<AiCoreModule> | undefined;

function loadAiCore(): Promise<AiCoreModule> {
  if (cachedAiCore !== undefined) return Promise.resolve(cachedAiCore);
  pendingAiCore ??= import("ai").then(
    (mod) => {
      cachedAiCore = { generateText: mod.generateText, Output: mod.Output };
      return cachedAiCore;
    },
    (error) => {
      pendingAiCore = undefined;
      throw error;
    },
  );
  return pendingAiCore;
}

function describeWarning(warning: unknown): string {
  try {
    return JSON.stringify(warning) ?? String(warning);
  } catch {
    return String(warning);
  }
}

export interface AiSdkNlpProviderOptions {
  id: string;
  label: string;
  model: LanguageModel | (() => Promise<LanguageModel>);
  timeoutMs: number;
  requiresNetwork: boolean;
  cloudProcessors: NlpProvider["cloudProcessors"];
  cacheKey: string;
  roundDecimals?: number;
  providerOptions?: AiProviderOptions;
  cacheSystemPrompt?: boolean;
  warn?: (message: string) => void;
}

export function createAiSdkNlpProvider(options: AiSdkNlpProviderOptions): NlpProvider {
  // Apply the disclosed limit at the outbound prompt boundary. Keep coarser
  // operator choices and allow finer coordinates only for local models.
  const precision = options.roundDecimals ?? 2;
  const promptDecimals = options.requiresNetwork ? Math.min(precision, 2) : precision;
  const modelInput = options.model;
  let cachedModel: LanguageModel | undefined =
    typeof modelInput === "function" ? undefined : modelInput;
  let pendingModel: Promise<LanguageModel> | undefined;

  function resolveModel(): Promise<LanguageModel> {
    if (cachedModel !== undefined) return Promise.resolve(cachedModel);
    if (typeof modelInput !== "function") return Promise.resolve(modelInput);
    pendingModel ??= modelInput().then(
      (loaded) => {
        cachedModel = loaded;
        return loaded;
      },
      (error) => {
        pendingModel = undefined;
        throw error;
      },
    );
    return pendingModel;
  }

  return {
    id: options.id,
    label: options.label,
    cacheKey: options.cacheKey,
    isAi: true,
    requiresNetwork: options.requiresNetwork,
    cloudProcessors: options.cloudProcessors,
    async parseQuery(query: string, ctx: ParseContext) {
      const [{ generateText, Output }, model] = await Promise.all([loadAiCore(), resolveModel()]);
      const instructions = options.cacheSystemPrompt
        ? {
            role: "system" as const,
            content: buildSystemPrompt(),
            providerOptions: {
              anthropic: { cacheControl: { type: "ephemeral" as const } },
            },
          }
        : buildSystemPrompt();

      const result = await generateText({
        model,
        instructions,
        prompt: buildUserMessage(query, ctx, promptDecimals),
        output: Output.object({
          name: "search_intent",
          description: "A normalized OpenStreetMap search intent",
          schema: SearchIntentWireSchema,
        }),
        temperature: 0,
        maxOutputTokens: 1_024,
        maxRetries: 0,
        timeout: { totalMs: options.timeoutMs },
        providerOptions: options.providerOptions,
        telemetry: { isEnabled: false },
      });

      const warnings = result.warnings ?? [];
      if (warnings.length > 0) {
        options.warn?.(
          `[search-nlp] ${options.id} returned ${warnings.length} provider warning(s): ${warnings
            .map(describeWarning)
            .join("; ")}`,
        );
      }

      return normalizeSearchIntent(result.output);
    },
  };
}

function readSecret(ctx: IntegrationContext, key: string): string | undefined {
  const value = ctx.config[key];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function requireSecret(
  ctx: IntegrationContext,
  definition: ProviderDefinition,
  key: string,
): string | undefined {
  const value = readSecret(ctx, key);
  if (!value) {
    ctx.log.warn(`[search-nlp] ${definition.id} requires ${key}; skipping provider`);
  }
  return value;
}

function withV1(baseURL: string): string {
  let end = baseURL.length;
  while (end > 0 && baseURL[end - 1] === "/") end--;
  const normalized = baseURL.slice(0, end);
  return normalized.endsWith("/v1") ? normalized : `${normalized}/v1`;
}

export function createConfiguredAiProvider(
  ctx: IntegrationContext,
  definition: Exclude<ProviderDefinition, { type: "keyword" }>,
  options: { roundDecimals: number; ollamaEndpoint?: string },
): NlpProvider | null {
  const common = {
    id: definition.id,
    label: providerLabel(definition),
    timeoutMs: providerTimeoutMs(definition),
    cacheKey: JSON.stringify(definition),
    roundDecimals: options.roundDecimals,
    warn: (message: string) => ctx.log.warn(message),
  };

  switch (definition.type) {
    case "ollama": {
      const endpoint = definition.baseURL ?? options.ollamaEndpoint ?? DEFAULT_OLLAMA_ENDPOINT;
      if (!isPrivateEndpoint(endpoint)) {
        ctx.log.error(
          `[search-nlp] ${definition.id} rejected: Ollama endpoint must be local/private`,
        );
        return null;
      }
      const baseURL = withV1(endpoint);
      return createAiSdkNlpProvider({
        ...common,
        model: async () => {
          const { createOpenAICompatible } = await import("@ai-sdk/openai-compatible");
          const ollama = createOpenAICompatible({
            name: `ollama-${definition.id}`,
            baseURL,
            supportsStructuredOutputs: true,
          });
          return ollama(definition.model);
        },
        requiresNetwork: false,
        cloudProcessors: [],
      });
    }
    case "anthropic": {
      const apiKey = requireSecret(ctx, definition, "anthropicApiKey");
      if (!apiKey) return null;
      return createAiSdkNlpProvider({
        ...common,
        model: async () => {
          const { createAnthropic } = await import("@ai-sdk/anthropic");
          return createAnthropic({ apiKey })(definition.model);
        },
        requiresNetwork: true,
        cloudProcessors: providerProcessors(definition),
        cacheSystemPrompt: true,
      });
    }
    case "openai": {
      const apiKey = requireSecret(ctx, definition, "openaiApiKey");
      if (!apiKey) return null;
      return createAiSdkNlpProvider({
        ...common,
        model: async () => {
          const { createOpenAI } = await import("@ai-sdk/openai");
          const openai = createOpenAI({ apiKey });
          return definition.api === "chat"
            ? openai.chat(definition.model)
            : openai.responses(definition.model);
        },
        requiresNetwork: true,
        cloudProcessors: providerProcessors(definition),
      });
    }
    case "google": {
      const apiKey = requireSecret(ctx, definition, "googleApiKey");
      if (!apiKey) return null;
      return createAiSdkNlpProvider({
        ...common,
        model: async () => {
          const { createGoogle } = await import("@ai-sdk/google");
          return createGoogle({ apiKey })(definition.model);
        },
        requiresNetwork: true,
        cloudProcessors: providerProcessors(definition),
        providerOptions: { google: { structuredOutputs: true } },
      });
    }
    case "openrouter": {
      const apiKey = requireSecret(ctx, definition, "openrouterApiKey");
      if (!apiKey) return null;
      const providerRouting: Record<string, JSONValue> = {
        require_parameters: true,
        allow_fallbacks: definition.allowFallbacks,
        data_collection: definition.dataCollection,
        zdr: definition.zeroDataRetention,
      };
      if (definition.providerOrder.length > 0) {
        providerRouting.order = definition.providerOrder;
      }
      return createAiSdkNlpProvider({
        ...common,
        model: async () => {
          const { createOpenRouter } = await import("@openrouter/ai-sdk-provider");
          const openrouter = createOpenRouter({
            apiKey,
            compatibility: "strict",
            appName: "OpenMapX",
            appUrl: "https://openmapx.org",
            extraBody: { provider: providerRouting },
          });
          return openrouter.chat(definition.model);
        },
        requiresNetwork: true,
        cloudProcessors: providerProcessors(definition),
      });
    }
    case "openai-compatible": {
      const apiKey =
        definition.credential === "none"
          ? undefined
          : requireSecret(ctx, definition, definition.credential);
      if (definition.credential !== "none" && !apiKey) return null;
      return createAiSdkNlpProvider({
        ...common,
        model: async () => {
          const { createOpenAICompatible } = await import("@ai-sdk/openai-compatible");
          const compatible = createOpenAICompatible({
            name: definition.id,
            apiKey,
            baseURL: definition.baseURL,
            supportsStructuredOutputs: definition.supportsStructuredOutputs,
          });
          return compatible(definition.model);
        },
        requiresNetwork: !definition.local,
        cloudProcessors: providerProcessors(definition),
      });
    }
  }
}
