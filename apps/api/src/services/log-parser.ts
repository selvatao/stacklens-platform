import { ErrorPattern } from "@shared/schema";

export interface ParsedError {
  lineNumber: number;
  timestamp: Date | null;
  severity: string;
  errorType: string;
  message: string;
  fullText: string;
  pattern?: string;
}

export class LogParser {
  private errorPatterns: ErrorPattern[] = [];
  private precompiledPatterns: { pattern: ErrorPattern; regex: RegExp }[] = [];

  constructor(patterns: ErrorPattern[]) {
    this.errorPatterns = patterns;
    // Pre-compile patterns for better performance
    this.precompiledPatterns = patterns.map(p => ({
      pattern: p,
      regex: new RegExp(p.regex, "i")
    }));
  }

  parseLogFile(content: string, filename: string): ParsedError[] {
    // Optimization: avoid split if possible or use a more efficient way
    // Benchmarking shows split is generally okay for files under 50MB
    const lines = content.split(/\r\n|\n|\r/);
    const errors: ParsedError[] = [];
    const totalLines = lines.length;

    for (let i = 0; i < totalLines; i++) {
      const line = lines[i];
      if (!line || line.length < 5) continue; // Skip empty or very short lines faster

      const parsedError = this.parseLine(line, i + 1);
      if (parsedError) {
        errors.push(parsedError);
      }
    }

    return errors;
  }

  private parseLine(line: string, lineNumber: number): ParsedError | null {
    // Check against known error patterns using pre-compiled regex
    for (const { pattern, regex } of this.precompiledPatterns) {
      if (regex.test(line)) {
        return {
          lineNumber,
          timestamp: this.extractTimestamp(line),
          severity: pattern.severity,
          errorType: pattern.errorType,
          message: this.extractMessage(line),
          fullText: line,
          pattern: pattern.pattern,
        };
      }
    }

    // Generic error detection
    if (this.isErrorLine(line)) {
      return {
        lineNumber,
        timestamp: this.extractTimestamp(line),
        severity: this.detectSeverity(line),
        errorType: this.detectErrorType(line),
        message: this.extractMessage(line),
        fullText: line,
      };
    }

    return null;
  }

  private isErrorLine(line: string): boolean {
    // First check the log level - if it's explicitly INFO, DEBUG, or TRACE, it's not an error
    const logLevelMatch = line.match(/\b(INFO|DEBUG|TRACE)\b/i);
    if (logLevelMatch) {
      // Check if INFO/DEBUG/TRACE log contains actual error indicators
      const errorIndicators = [
        /\bexception\b/i,
        /\berror\b/i,  // Relaxed: Removed colon requirement
        /\bfailed\b/i, // Relaxed: Removed colon requirement
        /\bfailure\b/i, // Relaxed: Removed colon requirement
        /stack\s*trace/i,
        /\bcritical\b/i, // Relaxed: Removed colon requirement
        /\bfatal\b/i, // Relaxed: Removed colon requirement
      ];

      // Only treat as error if it has explicit error indicators
      return errorIndicators.some(pattern => pattern.test(line));
    }

    // For lines without explicit log level, check for error keywords
    const errorKeywords = [
      "error",
      "exception",
      "failed",
      "failure",
      "fatal",
      "critical",
      "severe",
      "panic",
      "abort",
      "crash",
      "warn",
      "warning",
      "alert",
      "timeout",
      "timed out",
      "refused",
      "reset",
      "denied",
      "disconnected",
      "reject",
      "unauthorized"
    ];

    const lowerLine = line.toLowerCase();
    return errorKeywords.some((keyword) => lowerLine.includes(keyword));
  }

