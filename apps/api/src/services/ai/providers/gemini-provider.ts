import { GoogleGenerativeAI } from "@google/generative-ai";
import { LLMProvider, AISuggestion } from "./types";

export class GeminiProvider implements LLMProvider {
    name = "gemini";
    private client: GoogleGenerativeAI | null = null;
    private model: any = null;
    /** A second model to try when the main one is overloaded (Google's free models often are). */
    private fallback: any = null;
    private fallbackName = "";

    constructor(apiKey: string) {
        if (apiKey) {
            this.client = new GoogleGenerativeAI(apiKey);
            const main = process.env.GEMINI_MODEL || "gemini-flash-lite-latest";
            const make = (model: string) =>
                this.client!.getGenerativeModel(
                    {
                        model,
                        // Ask for JSON directly so the answer never has to be dug out of prose or code fences.
                        generationConfig: { responseMimeType: "application/json", maxOutputTokens: 4096 },
                    },
                    { timeout: Number(process.env.AI_TIMEOUT_MS || 25000) },
                );
            this.model = make(main);
            // Set GEMINI_FALLBACK_MODEL to "off" to turn the fallback off.
            const second = process.env.GEMINI_FALLBACK_MODEL ?? "gemini-flash-latest";
            if (second && second !== "off" && second !== main) {
                this.fallback = make(second);
                this.fallbackName = second;
            }
        }
    }

    /** Calls the main model; if it is only overloaded (503/429), tries the fallback model once. */
    private async generate(prompt: string): Promise<any> {
        try {
            return await this.model.generateContent(prompt);
        } catch (error: any) {
            const busy = /\b(503|429)\b|high demand|overloaded|unavailable|resource.?exhausted/i.test(
                `${error?.status ?? ""} ${error?.message ?? ""}`,
            );
            if (!busy || !this.fallback) throw error;
            console.warn(`⏳ Gemini main model is busy; trying ${this.fallbackName}`);
            return this.fallback.generateContent(prompt);
        }
    }

    isConfigured(): boolean {
        return !!this.client;
    }

    async generateRawAnalysis(prompt: string): Promise<any> {
        if (!this.client || !this.model) {
            throw new Error("Gemini provider not configured");
        }

        try {
            const result = await this.generate(prompt);
            const response = await result.response;
            const text = response.text();

            // Parse and return raw JSON
            const jsonMatch = text.match(/```json\n([\s\S]*?)\n```/) ||
                text.match(/```\n([\s\S]*?)\n```/) ||
                text.match(/\{[\s\S]*\}/) ||
                [null, text];

            const jsonStr = jsonMatch[1] || jsonMatch[0] || text;
            return JSON.parse(jsonStr.trim());
        } catch (error) {
            console.error("Gemini raw analysis failed:", error);
            throw error;
        }
    }

    async generateSuggestion(prompt: string): Promise<AISuggestion> {
        if (!this.client || !this.model) {
            throw new Error("Gemini provider not configured");
        }

        try {
            const result = await this.generate(prompt);
            const response = await result.response;
            const text = response.text();
            return this.parseResponse(text);
        } catch (error) {
            console.error("Gemini generation failed:", error);
            throw error;
        }
    }

    private parseResponse(text: string): AISuggestion {
        try {
            // Try to find JSON block
            const jsonMatch = text.match(/\{[\s\S]*\}/);
            if (jsonMatch) {
                return JSON.parse(jsonMatch[0]);
            }
            throw new Error("No JSON found in response");
        } catch (error) {
            // Fallback if parsing fails
            console.warn("Failed to parse Gemini response as JSON:", error);
            return {
                rootCause: "Could not parse AI response",
                resolutionSteps: [],
                preventionMeasures: [],
                confidence: 0
            };
        }
    }
}
