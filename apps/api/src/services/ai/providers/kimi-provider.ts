
import axios from 'axios';
import { AISuggestion, LLMProvider } from './types';
import { describeError, isHttpClientError } from '../../../utils/safe-log.js';

export class KimiProvider implements LLMProvider {
    name = 'NVIDIA NIM (Llama 3.1)';
    private apiKey: string;
    private invokeUrl = "https://integrate.api.nvidia.com/v1/chat/completions";

    constructor(apiKey: string) {
        this.apiKey = apiKey;
    }

    isConfigured(): boolean {
        return !!this.apiKey;
    }

    /**
     * Generate raw analytics analysis - returns unmodified JSON from AI
     * Used for realtime analytics where we need custom response format
     */
    async generateRawAnalysis(prompt: string): Promise<any> {
        if (!this.isConfigured()) {
            throw new Error('Kimi API key not configured');
        }

        try {
            const payload = {
                "model": "meta/llama-3.1-70b-instruct",
                "messages": [{ "role": "user", "content": prompt }],
                "max_tokens": 1024,  // Reduced from 16384 — analytics JSON only needs ~500 tokens
                "temperature": 0.3,  // Lower temp for faster, more deterministic output
                "top_p": 1.00,
                "stream": false
                // Removed thinking:true — it causes 180s+ chain-of-thought reasoning
            };

            const headers = {
                "Authorization": `Bearer ${this.apiKey}`,
                "Accept": "application/json",
                "Content-Type": "application/json"
            };

            console.log('🚀 Sending request to NVIDIA NIM...');
            const response = await axios.post(this.invokeUrl, payload, {
                headers,
                timeout: 15000 // 15s timeout — fail fast so fallback analysis shows quickly
            });

            const content = response.data?.choices?.[0]?.message?.content;

            if (!content) {
                throw new Error('Empty response from NVIDIA NIM');
            }

            // Parse the JSON response from the LLM
            try {
                // Find JSON block if it's wrapped in markdown
                const jsonMatch = content.match(/```json\n([\s\S]*?)\n```/) ||
                    content.match(/```\n([\s\S]*?)\n```/) ||
                    [null, content];

                const jsonStr = jsonMatch[1] || content;
                const parsed = JSON.parse(jsonStr.trim());

                console.log('✅ Parsed raw analysis from Kimi 2.5');
                return parsed; // Return as-is without transformation
            } catch (parseError) {
                console.warn('Failed to parse Kimi response as JSON:', parseError);
                console.log('Raw content:', content.substring(0, 500));
                throw new Error('Failed to parse AI response as JSON');
            }
        } catch (error) {
            console.error('Kimi 2.5 raw analysis error:', describeError(error));
            // Rethrow without the request, whose headers hold the API key.
            throw toSafeError(error);
        }
    }

    async generateSuggestion(prompt: string): Promise<AISuggestion> {
        if (!this.isConfigured()) {
            throw new Error('Kimi API key not configured');
        }

        try {
            const payload = {
                "model": "meta/llama-3.1-70b-instruct",
                "messages": [{ "role": "user", "content": prompt }],
                "max_tokens": 1024,
                "temperature": 0.3,
                "top_p": 1.00,
                "stream": false
                // Removed thinking:true — it causes 180s+ chain-of-thought reasoning
            };

            const headers = {
                "Authorization": `Bearer ${this.apiKey}`,
                "Accept": "application/json",
                "Content-Type": "application/json"
            };

            console.log('🚀 Sending request to NVIDIA NIM...');
            const response = await axios.post(this.invokeUrl, payload, {
                headers,
                timeout: 15000
            });

            const content = response.data?.choices?.[0]?.message?.content;

            if (!content) {
                throw new Error('Empty response from NVIDIA NIM');
            }

            // Parse the JSON response from the LLM
            try {
                // Find JSON block if it's wrapped in markdown
                const jsonMatch = content.match(/```json\n([\s\S]*?)\n```/) ||
                    content.match(/```\n([\s\S]*?)\n```/) ||
                    [null, content];

                const jsonStr = jsonMatch[1] || content;
                const parsed = JSON.parse(jsonStr.trim());

                return {
                    rootCause: parsed.rootCause || "Analysis completed",
                    resolutionSteps: Array.isArray(parsed.resolutionSteps) ? parsed.resolutionSteps : ["Review code"],
                    codeExample: parsed.codeExample,
                    preventionMeasures: Array.isArray(parsed.preventionMeasures) ? parsed.preventionMeasures : ["Monitor system"],
                    confidence: parsed.confidence || 0.9
                };
            } catch (parseError) {
                console.warn('Failed to parse Kimi response as JSON:', parseError);
                return {
                    rootCause: "AI analysis completed but format was invalid",
                    resolutionSteps: [content.substring(0, 200) + "..."],
                    codeExample: undefined,
                    preventionMeasures: ["Manual review required"],
                    confidence: 0.5
                };
            }

        } catch (error) {
            console.error('Kimi 2.5 generation error:', describeError(error));
            // Rethrow without the request, whose headers hold the API key.
            throw toSafeError(error);
        }
    }
}

function toSafeError(error: unknown): unknown {
    // Only HTTP client errors carry the request; anything else is safe to rethrow as it is.
    if (!isHttpClientError(error)) return error;
    const info = describeError(error);
    if (typeof info !== "object" || info === null) return new Error(String(info));
    const status = (info as any).status ? ` (HTTP ${(info as any).status})` : "";
    const detail = (info as any).detail ? `: ${(info as any).detail}` : "";
    const err = new Error(`NVIDIA NIM request failed${status}${detail}`.slice(0, 600));
    (err as any).status = (info as any).status;
    return err;
}