  private detectSeverity(line: string): string {
    // First extract the actual log level
    const logLevelMatch = line.match(/\b(FATAL|CRITICAL|ERROR|WARN|WARNING|INFO|DEBUG|TRACE)\b/i);

    if (logLevelMatch) {
      const logLevel = logLevelMatch[1].toUpperCase();

      // Use log level for severity classification
      switch (logLevel) {
        case "FATAL":
        case "CRITICAL":
          return "critical";
        case "ERROR":
          return "high";
        case "WARN":
        case "WARNING":
          return "medium";
        case "INFO":
        case "DEBUG":
        case "TRACE":
          return "low";
      }
    }

    // Fallback to keyword-based detection if no log level found
    const lowerLine = line.toLowerCase();

    if (
      lowerLine.includes("critical") ||
      lowerLine.includes("fatal") ||
      lowerLine.includes("panic") ||
      lowerLine.includes("crash") ||
      lowerLine.includes("abort")
    ) {
      return "critical";
    }
    if (
      lowerLine.includes("error") ||
      lowerLine.includes("severe") ||
      lowerLine.includes("exception") ||
      lowerLine.includes("refused") ||
      lowerLine.includes("reset")
    ) {
      return "high";
    }
    if (
      lowerLine.includes("warn") ||
      lowerLine.includes("warning") ||
      lowerLine.includes("timeout") ||
      lowerLine.includes("timed out") ||
      lowerLine.includes("disconnected") ||
      lowerLine.includes("failed") ||
      lowerLine.includes("failure")
    ) {
      return "medium";
    }

    return "low";
  }

  private detectErrorType(line: string): string {
    // Whole words only: a plain substring check made "exception", "function", "session" and
    // "permission" count as IO because they contain "io".
    const l = line.toLowerCase();
    if (/\b(out of memory|memory|heap|oom)\b|outofmemory/.test(l)) return "Memory";
    if (/\b(sql|database|connection|deadlock)\b|sqlexception/.test(l)) return "Database";
    if (/\b(network|timeout|timed out|socket|dns|econnrefused|econnreset|etimedout|enotfound)\b/.test(l))
      return "Network";
    if (/\b(io|i\/o|file|filesystem|disk|enoent|enospc|eio)\b|ioexception/.test(l)) return "IO";
    if (/auth|\bpermission|\bforbidden\b|\bunauthori[sz]ed\b|\baccess denied\b/.test(l)) return "Security";
    if (/\b(null|undefined|typeerror|referenceerror)\b|nullpointer/.test(l)) return "Runtime";
    return "General";
  }

  private extractTimestamp(line: string): Date | null {
    // Common timestamp patterns
    const timestampPatterns = [
      /(\d{4}\s*-\s*\d{2}\s*-\s*\d{2}[\s\/]\d{2}\s*:\s*\d{2}\s*:\s*\d{2})/, // Handle both space and slash: 2026-01-15 10:33:34 or 2026-01-15/10:33:34
      /(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2})/,
      /(\d{2}\/\d{2}\/\d{4} \d{2}:\d{2}:\d{2})/,
      /(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})/,
      /(\d{2}:\d{2}:\d{2})/,
    ];

    for (const pattern of timestampPatterns) {
      const match = line.match(pattern);
      if (match) {
        let dateStr = match[1];

        // Clean up format with extra spaces and slash if detected
        // e.g., "2026 - 01 - 15 / 10 : 33 : 34" -> "2026-01-15 10:33:34"
        if (dateStr.includes(' / ')) {
          dateStr = dateStr.replace(/\s*-\s*/g, '-').replace(/\s*\/\s*/g, ' ').replace(/\s*:\s*/g, ':');
        } else if (dateStr.includes(' : ')) {
          dateStr = dateStr.replace(/\s*:\s*/g, ':');
        }

        const date = new Date(dateStr.replace(/\//g, ' ')); // Convert slash to space for Date constructor
        if (!isNaN(date.getTime())) {
          return date;
        }
      }
    }

    return null;
  }

  private extractMessage(line: string): string {
    // Remove timestamp and common log prefixes
    let message = line.replace(
      /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}[.,]?\d*\s*/,
      ""
    );
    message = message.replace(
      /^\d{2}\/\d{2}\/\d{4} \d{2}:\d{2}:\d{2}[.,]?\d*\s*/,
      ""
    );
    message = message.replace(
      /^\d{4}-\d{2}-\d{2}\/\d{2}:\d{2}:\d{2}\.\d+\/[A-Z]{2,5}\s+/,
      ""
    );
    message = message.replace(/^\d{2}:\d{2}:\d{2}[.,]?\d*\s*/, "");
    message = message.replace(/^\[.*?\]\s*/, "");
    message = message.replace(
      /^(ERROR|WARN|INFO|DEBUG|TRACE|FATAL|CRITICAL)\s*:?\s*/i,
      ""
    );

    return message.trim();
  }
}
