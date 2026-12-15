// Imported first in index.ts so every log line, including ones written while modules load, is filtered.
import { installSafeConsole } from "./safe-log.js";

installSafeConsole();
