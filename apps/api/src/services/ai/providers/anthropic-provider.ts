import Anthropic from "@anthropic-ai/sdk";
import { LLMProvider, AISuggestion } from "./types";

// Override with ANTHROPIC_MODEL, e.g. claude-haiku-5-5 for lower cost on busy installs.
const DEFAULT_MODEL = "claude-opus-5-5";

export class AnthropicProvider implements LLMProvider {
    name = "anthropic";
    private client: Anthropic | null = null;

    constructor(apiKey: string) {
        if (apiKey) {
            this.client = new Anthropic({ apiKey, timeout: Number(process.env.AI_TIMEOUT_MS || 25000), maxRetries: 1 });
        }
    }

    isConfigured(): boolean {
        return !!this.client;
    }

    async generateSuggestion(prompt: string): Promise<AISuggestion> {
        if (!this.client) {
            throw new Error("Anthropic provider not configured");
        }

        try {
            const message = await this.client.messages.create({
                // Room for the full JSON answer; 1024 could cut it off mid-way, which made it unreadable.
                max_tokens: 4096,
                messages: [{ role: "user", content: prompt }],
                model: process.env.ANTHROPIC_MODEL || DEFAULT_MODEL,
            });

            const textBlock = message.content.find((block) => block.type === "text");
            if (!textBlock || textBlock.type !== "text") {
                throw new Error("Unexpected response type from Anthropic");
            }

            return this.parseResponse(textBlock.text);
        } catch (error) {
            console.error("Anthropic generation failed:", error);
            throw error;
        }
    }

    /** Any JSON object the prompt asks for (used for incident summaries). */
    async generateRawAnalysis(prompt: string): Promise<any> {
        if (!this.client) {
            throw new Error("Anthropic provider not configured");
        }
        const message = await this.client.messages.create({
            max_tokens: 4096,
            messages: [{ role: "user", content: prompt }],
            model: process.env.ANTHROPIC_MODEL || DEFAULT_MODEL,
        });
        const textBlock = message.content.find((block) => block.type === "text");
        if (!textBlock || textBlock.type !== "text") {
            throw new Error("Unexpected response type from Anthropic");
        }
        const jsonMatch = textBlock.text.match(/\{[\s\S]*\}/);
        if (!jsonMatch) throw new Error("No JSON found in Anthropic response");
        return JSON.parse(jsonMatch[0]);
    }

    private parseResponse(text: string): AISuggestion {
        try {
            const jsonMatch = text.match(/\{[\s\S]*\}/);
            if (jsonMatch) {
                return JSON.parse(jsonMatch[0]);
            }
            throw new Error("No JSON found in response");
        } catch (error) {
            console.warn("Failed to parse Anthropic response as JSON:", error);
            return {
                rootCause: "Could not parse AI response",
                resolutionSteps: [],
                preventionMeasures: [],
                confidence: 0
            };
        }
    }
}
