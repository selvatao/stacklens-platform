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

  constructor(patterns: ErrorPattern[]) {
    this.errorPatterns = patterns;
  }

  parseLogFile(content: string, filename: string): ParsedError[] {
    const lines = content.split("\n");
    const errors: ParsedError[] = [];

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i].trim();
      if (!line) continue;

      const parsedError = this.parseLine(line, i + 1);
      if (parsedError) {
        errors.push(parsedError);
      }
    }

    return errors;
  }

  private parseLine(line: string, lineNumber: number): ParsedError | null {
    // Check against known error patterns
    for (const pattern of this.errorPatterns) {
      const regex = new RegExp(pattern.regex, "i");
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
        /\berror\s*:/i,
        /\bfailed\s*:/i,
        /\bfailure\s*:/i,
        /stack\s*trace/i,
        /\bcritical\s*:/i,
        /\bfatal\s*:/i,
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
      lowerLine.includes("panic")
    ) {
      return "critical";
    }
    if (
      lowerLine.includes("error") ||
      lowerLine.includes("severe") ||
      lowerLine.includes("exception")
    ) {
      return "high";
    }
    if (lowerLine.includes("warn") || lowerLine.includes("warning")) {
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
      /(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2})/,
      /(\d{2}\/\d{2}\/\d{4} \d{2}:\d{2}:\d{2})/,
      /(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})/,
      /(\d{2}:\d{2}:\d{2})/,
    ];

    for (const pattern of timestampPatterns) {
      const match = line.match(pattern);
      if (match) {
        const dateStr = match[1];
        const date = new Date(dateStr);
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
    message = message.replace(/^\d{2}:\d{2}:\d{2}[.,]?\d*\s*/, "");
    message = message.replace(/^\[.*?\]\s*/, "");
    message = message.replace(
      /^(ERROR|WARN|INFO|DEBUG|TRACE|FATAL|CRITICAL)\s*:?\s*/i,
      ""
    );

    return message.trim();
  }
}
