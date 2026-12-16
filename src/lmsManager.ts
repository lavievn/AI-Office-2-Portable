// On-demand LM Studio VRAM manager (optional via LM_STUDIO_ON_DEMAND=1 in .env).
// Keeps GPU VRAM free for heavy local workloads (e.g. game engines / builds) when no local-openai
// agent is working, auto-loads a model via `lms load` when a local task starts, and auto-unloads
// via `lms unload --all` after idle timeout.
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const PREFERRED_LOCAL_MODELS = [
  'qwen3.5-9b-uncensored-hauhaucs-aggressive',
  'gemma4-12b-qat-uncensored-hauhaucs-balanced',
  'gemma-4-e4b-uncensored-hauhaucs-aggressive',
  'qwen2.5-coder-7b-instruct',
  'qwen2.5-coder-7b',
  'qwen3-8b',
];

let unloadTimer: NodeJS.Timeout | null = null;
let loadPromise: Promise<void> | null = null;

export function isLmStudioOnDemandEnabled(): boolean {
  return /^(1|true|yes)$/i.test(process.env.LM_STUDIO_ON_DEMAND ?? '');
}

function findLmsBinary(): string | null {
  if (process.platform === 'win32') {
    const profile = process.env.USERPROFILE || '';
    const candidate = profile ? join(profile, '.lmstudio', 'bin', 'lms.exe') : '';
    if (candidate && existsSync(candidate)) return candidate;
  }
  return 'lms';
}

async function hasLoadedModel(baseURL: string): Promise<boolean> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 2500);
  try {
    const res = await fetch(`${baseURL.replace(/\/+$/, '')}/models`, { signal: ctrl.signal });
    if (!res.ok) return false;
    const data: any = await res.json();
    const list: any[] = Array.isArray(data?.data) ? data.data : Array.isArray(data?.models) ? data.models : [];
    return list.some((m: any) => Boolean(m?.id || m?.name));
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

async function pickModelToLoad(lmsBin: string, requestedModel?: string | null): Promise<string | null> {
  if (requestedModel && requestedModel !== 'auto') return requestedModel;
  if (process.env.LM_STUDIO_AUTOLOAD_MODEL?.trim()) return process.env.LM_STUDIO_AUTOLOAD_MODEL.trim();
  try {
    const { stdout } = await execFileAsync(lmsBin, ['ls'], {
      timeout: 10_000,
      shell: process.platform === 'win32',
    });
    const text = stdout.toLowerCase();
    for (const candidate of PREFERRED_LOCAL_MODELS) {
      if (text.includes(candidate.toLowerCase())) return candidate;
    }
  } catch {
    // ignore
  }
  return null;
}

export function cancelLocalUnload() {
  if (unloadTimer) {
    clearTimeout(unloadTimer);
    unloadTimer = null;
  }
}

export async function ensureLocalModelLoaded(
  baseURL: string,
  requestedModel?: string | null,
  emit?: (msg: string) => void,
): Promise<void> {
  cancelLocalUnload();
  if (!isLmStudioOnDemandEnabled()) return;
  if (await hasLoadedModel(baseURL)) return;

  if (!loadPromise) {
    loadPromise = (async () => {
      const lmsBin = findLmsBinary();
      if (!lmsBin) return;
      const model = await pickModelToLoad(lmsBin, requestedModel);
      if (!model) {
        emit?.('LM Studio on-demand: no model configured in LM_STUDIO_AUTOLOAD_MODEL or detected via `lms ls`.');
        return;
      }
      const ctxLen = String(Number(process.env.LM_STUDIO_CONTEXT_LENGTH ?? 12288));
      emit?.(`Loading LM Studio model "${model}" into VRAM on demand (ctx=${ctxLen})…`);
      try {
        await execFileAsync(lmsBin, ['server', 'start'], { timeout: 15_000, shell: process.platform === 'win32' }).catch(() => {});
        await execFileAsync(
          lmsBin,
          ['load', model, '--context-length', ctxLen, '--gpu', 'max', '-y'],
          { timeout: 120_000, shell: process.platform === 'win32' },
        );
        emit?.(`LM Studio model "${model}" ready in VRAM.`);
      } catch (err: any) {
        emit?.(`LM Studio on-demand load warning: ${err?.message ?? err}`);
      }
    })().finally(() => {
      loadPromise = null;
    });
  }
  await loadPromise;
}

export function scheduleLocalUnload(isAnyLocalBusy: () => boolean, emit?: (msg: string) => void) {
  if (!isLmStudioOnDemandEnabled()) return;
  cancelLocalUnload();
  const idleSec = Math.max(15, Number(process.env.LM_STUDIO_IDLE_UNLOAD_SEC ?? 120));
  unloadTimer = setTimeout(async () => {
    unloadTimer = null;
    if (isAnyLocalBusy()) return;
    const lmsBin = findLmsBinary();
    if (!lmsBin) return;
    try {
      await execFileAsync(lmsBin, ['unload', '--all'], {
        timeout: 20_000,
        shell: process.platform === 'win32',
      });
      emit?.(`Unloaded LM Studio model after ${idleSec}s idle to free GPU VRAM.`);
    } catch {
      // ignore if lms is not installed or nothing loaded
    }
  }, idleSec * 1000);
  unloadTimer.unref?.();
}
