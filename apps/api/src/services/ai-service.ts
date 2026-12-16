import { AISuggestion, LLMProvider } from "./ai/providers/types";
import { GeminiProvider } from "./ai/providers/gemini-provider";
import { OpenAIProvider } from "./ai/providers/openai-provider";
import { AnthropicProvider } from "./ai/providers/anthropic-provider";
import { OpenRouterProvider } from "./ai/providers/openrouter-provider";
import { GroqProvider } from "./ai/providers/groq-provider";
import { GrokProvider } from "./ai/providers/grok-provider";
import { DeepSeekProvider } from "./ai/providers/deepseek-provider";
import { TogetherProvider } from "./ai/providers/together-provider";
import { PerplexityProvider } from "./ai/providers/perplexity-provider";
import { MistralProvider } from "./ai/providers/mistral-provider";
import { CohereProvider } from "./ai/providers/cohere-provider";
import { KimiProvider } from "./ai/providers/kimi-provider";
import { credentialService } from "./credential-service";

/** How long one provider may take to answer before the next one is tried. */
const AI_TIMEOUT_MS = Number(process.env.AI_TIMEOUT_MS || 25000);

function withTimeout<T>(work: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
  });
  return Promise.race([work, timeout]).finally(() => clearTimeout(timer));
}

const AI_RETRY_DELAY_MS = Number(process.env.AI_RETRY_DELAY_MS || 2000);

/** Overloaded or rate-limited for a moment, rather than misconfigured. */
export function isTransientAIError(err: unknown): boolean {
  const e = err as { status?: number; message?: string } | undefined;
  if (e?.status === 429 || e?.status === 503 || e?.status === 529) return true;
  return /\b(429|503|529)\b|high demand|overloaded|temporarily unavailable|try again later/i.test(e?.message ?? "");
}

/** One provider call with the time limit, and one short retry when the provider is only busy. */
async function callProvider<T>(name: string, call: () => Promise<T>): Promise<T> {
  const attempt = () => withTimeout(call(), AI_TIMEOUT_MS, `${name} did not answer within ${AI_TIMEOUT_MS / 1000}s`);
  try {
    return await attempt();
  } catch (first) {
    // Free tiers often answer "overloaded, try again" for a few seconds; one short retry usually works.
    if (!isTransientAIError(first)) throw first;
    console.warn(`⏳ ${name} is busy; retrying once in ${AI_RETRY_DELAY_MS / 1000}s`);
    await new Promise((r) => setTimeout(r, AI_RETRY_DELAY_MS));
    return attempt();
  }
}

/** True when a provider's answer has a real root cause and steps (not a parse-failure placeholder). */
export function isUsableSuggestion(s: Partial<AISuggestion> | null | undefined): boolean {
  if (!s || typeof s.rootCause !== "string") return false;
  const root = s.rootCause.trim();
  if (!root || /^could not parse ai response/i.test(root)) return false;
  return Array.isArray(s.resolutionSteps) && s.resolutionSteps.some((step) => typeof step === "string" && step.trim());
}

export class AIService {
  private providers: LLMProvider[] = [];
  private initialized: boolean = false;

  constructor() {
    // Initialization is async, will be called on first use
  }

  private async initializeProviders() {
    if (this.initialized) return;

    try {
      // Try to load credentials from database first (with priority ordering)
      const credentials = await this.loadCredentialsFromDatabase();

      if (credentials.length > 0) {
        console.log(`🔐 Loading ${credentials.length} AI credentials from database (by priority)...`);
        await this.initializeFromDatabase(credentials);
      } else {
        console.log('⚠️  No database credentials found, falling back to environment variables...');
        this.initializeFromEnvironment();
      }

      this.initialized = true;
      console.log(`🤖 AI Service initialized with ${this.providers.length} providers: ${this.providers.map(p => p.name).join(", ")}`);
    } catch (error) {
      console.error('❌ Error initializing AI providers from database, using environment fallback:', error);
      this.initializeFromEnvironment();
      this.initialized = true;
    }
  }

