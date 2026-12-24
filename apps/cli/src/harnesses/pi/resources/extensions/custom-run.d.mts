import type { CustomRunRequest } from "../../../../cli/commands/custom-run.ts";

interface ToolSession {
  getActiveToolNames(): string[];
  getCallableToolNames(): string[];
  readonly extensionRunner: unknown;
}

interface Progress {
  readonly runId?: string;
  readonly state?: string;
  readonly usage?: unknown;
  readonly agents?: readonly unknown[];
}

export interface TerminalEnvelope {
  readonly type: "result";
  readonly targetType: string;
  readonly name: string;
  readonly outcome: string;
  readonly runId?: string;
  readonly result?: unknown;
  readonly usage?: unknown;
  readonly error?: { readonly code: string; readonly message: string };
}

export default function customRunExtension(): void;
export function selectedProgress(details: unknown): Progress;
export function workerExtensionPaths(
  extensions: readonly string[] | undefined,
  worker?: string,
): string[];
export function standaloneUsage(
  status: unknown,
): { tokens: number; costUsd?: number; durationMs?: number; agentLaunches?: number } | undefined;
export function terminalEnvelope(
  request: Pick<CustomRunRequest, "targetType" | "name"> | { targetType: string; name: string },
  details: unknown,
  isError?: boolean,
  interruption?: { outcome: string; code: string },
): TerminalEnvelope;
export function executeHeadlessTool(
  session: ToolSession,
  name: string,
  input: unknown,
  signal?: AbortSignal,
  onUpdate?: (update: unknown) => void,
): Promise<{ content: unknown[]; details: { error?: { code: string } }; isError: boolean }>;
export function runWorker(
  sdkPath: string,
  resourceArguments: string[],
  request: CustomRunRequest,
): Promise<void>;
