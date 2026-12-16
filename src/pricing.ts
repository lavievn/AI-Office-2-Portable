// Bảng giá để ƯỚC TÍNH chi phí cho các loại AI không tự báo tiền (Codex, chat API).
// Claude Code tự báo chi phí nên không cần bảng giá này.
// Giá điền trong pricing.json, đơn vị USD / 1 triệu token. Đọc lại mỗi lần tính → sửa file không cần khởi động lại.
import { readFileSync, existsSync, statSync } from 'node:fs';
import type { UsageRecord } from './types.ts';

interface Price { input?: number | null; output?: number | null; cacheRead?: number | null; cacheWrite?: number | null }
interface PricingFile { usdToVnd?: number | null; models?: Record<string, Price> }

const FILE = 'pricing.json';
let cache: { mtime: number; data: PricingFile } | undefined;

export function pricing(): PricingFile {
  try {
    if (!existsSync(FILE)) return {};
    const mtime = statSync(FILE).mtimeMs;
    if (!cache || cache.mtime !== mtime) cache = { mtime, data: JSON.parse(readFileSync(FILE, 'utf8')) };
    return cache.data;
  } catch (e) {
    console.warn('[pricing] pricing.json lỗi cú pháp, bỏ qua:', (e as Error).message);
    return {};
  }
}

/** Tìm giá theo tên model: khớp chính xác, rồi tới khớp tiền tố dài nhất (vd "claude-sonnet" khớp "claude-sonnet-5-5") */
function priceFor(model: string): Price | undefined {
  const models = pricing().models ?? {};
  if (models[model]) return models[model];
  const key = Object.keys(models).filter(k => model.startsWith(k)).sort((a, b) => b.length - a.length)[0];
  return key ? models[key] : undefined;
}

export interface AgentPriceOverride {
  inputPricePer1M?: number | null;
  outputPricePer1M?: number | null;
}

function resolvePrice(model: string, override?: AgentPriceOverride | null): Price | undefined {
  const hasIn = override?.inputPricePer1M !== undefined && override?.inputPricePer1M !== null && Number.isFinite(Number(override.inputPricePer1M));
  const hasOut = override?.outputPricePer1M !== undefined && override?.outputPricePer1M !== null && Number.isFinite(Number(override.outputPricePer1M));
  if (hasIn || hasOut) {
    const inp = hasIn ? Math.max(0, Number(override!.inputPricePer1M)) : 0;
    const out = hasOut ? Math.max(0, Number(override!.outputPricePer1M)) : inp;
    return { input: inp, output: out, cacheRead: inp * 0.25, cacheWrite: inp };
  }
  return priceFor(model);
}

/** Quick USD cost estimator for mid-task budget checks. Returns null if no price is configured. */
export function estimateCostUsd(
  model: string,
  input: number,
  output: number,
  cacheRead = 0,
  cacheWrite = 0,
  override?: AgentPriceOverride | null,
): number | null {
  const p = resolvePrice(model, override);
  if (!p || p.input == null || p.output == null) return null;
  return (input * p.input + output * p.output
    + cacheRead * (p.cacheRead ?? p.input) + cacheWrite * (p.cacheWrite ?? p.input)) / 1e6;
}

/** Gắn chi phí ước tính cho một bản ghi chưa có tiền (ưu tiên giá cài riêng trên Agent, sau đó tới pricing.json) */
export function estimate(
  u: Omit<UsageRecord, 'costUsd' | 'costSource'>,
  override?: AgentPriceOverride | null,
): UsageRecord {
  const cost = estimateCostUsd(u.model, u.input, u.output, u.cacheRead, u.cacheWrite, override);
  if (cost === null) return { ...u, costUsd: null, costSource: 'none' };
  return { ...u, costUsd: cost, costSource: 'estimated' };
}
