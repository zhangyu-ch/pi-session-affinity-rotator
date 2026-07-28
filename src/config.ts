import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

export type ErrorStatusRule = number | string;

export interface AffinityConfig {
  auto: boolean;
  threshold: number;
  errorStatuses: ErrorStatusRule[];
}

export interface AffinityConfigLoadOptions {
  agentDir: string;
  cwd: string;
  configDirName: string;
  projectTrusted: boolean;
}

export interface AffinityConfigLoadResult {
  config: AffinityConfig;
  warnings: string[];
}

export const DEFAULT_AFFINITY_CONFIG: Readonly<AffinityConfig> = {
  auto: false,
  threshold: 3,
  errorStatuses: [401, 403, 408, 425, 429, "500-599"],
};

interface PartialAffinityConfig {
  auto?: boolean;
  threshold?: number;
  errorStatuses?: ErrorStatusRule[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function normalizeStatusRule(value: unknown): ErrorStatusRule | undefined {
  if (
    Number.isInteger(value) &&
    (value as number) >= 100 &&
    (value as number) <= 599
  ) {
    return value as number;
  }
  if (typeof value !== "string") return undefined;

  const normalized = value.trim().toLowerCase();
  if (/^[1-5]xx$/.test(normalized)) return normalized;

  const range = /^(\d{3})-(\d{3})$/.exec(normalized);
  if (!range) return undefined;
  const start = Number(range[1]);
  const end = Number(range[2]);
  if (start < 100 || end > 599 || start > end) return undefined;
  return `${start}-${end}`;
}

function parseConfigFile(
  path: string,
  warnings: string[],
): PartialAffinityConfig {
  if (!existsSync(path)) return {};

  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    warnings.push(`无法读取配置 ${path}: ${message}`);
    return {};
  }

  if (!isRecord(parsed)) {
    warnings.push(`配置 ${path} 必须是 JSON 对象。`);
    return {};
  }

  const result: PartialAffinityConfig = {};
  if ("auto" in parsed) {
    if (typeof parsed.auto === "boolean") result.auto = parsed.auto;
    else warnings.push(`配置 ${path} 的 auto 必须是布尔值。`);
  }

  if ("threshold" in parsed) {
    if (
      Number.isSafeInteger(parsed.threshold) &&
      (parsed.threshold as number) >= 1
    ) {
      result.threshold = parsed.threshold as number;
    } else {
      warnings.push(`配置 ${path} 的 threshold 必须是正整数。`);
    }
  }

  if ("errorStatuses" in parsed) {
    if (!Array.isArray(parsed.errorStatuses)) {
      warnings.push(`配置 ${path} 的 errorStatuses 必须是数组。`);
    } else {
      const normalized = parsed.errorStatuses.map(normalizeStatusRule);
      if (normalized.some((rule) => rule === undefined)) {
        warnings.push(
          `配置 ${path} 的 errorStatuses 只能包含 100-599 状态码、5xx 或 500-599 形式的范围。`,
        );
      } else {
        result.errorStatuses = [...new Set(normalized as ErrorStatusRule[])];
      }
    }
  }

  return result;
}

export function loadAffinityConfig(
  options: AffinityConfigLoadOptions,
): AffinityConfigLoadResult {
  const warnings: string[] = [];
  const globalPath = join(options.agentDir, "affinity-rotator.json");
  const projectPath = join(
    options.cwd,
    options.configDirName,
    "affinity-rotator.json",
  );

  const globalConfig = parseConfigFile(globalPath, warnings);
  const projectConfig = options.projectTrusted
    ? parseConfigFile(projectPath, warnings)
    : {};
  const merged = { ...globalConfig, ...projectConfig };

  return {
    config: {
      auto: merged.auto ?? DEFAULT_AFFINITY_CONFIG.auto,
      threshold: merged.threshold ?? DEFAULT_AFFINITY_CONFIG.threshold,
      errorStatuses: [
        ...(merged.errorStatuses ?? DEFAULT_AFFINITY_CONFIG.errorStatuses),
      ],
    },
    warnings,
  };
}

export function matchesErrorStatus(
  status: number,
  rules: readonly ErrorStatusRule[],
): boolean {
  for (const rule of rules) {
    if (typeof rule === "number") {
      if (status === rule) return true;
      continue;
    }

    const family = /^([1-5])xx$/.exec(rule);
    if (family && Math.floor(status / 100) === Number(family[1])) return true;

    const range = /^(\d{3})-(\d{3})$/.exec(rule);
    if (range && status >= Number(range[1]) && status <= Number(range[2])) {
      return true;
    }
  }
  return false;
}
