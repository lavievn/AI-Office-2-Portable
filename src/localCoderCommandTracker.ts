import { resolve } from 'node:path';

interface ActiveLocalTask {
  taskId: string;
  abort: AbortController;
  consecutiveFailures: number;
  escalated: boolean;
}

const activeByWorkspace = new Map<string, ActiveLocalTask>();

export function beginLocalCoderCommandTracking(workspace: string, taskId: string, abort: AbortController): void {
  activeByWorkspace.set(resolve(workspace), { taskId, abort, consecutiveFailures: 0, escalated: false });
}

export function recordLocalCoderCommandExit(workspace: string, command: string, exitCode: number): void {
  const active = activeByWorkspace.get(resolve(workspace));
  const validationCommand = /(?:^|&&|\|\||[;|])\s*(?:(?:npm|pnpm|yarn|bun)(?:\.cmd)?\s+(?:run\s+)?(?:test(?:[:\w-]*)?|typecheck|compile|build)\b|(?:npx\s+)?(?:vitest|jest|mocha|tsc)\b|node\s+--test\b|dotnet\s+(?:test|build)\b)/i;
  if (!active || !Number.isInteger(exitCode) || !validationCommand.test(command)) return;
  if (exitCode === 0) {
    active.consecutiveFailures = 0;
    return;
  }
  active.consecutiveFailures += 1;
  if (active.consecutiveFailures >= 2 && !active.escalated) {
    active.escalated = true;
    active.abort.abort(new Error('Two consecutive test/compile commands failed'));
  }
}

export function localCoderCommandEscalated(workspace: string): boolean {
  return activeByWorkspace.get(resolve(workspace))?.escalated === true;
}

export function endLocalCoderCommandTracking(workspace: string): void {
  activeByWorkspace.delete(resolve(workspace));
}