  private async loadCredentialsFromDatabase() {
    try {
      // Load all global active credentials sorted by priority
      // Use a short timeout so local dev (no EC2 access) fails fast instead of waiting 30s
      const timeoutPromise = new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error('DB credentials timeout (3s)')), 3000)
      );
      const credentials = await Promise.race([
        credentialService.listCredentialsByPriority(),
        timeoutPromise
      ]);
      return (credentials as any[]).filter((c: any) => c.isActive);
    } catch (error) {
      console.error('Error loading credentials from database:', error instanceof Error ? error.message : error);
      return [];
    }
  }

  private async initializeFromDatabase(credentials: any[]) {
    // Group credentials by provider, maintaining priority order
    const providerMap = new Map<string, any>();

    for (const cred of credentials) {
      if (!cred?.apiKey) continue;

      // For each provider, keep only the highest priority (lowest number)
      const provider = cred.provider.toLowerCase();
      if (!providerMap.has(provider) || (cred.priority < (providerMap.get(provider)?.priority || 999))) {
        providerMap.set(provider, cred);
      }
    }

    // Initialize providers based on credentials
    for (const [providerName, cred] of Array.from(providerMap.entries())) {
      try {
        switch (providerName.toLowerCase()) {
          case 'gemini':
          case 'google':
            this.providers.push(new GeminiProvider(cred.apiKey));
            console.log(`  ✅ ${cred.name} (Gemini) - Priority: ${cred.priority}`);
            break;
          case 'openai':
            this.providers.push(new OpenAIProvider(cred.apiKey));
            console.log(`  ✅ ${cred.name} (OpenAI) - Priority: ${cred.priority}`);
            break;
          case 'anthropic':
            this.providers.push(new AnthropicProvider(cred.apiKey));
            console.log(`  ✅ ${cred.name} (Anthropic) - Priority: ${cred.priority}`);
            break;
          case 'openrouter':
            this.providers.push(new OpenRouterProvider(cred.apiKey));
            console.log(`  ✅ ${cred.name} (OpenRouter) - Priority: ${cred.priority}`);
            break;
          case 'groq':
            this.providers.push(new GroqProvider(cred.apiKey));
            console.log(`  ✅ ${cred.name} (Groq) - Priority: ${cred.priority}`);
            break;
          case 'grok':
            this.providers.push(new GrokProvider(cred.apiKey));
            console.log(`  ✅ ${cred.name} (Grok) - Priority: ${cred.priority}`);
            break;
          case 'deepseek':
            this.providers.push(new DeepSeekProvider(cred.apiKey));
            console.log(`  ✅ ${cred.name} (DeepSeek) - Priority: ${cred.priority}`);
            break;
          case 'together':
            this.providers.push(new TogetherProvider(cred.apiKey));
            console.log(`  ✅ ${cred.name} (Together) - Priority: ${cred.priority}`);
            break;
          case 'perplexity':
            this.providers.push(new PerplexityProvider(cred.apiKey));
            console.log(`  ✅ ${cred.name} (Perplexity) - Priority: ${cred.priority}`);
            break;
          case 'mistral':
            this.providers.push(new MistralProvider(cred.apiKey));
            console.log(`  ✅ ${cred.name} (Mistral) - Priority: ${cred.priority}`);
            break;
          case 'cohere':
            this.providers.push(new CohereProvider(cred.apiKey));
            console.log(`  ✅ ${cred.name} (Cohere) - Priority: ${cred.priority}`);
            break;
          case 'kimi':
            this.providers.push(new KimiProvider(cred.apiKey));
            console.log(`  ✅ ${cred.name} (Kimi 2.5) - Priority: ${cred.priority}`);
            break;
        }
      } catch (error) {
        console.warn(`⚠️ Failed to initialize ${providerName} from database:`, error);
      }
    }
  }

  private initializeFromEnvironment() {
    // Initialize providers in priority order from environment variables
    // 1. Gemini (Primary)
    if (process.env.GOOGLE_API_KEY || process.env.GEMINI_API_KEY) {
      this.providers.push(new GeminiProvider(process.env.GOOGLE_API_KEY || process.env.GEMINI_API_KEY || ""));
    }

    // 2. OpenAI (Secondary)
    if (process.env.OPENAI_API_KEY) {
      this.providers.push(new OpenAIProvider(process.env.OPENAI_API_KEY));
    }

    // 3. Anthropic (Tertiary)
    if (process.env.ANTHROPIC_API_KEY) {
      this.providers.push(new AnthropicProvider(process.env.ANTHROPIC_API_KEY));
    }

    // 3.5. NVIDIA NIM (fallback). Only when a key is configured; keys never belong in source code.
    if (process.env.NVIDIA_API_KEY) {
      this.providers.push(new KimiProvider(process.env.NVIDIA_API_KEY));
    }

    // 4. OpenRouter (Quaternary)
    if (process.env.OPENROUTER_API_KEY) {
      this.providers.push(new OpenRouterProvider(process.env.OPENROUTER_API_KEY));
    }

    // 5. Groq (Quinary)
    if (process.env.GROQ_API_KEY) {
      this.providers.push(new GroqProvider(process.env.GROQ_API_KEY));
    }

    // 6. Grok/xAI (Senary)
    if (process.env.GROK_API_KEY) {
      this.providers.push(new GrokProvider(process.env.GROK_API_KEY));
    }

    // 7. DeepSeek AI
    if (process.env.DEEPSEEK_API_KEY) {
      this.providers.push(new DeepSeekProvider(process.env.DEEPSEEK_API_KEY));
    }

    // 8. Together AI
    if (process.env.TOGETHER_API_KEY) {
      this.providers.push(new TogetherProvider(process.env.TOGETHER_API_KEY));
    }

    // 9. Perplexity AI
    if (process.env.PERPLEXITY_API_KEY) {
      this.providers.push(new PerplexityProvider(process.env.PERPLEXITY_API_KEY));
    }

    // 10. Mistral AI
    if (process.env.MISTRAL_API_KEY) {
      this.providers.push(new MistralProvider(process.env.MISTRAL_API_KEY));
    }

    // 11. Cohere AI
    if (process.env.COHERE_API_KEY) {
      this.providers.push(new CohereProvider(process.env.COHERE_API_KEY));
    }
  }


  async generateErrorSuggestion(
    error: {
      message: string,
      errorType: string,
      severity: string,
      fullText?: string,
      stackTrace?: string,
      context?: string,
      logContext?: string
    }
  ): Promise<AISuggestion> {
    return this.generateSuggestion(error.message, error.errorType, error.severity, {
      fullText: error.fullText,
      stackTrace: error.stackTrace,
      context: error.context,
      logContext: error.logContext,
    });
  }

  async generateSuggestion(
    errorText: string,
    errorType: string,
    severity: string,
    additionalContext?: {
      fullText?: string,
      stackTrace?: string,
      context?: string,
      logContext?: string
    }
  ): Promise<AISuggestion> {
    // Ensure providers are initialized
    await this.initializeProviders();

    if (this.providers.length === 0) {
      throw new Error('No AI providers configured');
    }

    const prompt = this.buildPrompt(errorText, errorType, severity, additionalContext);

    for (const provider of this.providers) {
      try {
        console.log(`🤖 Attempting generation with ${provider.name}...`);
        const suggestion = await callProvider(provider.name, () => provider.generateSuggestion(prompt));
        // An answer we could not read is a failure, not a suggestion: try the next provider instead.
        if (!isUsableSuggestion(suggestion)) {
          throw new Error(`${provider.name} returned an answer that could not be read`);
        }
        console.log(`✅ ${provider.name} generated suggestion successfully`);
        return { ...suggestion, provider: provider.name };
      } catch (error) {
        console.warn(`⚠️ ${provider.name} failed:`, error instanceof Error ? error.message : error);
        // Continue to next provider
      }
    }

    throw new Error('All AI providers failed to generate a suggestion');
  }

  /**
   * Sends a prompt that asks for a JSON object and returns the parsed object, trying each provider that
   * supports free-form JSON answers in turn. Throws when none answers with an object.
   */
  async generateJSON(prompt: string): Promise<{ data: Record<string, any>; provider: string }> {
    await this.initializeProviders();
    const capable = this.providers.filter((p) => typeof p.generateRawAnalysis === "function");
    if (capable.length === 0) throw new Error("No AI provider that returns JSON is configured");
    let last = "";
    for (const provider of capable) {
      try {
        const data = await callProvider(provider.name, () => provider.generateRawAnalysis!(prompt));
        if (data && typeof data === "object" && !Array.isArray(data)) return { data, provider: provider.name };
        throw new Error(`${provider.name} did not return a JSON object`);
      } catch (error) {
        last = error instanceof Error ? error.message : String(error);
        console.warn(`⚠️ ${provider.name} failed:`, last);
      }
    }
    // Keep the last reason (e.g. "503 … high demand") so callers can tell "busy" from "broken".
    throw new Error(`All AI providers failed to answer: ${last}`);
  }

  private buildPrompt(
    errorText: string,
    errorType: string,
    severity: string,
    additionalContext?: {
      fullText?: string,
      stackTrace?: string,
      context?: string,
      logContext?: string
    }
  ): string {
    let prompt = `As an expert software engineer, analyze this ${severity} ${errorType} error and provide a structured solution:

Error Message: ${errorText}`;

    const contextualText = [
      errorText,
      additionalContext?.fullText || "",
      additionalContext?.stackTrace || "",
      additionalContext?.context || "",
      additionalContext?.logContext || "",
    ]
      .join(" ")
      .toLowerCase();

    const detectedContext: string[] = [];
    if (/simphony|microssimphony|pos-orderpoint|pos error/.test(contextualText)) {
      detectedContext.push("POS / Oracle Simphony");
    }
    if (/webservice\.log|tomcat7/.test(contextualText)) {
      detectedContext.push("webservice.log / Tomcat");
    }
    if (/403|401|authentication|unauthorized|forbidden/.test(contextualText)) {
      detectedContext.push("auth / access-control");
    }
    if (/404|not found/.test(contextualText)) {
      detectedContext.push("resource lookup / endpoint routing");
    }
    if (/kioskstatuschangemonitor|kiosk/.test(contextualText)) {
      detectedContext.push("kiosk device management");
    }
    if (/openport|printer=|receipt printer|native openport/.test(contextualText)) {
      detectedContext.push("hardware / receipt printer port");
    }
    if (/payterminal|vx820|payment terminal|device not initialized/.test(contextualText)) {
      detectedContext.push("hardware / payment terminal");
    }
    if (/scanner=disconnected|barcode scanner/.test(contextualText)) {
      detectedContext.push("hardware / barcode scanner");
    }
    if (/orderreadyhelper|orb|order ready/.test(contextualText)) {
      detectedContext.push("Order Ready Board / ORB integration");
    }

    // Cloud and container signals (Lambda, ECS/Docker, AWS APIs).
    if (/task timed out after|lambda.*timed out/.test(contextualText)) {
      detectedContext.push("AWS Lambda timeout (function ran past its configured timeout)");
    }
    if (/runtime exited with error: signal: killed|oomkilled|out of memory|outofmemory|javascript heap out of memory|exit code 137|memory size: .* max memory used/.test(contextualText)) {
      detectedContext.push("process killed for running out of memory (Lambda memory limit or container OOM kill)");
    }
    if (/essential container in task exited|ecs task|task stopped/.test(contextualText)) {
      detectedContext.push("Amazon ECS task stopped");
    }
    if (/throttlingexception|rate exceeded|too many requests|toomanyrequestsexception|429/.test(contextualText)) {
      detectedContext.push("throttling / rate limit");
    }
    if (/accessdenied|not authorized to perform|unrecognizedclientexception|expiredtoken/.test(contextualText)) {
      detectedContext.push("AWS IAM permissions or credentials");
    }
    if (/econnrefused|etimedout|econnreset|enotfound|getaddrinfo|socket hang up/.test(contextualText)) {
      detectedContext.push("network connection to a dependency failed");
    }
    if (/enospc|no space left on device|disk (is )?full|inode/.test(contextualText)) {
      detectedContext.push("disk full (space or inodes)");
    }

    if (detectedContext.length > 0) {
      prompt += `\n\nDetected Context: ${detectedContext.join(", ")}. Base the answer on the observed log signals above, not on a generic template.`;
    }

    if (additionalContext?.fullText) {
      prompt += `\n\nFull Log Entry:\n${additionalContext.fullText}`;
    }

    if (additionalContext?.logContext) {
      prompt += `\n\n${additionalContext.logContext}\nUse the service, the source and the earlier log lines to explain what led to this error; quote the earlier line that matters most, if any.`;
    }

    if (additionalContext?.stackTrace) {
      prompt += `\n\nStack Trace:\n${additionalContext.stackTrace}`;
    }

    if (additionalContext?.context) {
      prompt += `\n\nRAG Training Context (reference only — the actual log message above takes priority):\n${additionalContext.context}`;
    }

    prompt += `\n\nIMPORTANT: Analyze the actual error message and Full Log Entry above first. If the message clearly shows a successful outcome (e.g. "status: OK", "HTTP 200", "OK response"), your rootCause must reflect that this may not be an error condition, not diagnose a failure based on training context alone.

SAFETY RULES for resolutionSteps and codeExample (people may copy them into production systems):
- Start with read-only checks (inspect, list, measure) before any change.
- Never recommend, as a routine step, commands that permanently delete data: removing Docker volumes (\`docker system prune --volumes\`, \`docker volume rm\`), \`rm -rf\` on data or broad paths, dropping or truncating database tables, deleting cloud resources, buckets or backups, force-pushing or hard-resetting git.
- Prefer the narrowest fix: clear one named cache or temp folder, rotate one log, restart one service.
- If a destructive step is truly the only option, put it last, start that step with "WARNING:", say exactly what will be lost, and say to take a backup first.
- Do not invent file paths, container names or resource names that are not in the log; use placeholders like <container> instead.

Please provide a response in the following JSON format:
{
  "rootCause": "Specific explanation of what caused this exact error instance",
  "howCaused": "Definition of what this error type means in general — explain what this error indicates about the system, component, or service, and the common scenarios that lead to it",
  "resolutionSteps": ["Step 1", "Step 2", "Step 3", "..."],
  "codeExample": "Relevant code, config, or shell commands. If a reference code example is provided in the RAG Training Context above, use or adapt it. Otherwise provide a relevant example.",
  "preventionMeasures": ["Prevention step 1", "Prevention step 2", "..."],
  "confidence": <float 0.0–1.0 reflecting your genuine certainty about this specific analysis: 0.9+ for a clear unambiguous pattern match, 0.7–0.89 if fairly certain, 0.5–0.69 if partially clear, below 0.5 if the cause is ambiguous or you are guessing>
}

Focus on practical, actionable solutions that a developer can implement immediately.`;

    return prompt;
  }

  async analyzeLogBatch(errors: any[]): Promise<any> {
    try {
      const analysis = {
        totalErrors: errors.length,
        errorsByType: {} as Record<string, number>,
        errorsBySeverity: {} as Record<string, number>,
        suggestions: [] as any[],
        commonPatterns: [] as string[],
        recommendation: 'Review errors by severity and apply suggested fixes',
      };

      // Count errors by type and severity
      for (const error of errors) {
        analysis.errorsByType[error.errorType] = (analysis.errorsByType[error.errorType] || 0) + 1;
        analysis.errorsBySeverity[error.severity] = (analysis.errorsBySeverity[error.severity] || 0) + 1;
      }

      // Generate suggestions for the first few critical errors
      const criticalErrors = errors.filter(e => e.severity === 'critical').slice(0, 3);
      for (const error of criticalErrors) {
        try {
          const suggestion = await this.generateSuggestion(error.message, error.errorType, error.severity);
          analysis.suggestions.push({
            errorId: error.id,
            errorMessage: error.message.substring(0, 100) + '...',
            suggestion
          });
        } catch (err) {
          console.warn('Failed to generate suggestion for error:', error.id);
        }
      }

      // Extract common patterns
      const messageWords = errors.flatMap(e => e.message.toLowerCase().split(/\s+/));
      const wordCounts = messageWords.reduce((acc, word) => {
        if (word.length > 3) {
          acc[word] = (acc[word] || 0) + 1;
        }
        return acc;
      }, {} as Record<string, number>);

      analysis.commonPatterns = Object.entries(wordCounts)
        .filter(([_, count]) => (count as number) > 1)
        .sort(([_, a], [__, b]) => (b as number) - (a as number))
        .slice(0, 5)
        .map(([word]) => word);

      return analysis;
    } catch (error) {
      console.error('Batch analysis error:', error);
      return {
        totalErrors: errors.length,
        errorsByType: {},
        errorsBySeverity: {},
        suggestions: [],
        commonPatterns: [],
        recommendation: 'Unable to complete batch analysis. Review errors manually.',
      };
    }
  }

  /**
   * Generate analytics insights for realtime monitoring
   * Iterates through ALL providers in priority order (like generateSuggestion)
   * Returns raw response from AI with metadata (response time, provider used)
   */
  async generateAnalyticsInsight(prompt: string): Promise<{
    analysis: any;
    responseTimeMs: number;
    provider: string;
  } | null> {
    // Ensure providers are initialized
    await this.initializeProviders();

    if (this.providers.length === 0) {
      console.log('⚠️ No AI providers configured for analytics');
      return null;
    }

    console.log(`🔄 [Analytics] Trying ${this.providers.length} providers in priority order: ${this.providers.map(p => p.name).join(' → ')}`);

    // Try each provider in priority order (like generateSuggestion does)
    for (const provider of this.providers) {
      try {
        console.log(`🤖 [Analytics] Attempting generation with ${provider.name}...`);
        const startTime = Date.now();

        // Use raw analysis method if available (for custom JSON format)
        // Otherwise fallback to generateSuggestion
        let result: any;
        if (provider.generateRawAnalysis) {
          console.log('📊 [Analytics] Using generateRawAnalysis for custom format...');
          result = await provider.generateRawAnalysis(prompt);
        } else {
          console.log('⚠️ [Analytics] No generateRawAnalysis, using generateSuggestion...');
          result = await provider.generateSuggestion(prompt);
        }

        const responseTimeMs = Date.now() - startTime;
        console.log(`✅ [Analytics] ${provider.name} generated analytics insight in ${responseTimeMs}ms`);
        console.log('📊 [Analytics] AI Response:', JSON.stringify(result, null, 2));

        // Return analysis with metadata on first success
        return {
          analysis: result,
          responseTimeMs,
          provider: provider.name
        };
      } catch (error) {
        console.error(`❌ [Analytics] ${provider.name} failed:`, error);
        // Continue to next provider
      }
    }

    // Only return null after ALL providers have failed
    console.error('❌ [Analytics] All AI providers failed. Returning null for fallback handling.');
    return null;
  }
}

// Export a singleton instance
export const aiService = new AIService();

