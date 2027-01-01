import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export interface CachedModelMetric {
	int?: number;
	tps?: number;
}

const DEFAULT_MODELS_DB = join(homedir(), ".omp", "agent", "models.db");
const REGISTRY_PATCHED_KEY = Symbol.for("omp-polish.model-metrics.patched.v1");

function normalizeModelMetricKeys(rawId: unknown): string[] {
	if (typeof rawId !== "string") return [];
	const lower = rawId.trim().toLowerCase();
	if (!lower) return [];
	const keys = [lower];
	const slash = lower.lastIndexOf("/");
	if (slash >= 0 && slash + 1 < lower.length) {
		const bare = lower.slice(slash + 1);
		if (bare && bare !== lower) keys.push(bare);
	}
	return keys;
}

export function indexModelMetricsFromRows(rows: ReadonlyArray<{ models?: string }>): Map<string, CachedModelMetric> {
	const index = new Map<string, CachedModelMetric>();
	for (const row of rows) {
		if (typeof row?.models !== "string" || !row.models) continue;
		let parsed: unknown;
		try {
			parsed = JSON.parse(row.models);
		} catch {
			continue;
		}
		if (!Array.isArray(parsed)) continue;
		for (const item of parsed) {
			if (!item || typeof item !== "object") continue;
			const intVal = typeof (item as any).int === "number" && Number.isFinite((item as any).int) ? (item as any).int : undefined;
			const tpsVal =
				typeof (item as any).tps === "number" && Number.isFinite((item as any).tps) && (item as any).tps > 0
					? (item as any).tps
					: undefined;
			if (intVal === undefined && tpsVal === undefined) continue;
			for (const key of normalizeModelMetricKeys((item as any).id)) {
				const existing = index.get(key);
				if (!existing) {
					index.set(key, {
						...(intVal !== undefined ? { int: intVal } : {}),
						...(tpsVal !== undefined ? { tps: tpsVal } : {}),
					});
				} else {
					if (existing.int === undefined && intVal !== undefined) existing.int = intVal;
					if (existing.tps === undefined && tpsVal !== undefined) existing.tps = tpsVal;
				}
			}
		}
	}
	return index;
}

export async function loadCachedModelMetrics(dbPath = DEFAULT_MODELS_DB): Promise<Map<string, CachedModelMetric>> {
	if (!dbPath || !existsSync(dbPath)) return new Map();
	try {
		const { Database } = await import("bun:sqlite");
		const db = new Database(dbPath, { readonly: true });
		try {
			const rows = db
				.query("SELECT models FROM model_cache ORDER BY updated_at DESC")
				.all() as Array<{ models?: string }>;
			return indexModelMetricsFromRows(rows);
		} finally {
			db.close();
		}
	} catch {
		return new Map();
	}
}

export function hydrateModelMetrics(
	models: readonly any[] | undefined,
	index: ReadonlyMap<string, CachedModelMetric>,
	seen?: WeakSet<object>,
): number {
	if (!Array.isArray(models) || models.length === 0 || index.size === 0) return 0;
	let hydrated = 0;
	for (const model of models) {
		if (!model || typeof model !== "object") continue;
		if (seen?.has(model)) continue;
		const needsInt = !Number.isFinite(model.int);
		const needsTps = !(typeof model.tps === "number" && Number.isFinite(model.tps) && model.tps > 0);
		if (needsInt || needsTps) {
			for (const key of normalizeModelMetricKeys(model.id)) {
				const hit = index.get(key);
				if (!hit) continue;
				let changed = false;
				if (needsInt && hit.int !== undefined) {
					model.int = hit.int;
					changed = true;
				}
				if (needsTps && hit.tps !== undefined) {
					model.tps = hit.tps;
					changed = true;
				}
				if (changed) hydrated++;
				break;
			}
		}
		seen?.add(model);
	}
	return hydrated;
}

/**
 * Hydrate custom `models.yml` entries with `int` (Intelligence Index) and `tps` from OMP's local
 * `models.db` cache so the `/model` Frontier scatter chart and `Int` column stay populated even when
 * no built-in OAuth/API provider is logged in.
 */
export async function installModelMetricsHydration(registry: any): Promise<boolean> {
	if (!registry || typeof registry !== "object") return false;
	if ((registry as any)[REGISTRY_PATCHED_KEY]) return true;
	const dbPath = typeof registry.modelsDbPath === "string" && registry.modelsDbPath ? registry.modelsDbPath : DEFAULT_MODELS_DB;
	const index = await loadCachedModelMetrics(dbPath);
	if (index.size === 0) return false;

	const seen = new WeakSet<object>();
	const applyToRegistry = () => {
		try {
			hydrateModelMetrics(registry.getAll?.("chat"), index, seen);
			hydrateModelMetrics(registry.getAvailable?.("chat"), index, seen);
		} catch {}
	};

	const origGetAll = registry.getAll;
	if (typeof origGetAll === "function") {
		registry.getAll = function (kind?: string) {
			const res = origGetAll.call(this, kind);
			if (!kind || kind === "chat" || kind === "all") {
				hydrateModelMetrics(res, index, seen);
			}
			return res;
		};
	}

	const origGetAvailable = registry.getAvailable;
	if (typeof origGetAvailable === "function") {
		registry.getAvailable = function (kind?: string) {
			const res = origGetAvailable.call(this, kind);
			if (!kind || kind === "chat" || kind === "all") {
				hydrateModelMetrics(res, index, seen);
			}
			return res;
		};
	}

	if (typeof registry.onCatalogLanded === "function") {
		try {
			registry.onCatalogLanded(() => applyToRegistry());
		} catch {}
	}

	(registry as any)[REGISTRY_PATCHED_KEY] = true;
	applyToRegistry();
	return true;
}
