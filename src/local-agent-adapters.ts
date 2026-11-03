import type { LocalAgentProvider } from "./local-agent-profiles.js";
import {
  AcpLocalAgentDriver,
  resolveAcpCommand,
  resolveAcpModelConfigUpdate,
  resolveAcpThinkingConfigUpdate,
} from "./local-agent-acp.js";
import {
  ClaudeLocalAgentDriver,
  claudeCommandEnvironment,
  type ClaudeQueryFactory,
} from "./local-agent-claude.js";
import { CodexLocalAgentDriver } from "./local-agent-codex.js";
import { CodexMobileAgentDriver } from "./local-agent-codex-mobile.js";
import {
  OpencodeLocalAgentDriver,
  extractOpenCodeFinalResponse,
  type OpencodeFactory,
} from "./local-agent-opencode.js";
import {
  PiLocalAgentDriver,
  extractPiFinalResponse,
  extractPiProviderError,
  type PiSessionFactory,
} from "./local-agent-pi.js";
import type { LocalAgentDriver } from "./local-agent-runtime.js";

export type LocalAgentAdapter = LocalAgentDriver;

export interface LocalAgentDriverOptions {
  env?: NodeJS.ProcessEnv;
  claudeQueryFactory?: ClaudeQueryFactory;
  opencodeFactory?: OpencodeFactory;
  piSessionFactory?: PiSessionFactory;
}

export function createLocalAgentDrivers(
  options: LocalAgentDriverOptions = {},
): LocalAgentDriver[] {
  return [
    createCodexDriver(options.env),
    new ClaudeLocalAgentDriver(options.claudeQueryFactory, options.env),
    new OpencodeLocalAgentDriver(options.opencodeFactory),
    new PiLocalAgentDriver(options.piSessionFactory),
    new AcpLocalAgentDriver("cursor", options.env),
    new AcpLocalAgentDriver("copilot", options.env),
  ];
}

export function createLocalAgentAdapter(
  provider: LocalAgentProvider,
  options: LocalAgentDriverOptions = {},
): LocalAgentDriver {
  switch (provider) {
    case "codex": return createCodexDriver(options.env);
    case "claude": return new ClaudeLocalAgentDriver(options.claudeQueryFactory, options.env);
    case "opencode": return new OpencodeLocalAgentDriver(options.opencodeFactory);
    case "pi": return new PiLocalAgentDriver(options.piSessionFactory);
    case "cursor":
    case "copilot":
      return new AcpLocalAgentDriver(provider, options.env);
  }
}

function createCodexDriver(env: NodeJS.ProcessEnv = process.env): LocalAgentDriver {
  return env.DEVSPACE_STANDALONE_CODEX_PROVIDER === "1"
    ? new CodexLocalAgentDriver(env)
    : new CodexMobileAgentDriver(env);
}

export function extractLocalAgentResponseText(value: unknown): string {
  return extractOpenCodeFinalResponse(value) || extractPiFinalResponse(value);
}

export {
  claudeCommandEnvironment,
  extractOpenCodeFinalResponse,
  extractPiFinalResponse,
  extractPiProviderError,
  resolveAcpCommand,
  resolveAcpModelConfigUpdate,
  resolveAcpThinkingConfigUpdate,
};
