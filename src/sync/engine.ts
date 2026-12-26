// SyncEngine — push/pull/resolve/status 오케스트레이션.
// 안전장치: 로컬 원자적 쓰기(tmp→rename), 원격 원자적 쓰기(RemoteStore.putAtomic),
// pull 적용 전 backups/<runTs> 스냅샷 + 예외 시 롤백, state.json/base 갱신, 멱등.
// 동시성: 인프로세스 AsyncMutex + 원격 lock.json(withLock).
// settings.json 은 3-way 머지로 라우팅. CAS(ManifestConflictError) 재시도 내장.

import { promises as fs, readFileSync, existsSync } from "node:fs";
import * as path from "node:path";
import type {
  Config,
  MachineId,
  Logger,
  SyncStatus,
  PushResult,
  PullResult,
  ResolveResult,
  ResolvePolicy,
  SyncRunOptions,
  SyncState,
  SyncBaseline,
  LocalFileState,
  ScannedFile,
  Manifest,
  FileEntry,
  ConflictItem,
  ConflictCopy,
  ConflictDetail,
  ChangeDiff,
  LogicalKey,
  Sha256Hex,
  MergeFallback,
  MergeFallbackReason,
  ResolvePreviewItem,
  DiffItem,
  ReasonInput,
  ReasonsOutcome,
  ReasonsResult,
  ReasonView,
  PushPendingItem,
  SettingsMergeResult,
} from "../types.js";
import type { AgeCrypto } from "../crypto/age.js";
import type { RemoteStore } from "../webdav/client.js";
import { ManifestStore, ManifestConflictError, MANIFEST_FILE } from "./manifest.js";
import {
  computeChangeDiff,
  isDiffBaseUsable,
  pruneChangeDiffs,
  renderDiffSection,
  MAX_DIFF_BYTES_PER_KEY,
  MAX_TOTAL_DIFF_BYTES,
} from "./change-diff.js";
import { computeStatus, toConflictItem } from "./diff.js";
import { DEFAULT_SETTINGS_EXCLUDE } from "../config.js";
import { scanLocal, isKeyInScope, isSkillSubscribeKey } from "./scanner.js";
import { hashFile, sha256, blobName } from "./hash.js";
import { IO_CONCURRENCY, mapLimit, openBlob, sealBlob } from "./blob-io.js";
import { ReasonStore } from "./reasons-store.js";
import { PENDING_DIFF_PER_KEY, PENDING_DIFF_TOTAL, prepareReasonInputs } from "./reasons.js";
import {
  toOS,
  isSettingsKey,
  isClaudeJsonKey,
  isConfigJsonKey,
  isValidLogicalKey,
  isWithinHome,
  CONFLICT_SIDECAR_INFIX,
} from "./paths.js";

import { AsyncMutex, RemoteLock, withLock } from "./lock.js";
import {
  threeWayMerge,
  normalizeSettingsForSync,
  normalizeClaudeJsonForSync,
  mergeClaudeJsonForPull,
  tokenizeHome,
  restoreHome,
} from "./settings-merge.js";
import {
  buildPluginInstallGuidance,
  isMarketplaceRegistered,
  readKnownMarketplaces,
  type PluginInstallGuidance,
} from "./plugin-install.js";

/** 의존성 주입 묶음. */
export interface EngineDeps {
  config: Config;
  crypto: AgeCrypto;
  remote: RemoteStore;
  machineId: MachineId;
  logger?: Logger;
  /** 매니페스트 갱신 CAS 의 weak-ETag 재시도 백오프(ms). 생략 시 production 기본값. 테스트 주입용. */
  casRetryBackoffMs?: readonly number[];
  /** config 디스크 재로드 콜백. runPull 이 config 키를 적용한 직후 호출해 in-memory config 를 갱신(same-cycle config adoption). 미주입 시 2-pass 스킵(하위호환). */
  reloadConfig?: () => Promise<Config>;
}


/** 설치 미충족 플러그인 목록을 담아 throw 되는 배리어 에러. */
export class InstallBarrierError extends Error {
  readonly missing: string[];
  constructor(missing: string[]) {
    super(`미설치 플러그인: ${missing.join(", ")}`);
    this.name = "InstallBarrierError";
    this.missing = missing;
  }
}

function enabledPluginKeys(settings: unknown): Set<string> {
  const obj = settings as Record<string, unknown> | null | undefined;
  const enabled = (obj?.enabledPlugins ?? {}) as Record<string, unknown>;
  return new Set(
    Object.entries(enabled)
      .filter(([, v]) => !!v)
      .map(([k]) => k),
  );
}

/** installed_plugins.json + known_marketplaces.json 기반 설치 선결조건 검사.
 *  pulledSettings.enabledPlugins 의 truthy 키만 추출해 plugin-level 로 판정.
 *  레지스트리 파일 부재/파싱 실패는 보수적으로 미설치 처리.
 *
 *  localSettings/baseSettings 를 주면 "이 sync 가 끝난 뒤에도 로컬에 남을 요구" 만 검사한다.
 *  base 에 켜져 있었는데 로컬이 끈 키는 이번 동기화로 원격에서도 사라질 요구이므로 제외한다
 *  — 그러지 않으면 플러그인을 지운 머신이 그 제거를 push 하지 못해 영구 교착에 빠진다.
 *  base 에 없던 키(= 원격이 새로 추가한 요구)는 로컬이 안 켰어도 그대로 검사한다.
 *  둘 중 하나라도 없으면(읽기·파싱 실패 포함) 기존대로 원격 기준 전수 검사한다.
 */
export function checkInstallPrereqs(
  pulledSettings: unknown,
  pluginsDir: string,
  opts?: { localSettings?: unknown; baseSettings?: unknown },
): { ok: boolean; missing: string[] } {
  const settings = pulledSettings as Record<string, unknown> | null | undefined;
  const enabledPlugins = (settings?.enabledPlugins ?? {}) as Record<string, unknown>;

  let required = Object.entries(enabledPlugins)
    .filter(([, v]) => !!v)
    .map(([k]) => k);

  if (opts?.localSettings != null && opts?.baseSettings != null) {
    const localEnabled = enabledPluginKeys(opts.localSettings);
    const baseEnabled = enabledPluginKeys(opts.baseSettings);
    required = required.filter(
      (key) => localEnabled.has(key) || !baseEnabled.has(key),
    );
  }

  if (required.length === 0) return { ok: true, missing: [] };

  // installed_plugins.json: plugin-level 설치 여부 (plugins[key] 배열 비어있지 않으면 설치됨).
  let installedPlugins: Record<string, unknown[]> = {};
  try {
    const raw = readFileSync(path.join(pluginsDir, "installed_plugins.json"), "utf-8");
    const parsed = JSON.parse(raw) as { plugins?: Record<string, unknown[]> };
    installedPlugins = parsed.plugins ?? {};
  } catch {
    return { ok: false, missing: required };
  }

  // known_marketplaces.json: marketplace 등록 여부 + installLocation 디렉터리 존재.
  const knownMarketplaces = readKnownMarketplaces(pluginsDir);

  const missing: string[] = [];
  for (const key of required) {
    // plugin-level: installed_plugins.json.plugins[key] 배열 비어있지 않아야 함.
    const entries = installedPlugins[key];
    if (!Array.isArray(entries) || entries.length === 0) {
      missing.push(key);
      continue;
    }

    if (entries.some((e) => typeof (e as { installPath?: unknown })?.installPath === "string"
      && existsSync((e as { installPath: string }).installPath))) {
      continue;
    }

    // marketplace-level: "plugin@marketplace" 에서 marketplace 파싱,
    // known_marketplaces.json 에 키 존재 AND installLocation 디렉터리 존재.
    const atIdx = key.lastIndexOf("@");
    if (atIdx > 0) {
      const marketplace = key.slice(atIdx + 1);
      if (!isMarketplaceRegistered(marketplace, knownMarketplaces)) {
        missing.push(key);
      }
    }
  }

  return { ok: missing.length === 0, missing };
}
/** CAS 재시도 상한. */
const MAX_CAS_RETRIES = 3;

// 원자적 쓰기용 임시파일 이름 충돌 회피 카운터(같은 프로세스 동시 호출 대비).
let atomicWriteSeq = 0;

// 비동기 지연 헬퍼(CAS 재시도 백오프 등).
function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// 원격 유래 값(machineId/generation 등)을 파일명 접미사로 쓸 때 경로 컴포넌트로 새지 않게 정제.
// 경로 구분자/점/특수문자를 제거해 traversal·ADS·예약명 주입을 차단한다.
function sanitizeToken(s: unknown): string {
  const t = String(s).replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 64);
  return t === "" ? "unknown" : t;
}

export class SyncEngine {
  private config: Config;
  private readonly crypto: AgeCrypto;
  private readonly remote: RemoteStore;
  private readonly machineId: MachineId;
  private readonly logger?: Logger;
  private readonly reloadConfig?: () => Promise<Config>;

  private readonly manifestStore: ManifestStore;
  private readonly lock: RemoteLock;
  private readonly mutex: AsyncMutex;
  private readonly reasonStore: ReasonStore;

  /** state.json 절대경로. */
  private readonly statePath: string;
  /** base 스냅샷 디렉터리. */
  private readonly baseDir: string;
  /** backups 루트 디렉터리. */
  private readonly backupsDir: string;
  private readonly createdDirs = new Set<string>();

  constructor(deps: EngineDeps) {
    this.config = deps.config;
    this.crypto = deps.crypto;
    this.remote = deps.remote;
    this.machineId = deps.machineId;
    this.logger = deps.logger;
    this.reloadConfig = deps.reloadConfig;

    this.manifestStore = new ManifestStore(
      this.remote,
      this.crypto,
      this.config,
      deps.casRetryBackoffMs,
    );
    this.lock = new RemoteLock(this.remote, this.config, this.machineId, this.logger);
    this.mutex = new AsyncMutex();
    this.reasonStore = new ReasonStore({
      remote: this.remote,
      crypto: this.crypto,
      machineId: this.machineId,
      logger: this.logger,
    });

    this.statePath = path.join(this.config.stateDir, "state.json");
    this.baseDir = path.join(this.config.stateDir, "base");
    this.backupsDir = path.join(this.config.stateDir, "backups");
  }

  // ── 공개 API ────────────────────────────────────────────────

  /** 현재 동기화 상태 계산. 부수효과 없음. */
  async status(): Promise<SyncStatus> {
    return (await this.statusContext()).status;
  }

  private async statusContext(): Promise<{
    status: SyncStatus;
    manifest: Manifest | null;
    state: SyncState;
  }> {
    const manifest = await this.manifestStore.read();
    const local = await this.scanWithHashes();
    const state = await this.readState();
    const status = computeStatus({ local, manifest, state, machineId: this.machineId });
    return { status, manifest, state };
  }

  private async collectReasons(
    manifest: Manifest | null,
    keys: LogicalKey[],
    state: SyncState,
  ): Promise<Record<LogicalKey, ReasonView> | undefined> {
    if (manifest === null || keys.length === 0) return undefined;
    const collected = await this.reasonStore.collect(manifest, keys, state);
    return Object.keys(collected).length > 0 ? collected : undefined;
  }

  /** 로컬→원격 push. mutex+원격락 경유, CAS 재시도 내장. dryRun 시 계획만. */
  async push(options?: SyncRunOptions): Promise<PushResult> {
    const dryRun = options?.dryRun ?? false;
    return this.mutex.runExclusive(async () => {
      if (dryRun) {
        return this.planPush(options?.includePending ?? false);
      }
      return withLock(this.lock, () => this.runPushWithRetry(options?.reasons));
    });
  }

  /** 이미 원격에 올라간 버전에 이유만 덧붙인다. 로컬 파일은 건드리지 않고 pull 도 하지 않는다. */
  async pushReasons(inputs: ReasonInput[], options?: SyncRunOptions): Promise<ReasonsResult> {
    const dryRun = options?.dryRun ?? false;
    return this.mutex.runExclusive(async () => {
      if (dryRun) return this.runPushReasons(inputs, true);
      return withLock(this.lock, () => this.pushReasonsWithRetry(inputs));
    });
  }

  /** 원격→로컬 pull. fast-forward + tombstone + 충돌 정책. 백업/롤백. dryRun 시 계획만. */
  async pull(options?: SyncRunOptions): Promise<PullResult> {
    const dryRun = options?.dryRun ?? false;
    return this.mutex.runExclusive(async () => {
      if (dryRun) {
        return this.planPull();
      }
      return withLock(this.lock, () => this.runPull());
    });
  }

  async forceUpload(options?: SyncRunOptions): Promise<PushResult> {
    const dryRun = options?.dryRun ?? false;
    return this.mutex.runExclusive(async () => {
      if (dryRun) return this.planPush();
      return withLock(this.lock, async () => {
        await this.wipeRemoteData();
        await this.resetLocalState();
        return this.runPush();
      });
    });
  }

  async forceDownload(options?: SyncRunOptions): Promise<PullResult> {
    const dryRun = options?.dryRun ?? false;
    return this.mutex.runExclusive(async () => {
      if (dryRun) return this.planPull();
      return withLock(this.lock, () => this.runForceDownload());
    });
  }

  /** 충돌 해소. policy 생략 시 config.conflictPolicy. keys 생략 시 전체 충돌. */
  async resolve(
    policy?: ResolvePolicy,
    keys?: string[],
    options?: SyncRunOptions,
  ): Promise<ResolveResult> {
    const dryRun = options?.dryRun ?? false;
    const effective = policy ?? this.config.conflictPolicy;
    return this.mutex.runExclusive(async () => {
      if (dryRun) {
        return this.planResolve(effective, keys);
      }
      return withLock(this.lock, () => this.runResolve(effective, keys));
    });
  }

  // ── 로컬 상태/해시 ──────────────────────────────────────────

  /** scanLocal 결과에 콘텐츠 해시를 채워 LocalFileState[] 로 변환. */
  private async scanWithHashes(): Promise<LocalFileState[]> {
    const scanned = await scanLocal(this.config);
    const out: LocalFileState[] = [];
    for (const f of scanned) {
      let contentHash: string | null;
      let size = f.size;
      if (isSettingsKey(f.logicalKey) || isClaudeJsonKey(f.logicalKey)) {
        // settings/.mcp.json/.claude.json 은 동기화 대상이 "정규화된 shared 부분" 이다.
        // 전체 파일 raw 해시가 아니라 push 가 저장하는 것과 동일한 정규화 콘텐츠 해시로 비교해야
        // 사용자 변경이 없을 때 unchanged 로 판정된다(영구 modified 루프 방지).
        let raw: string;
        try {
          raw = await fs.readFile(f.absPath, "utf-8");
        } catch {
          continue; // 스캔 후 삭제됨.
        }
        const norm = isSettingsKey(f.logicalKey)
          ? normalizeSettingsForSync(raw, this.config.home, this.settingsExclude())
          : normalizeClaudeJsonForSync(raw, this.config.syncMcpServers, this.config.home);
        contentHash = norm.hash;
        size = norm.size;
      } else {
        contentHash = await hashFile(f.absPath);
      }
      if (contentHash === null) continue; // 스캔 후 삭제됨.
      out.push({
        logicalKey: f.logicalKey,
        absPath: f.absPath,
        contentHash,
        size,
        mtimeMs: f.mtimeMs,
      });
    }
    // 대소문자만 다른 키 충돌 감지(Win case-insensitive ↔ WSL case-sensitive 혼선 경고).
    // 자동 case-folding 은 Linux 에서 별개 파일을 잘못 병합하므로 하지 않고 경고만 남긴다.
    const seenLower = new Map<string, string>();
    for (const f of out) {
      const lc = f.logicalKey.toLowerCase();
      const prev = seenLower.get(lc);
      if (prev !== undefined && prev !== f.logicalKey) {
        this.logger?.warn(
          `[engine] 대소문자만 다른 키 충돌: '${prev}' vs '${f.logicalKey}' — 크로스OS 동기화 시 혼선 가능`,
        );
      } else {
        seenLower.set(lc, f.logicalKey);
      }
    }
    return out;
  }

  /** state.json 읽기. 없으면 빈 객체. */
  private async readState(): Promise<SyncState> {
    try {
      const raw = await fs.readFile(this.statePath, "utf-8");
      return JSON.parse(raw) as SyncState;
    } catch {
      return {};
    }
  }

  /** state.json 원자적 쓰기. */
  private async writeState(state: SyncState): Promise<void> {
    await this.atomicWriteFile(this.statePath, JSON.stringify(state, null, 2));
  }

  // ── push ────────────────────────────────────────────────────

  /** dryRun push 계획 — purge 후 상태 분류(실제 원격 쓰기 없음). */
  private async planPush(includePending = false): Promise<PushResult> {
    const remoteManifest = await this.manifestStore.read();
    const manifest: Manifest = remoteManifest ?? ManifestStore.empty(this.machineId);
    const local = await this.scanWithHashes();
    const state = await this.readState();

    await this.purgeDescopedKeys(local, state, manifest);

    const status = computeStatus({ local, manifest: remoteManifest, state, machineId: this.machineId });
    const pushed: LogicalKey[] = [
      ...status.summary.added,
      ...status.summary.modified,
    ];
    const deleted = [...status.summary.deleted];
    const pending = includePending ? await this.buildPending(status.items) : undefined;
    return {
      dryRun: true,
      pushed,
      deleted,
      skipped: status.summary.unchanged.length,
      manifestGeneration: status.manifestGeneration,
      conflicts: status.conflicts,
      ...(pending ? { pending } : {}),
    };
  }

  private async buildPending(items: DiffItem[]): Promise<PushPendingItem[]> {
    const targets = items
      .filter((i) => i.kind === "added" || i.kind === "modified" || i.kind === "deleted")
      .sort((x, y) => (x.logicalKey < y.logicalKey ? -1 : x.logicalKey > y.logicalKey ? 1 : 0));
    const out: PushPendingItem[] = [];
    let used = 0;
    for (const item of targets) {
      const key = item.logicalKey;
      const absPath = this.safeAbsPath(key);
      let changeDiff =
        absPath === null ? null : await this.computeLocalChangeDiff(key, absPath, PENDING_DIFF_PER_KEY);
      if (changeDiff && changeDiff.text.length > 0) {
        const bytes = Buffer.byteLength(changeDiff.text, "utf-8");
        if (used + bytes > PENDING_DIFF_TOTAL) {
          changeDiff = { ...changeDiff, text: "", pruned: true };
        } else {
          used += bytes;
        }
      }
      out.push({
        logicalKey: key,
        kind: item.kind as PushPendingItem["kind"],
        contentHash: item.kind === "deleted" ? null : item.localHash,
        changeDiff,
      });
    }
    return out;
  }

  /** CAS 충돌 시 재시도하며 push 수행. */
  private async runPushWithRetry(reasons?: ReasonInput[]): Promise<PushResult> {
    let lastErr: unknown;
    const reasonsAt = Date.now();
    for (let attempt = 0; attempt < MAX_CAS_RETRIES; attempt++) {
      try {
        return await this.runPush(reasons, reasonsAt);
      } catch (err) {
        if (err instanceof ManifestConflictError) {
          lastErr = err;
          // 지수 백오프 + 지터 — 동시 경합 시 thundering-herd/livelock 방지.
          const backoff = Math.min(2000, 100 * 2 ** attempt) + Math.floor(Math.random() * 100);
          this.logger?.warn(
            `[engine] push CAS 충돌 — ${backoff}ms 후 재시도 ${attempt + 1}/${MAX_CAS_RETRIES}`,
          );
          await delay(backoff);
          continue;
        }
        throw err;
      }
    }
    throw lastErr ?? new Error("push CAS 재시도 소진");
  }

  private async pushReasonsWithRetry(inputs: ReasonInput[]): Promise<ReasonsResult> {
    let lastErr: unknown;
    const at = Date.now();
    for (let attempt = 0; attempt < MAX_CAS_RETRIES; attempt++) {
      try {
        return await this.runPushReasons(inputs, false, at);
      } catch (err) {
        if (err instanceof ManifestConflictError) {
          lastErr = err;
          const backoff = Math.min(2000, 100 * 2 ** attempt) + Math.floor(Math.random() * 100);
          this.logger?.warn(
            `[engine] reasons CAS 충돌 — ${backoff}ms 후 재시도 ${attempt + 1}/${MAX_CAS_RETRIES}`,
          );
          await delay(backoff);
          continue;
        }
        throw err;
      }
    }
    throw lastErr ?? new Error("reasons CAS 재시도 소진");
  }

  private async runPushReasons(
    inputs: ReasonInput[],
    dryRun: boolean,
    at: number = Date.now(),
  ): Promise<ReasonsResult> {
    const remoteManifest = await this.manifestStore.read();
    const prepared = prepareReasonInputs(inputs, true);

    if (remoteManifest === null) {
      const missing = [...prepared.wanted.keys()].map((logicalKey) => ({
        logicalKey,
        code: "no-entry" as const,
      }));
      return {
        dryRun,
        recorded: [],
        unchanged: [],
        rejected: [...prepared.rejected, ...missing].sort((x, y) =>
          x.logicalKey < y.logicalKey ? -1 : x.logicalKey > y.logicalKey ? 1 : 0,
        ),
        manifestGeneration: null,
      };
    }

    const applied = await this.reasonStore.apply(
      remoteManifest,
      prepared.wanted,
      (_key, entry, wanted) => (wanted.contentHash === entry.contentHash ? null : "stale-hash"),
      !dryRun,
      at,
    );
    const outcome = {
      recorded: applied.outcome.recorded,
      unchanged: applied.outcome.unchanged,
      rejected: [...prepared.rejected, ...applied.outcome.rejected].sort((x, y) =>
        x.logicalKey < y.logicalKey ? -1 : x.logicalKey > y.logicalKey ? 1 : 0,
      ),
    };

    if (dryRun || outcome.recorded.length === 0) {
      return { dryRun, ...outcome, manifestGeneration: remoteManifest.manifestGeneration };
    }

    const written = await this.manifestStore.write(
      remoteManifest,
      remoteManifest.manifestGeneration,
      this.machineId,
    );
    await this.reasonStore.deleteReplaced(applied.replaced);
    return { dryRun, ...outcome, manifestGeneration: written.manifestGeneration };
  }

  /** push 1회 시도. CAS 실패 시 ManifestConflictError throw → 재시도 루프가 처리. */
  private async runPush(reasons?: ReasonInput[], reasonsAt: number = Date.now()): Promise<PushResult> {
    const remoteManifest = await this.manifestStore.read();
    const manifest: Manifest =
      remoteManifest ?? ManifestStore.empty(this.machineId);
    const expectedGeneration = remoteManifest
      ? remoteManifest.manifestGeneration
      : null;

    const local = await this.scanWithHashes();
    const state = await this.readState();

    const descoped = await this.purgeDescopedKeys(local, state, manifest);

    const status = computeStatus({
      local,
      manifest: remoteManifest,
      state,
      machineId: this.machineId,
    });

    const pushed: LogicalKey[] = [];
    const deleted: LogicalKey[] = [];
    let skipped = 0;

    const localMap = new Map<LogicalKey, LocalFileState>();
    for (const f of local) localMap.set(f.logicalKey, f);

    // settings.json / .mcp.json 라우팅 결과(정규화 콘텐츠/해시)를 미리 계산.
    const settingsOverride = await this.preparePushSettings(
      localMap,
      remoteManifest,
      state,
    );

    // 원자성 전략: blob 업로드(content-addressed, 멱등)와 매니페스트 in-memory 갱신을 먼저 하고,
    // 매니페스트 CAS 쓰기를 "커밋 지점" 으로 삼는다. 로컬 base 스냅샷/state 반영은 커밋 성공 후에만
    // 수행한다. 커밋 전 실패 → 원격/로컬 모두 무변경. 커밋 후 로컬 반영 실패 → 다음 실행이 자가복구.
    const postCommit: Array<() => Promise<void>> = [];
    const stateUpdates: Array<{ key: LogicalKey; remove: boolean; syncedHash: string; syncedGeneration: number }> = [];

    const uploadItems = status.items.filter(
      (i) => i.kind === "added" || i.kind === "modified",
    );
    const deleteItems = status.items.filter((i) => i.kind === "deleted");
    const convergedItems = status.items.filter((i) => i.kind === "converged");
    skipped = status.items.filter((i) => i.kind === "unchanged").length;

    // 업로드(네트워크 바운드)는 동시성 제한 병렬. upsertEntry/배열 push 는 동기 구간이라 안전.
    await mapLimit(uploadItems, IO_CONCURRENCY, async (item) => {
      const key = item.logicalKey;
      let content: Buffer | string;
      let contentHash: Sha256Hex;
      let size: number;
      let mtimeMs: number;
      if (isSettingsKey(key) || isClaudeJsonKey(key)) {
        const ov = settingsOverride.get(key);
        if (!ov) {
          skipped++;
          return;
        }
        content = ov.content;
        contentHash = ov.contentHash;
        size = ov.size;
        mtimeMs = Date.now();
      } else {
        const f = localMap.get(key);
        if (!f) {
          skipped++;
          return;
        }
        content = await fs.readFile(f.absPath);
        contentHash = f.contentHash;
        size = f.size;
        mtimeMs = f.mtimeMs;
      }
      await this.uploadBlob(key, content);
      // base 스냅샷은 postCommit 으로 지연되므로 이 시점의 값은 아직 직전 동기화본이다.
      // blob 과 base 가 모두 정규화폼이라 정규화 차이가 diff 로 새지 않는다.
      const baseForDiff = await this.readBaseSnapshotBuffer(key);
      // base 스냅샷과 직전 원격 엔트리가 어긋나면 diff 의 출발점이 실제 gen N 콘텐츠가 아니다.
      // 틀린 본문을 싣는 대신 diff 를 비워 "정보 없음" 으로 둔다 — advisory 라 push 는 막지 않는다.
      const baseUsable = isDiffBaseUsable(baseForDiff, manifest.entries[key]);
      if (!baseUsable) {
        this.logger?.warn(
          `[engine] changeDiff: base 스냅샷이 원격 엔트리와 불일치 — diff 를 남기지 않음 ${key} base=${baseForDiff === null ? "없음" : sha256(baseForDiff).slice(0, 8)} remote=${manifest.entries[key]?.contentHash.slice(0, 8)}`,
        );
      }
      const changeDiff = baseUsable
        ? computeChangeDiff(baseForDiff?.toString("utf-8") ?? null, content.toString("utf-8"), {
            maxBytes: MAX_DIFF_BYTES_PER_KEY,
            baseHash: null,
            contentHash,
            now: Date.now(),
          })
        : null;
      const entry = ManifestStore.upsertEntry(
        manifest,
        key,
        contentHash,
        size,
        mtimeMs,
        this.machineId,
        changeDiff,
      );
      const gen = entry.generation;
      const blobContent = content;
      postCommit.push(async () => {
        await this.writeBaseSnapshot(key, blobContent);
      });
      stateUpdates.push({ key, remove: false, syncedHash: contentHash, syncedGeneration: gen });
      pushed.push(key);
    });

    // 삭제(tombstone)는 네트워크 없는 동기 작업 — 순차 처리.
    const deletedEffective = new Set<LogicalKey>();
    for (const item of deleteItems) {
      const key = item.logicalKey;
      const generationBefore = manifest.entries[key]?.generation;
      const baseForDiff = await this.readBaseSnapshotBuffer(key);
      const deleteDiff = isDiffBaseUsable(baseForDiff, manifest.entries[key])
        ? computeChangeDiff(baseForDiff?.toString("utf-8") ?? null, null, {
            maxBytes: MAX_DIFF_BYTES_PER_KEY,
            baseHash: null,
            contentHash: "",
            now: Date.now(),
          })
        : null;
      const entry = ManifestStore.tombstoneEntry(manifest, key, this.machineId, deleteDiff);
      postCommit.push(async () => {
        await this.removeBaseSnapshot(key);
      });
      if (entry) {
        if (entry.generation !== generationBefore) deletedEffective.add(key);
        stateUpdates.push({ key, remove: false, syncedHash: "", syncedGeneration: entry.generation });
      } else {
        stateUpdates.push({ key, remove: true, syncedHash: "", syncedGeneration: 0 });
      }
      deleted.push(key);
    }

    // de-scope 키: manifest 는 위 purge 가 in-memory 로 이미 scopeExcluded 마킹함.
    // base 스냅샷·state 엔트리 제거는 커밋(CAS 쓰기) 성공 후로 지연한다(원자성 — 재시도·dry-run 무해).
    for (const key of descoped) {
      postCommit.push(async () => {
        await this.removeBaseSnapshot(key);
      });
      stateUpdates.push({ key, remove: true, syncedHash: "", syncedGeneration: 0 });
    }

    let reasonsOutcome: ReasonsOutcome | undefined;
    if (reasons !== undefined && reasons.length > 0) {
      const prepared = prepareReasonInputs(reasons, false);
      const effective = new Set<LogicalKey>([...pushed, ...deletedEffective]);
      const applied = await this.reasonStore.apply(
        manifest,
        prepared.wanted,
        (key) => (effective.has(key) ? null : "not-pushed"),
        true,
        reasonsAt,
      );
      reasonsOutcome = {
        recorded: applied.outcome.recorded,
        unchanged: applied.outcome.unchanged,
        rejected: [...prepared.rejected, ...applied.outcome.rejected].sort((x, y) =>
          x.logicalKey < y.logicalKey ? -1 : x.logicalKey > y.logicalKey ? 1 : 0,
        ),
      };
      if (applied.replaced.length > 0) {
        postCommit.push(() => this.reasonStore.deleteReplaced(applied.replaced));
      }
    }

    // 변경/삭제/수렴 모두 없으면 매니페스트 쓰기 생략(멱등).
    if (pushed.length === 0 && deleted.length === 0 && convergedItems.length === 0 && descoped.length === 0) {
      return {
        dryRun: false,
        pushed,
        deleted,
        skipped,
        manifestGeneration: manifest.manifestGeneration,
        conflicts: status.conflicts,
        ...(reasonsOutcome ? { reasons: reasonsOutcome } : {}),
      };
    }

    // 커밋 지점: 매니페스트 CAS 쓰기. push/delete 가 있을 때만 원격 반영.
    // write() 는 entries 를 건드리지 않으므로 prune 은 반드시 그 호출 전에 돌아야 반영된다.
    pruneChangeDiffs(manifest, MAX_TOTAL_DIFF_BYTES);
    let writtenGeneration = manifest.manifestGeneration;
    if (pushed.length > 0 || deleted.length > 0 || descoped.length > 0) {
      const written = await this.manifestStore.write(
        manifest,
        expectedGeneration,
        this.machineId,
      );
      writtenGeneration = written.manifestGeneration;
    }

    // 커밋 이후 로컬 watermark 반영.
    const nextState: SyncState = { ...state };
    for (const thunk of postCommit) await thunk();
    for (const su of stateUpdates) {
      if (su.remove) {
        delete nextState[su.key];
      } else {
        nextState[su.key] = { syncedHash: su.syncedHash, syncedGeneration: su.syncedGeneration };
      }
    }
    // 수렴 항목 watermark 전진(전송 없음).
    await this.advanceConverged(convergedItems, nextState);
    await this.writeState(nextState);

    return {
      dryRun: false,
      pushed,
      deleted,
      skipped,
      manifestGeneration: writtenGeneration,
      conflicts: status.conflicts,
      ...(reasonsOutcome ? { reasons: reasonsOutcome } : {}),
    };
  }

  /** settings.json push 시 원격 반영분(shared subset)을 산출. 충돌은 호출부에서 보고. */
  private async preparePushSettings(
    localMap: Map<LogicalKey, LocalFileState>,
    _remoteManifest: Manifest | null,
    _state: SyncState,
  ): Promise<Map<LogicalKey, { content: Buffer; contentHash: Sha256Hex; size: number }>> {
    const out = new Map<
      LogicalKey,
      { content: Buffer; contentHash: Sha256Hex; size: number }
    >();
    for (const [key, f] of localMap) {
      if (!isSettingsKey(key) && !isClaudeJsonKey(key)) continue;
      let rawText: string;
      try {
        rawText = await fs.readFile(f.absPath, "utf-8");
      } catch {
        continue;
      }
      const norm = isSettingsKey(key)
        ? normalizeSettingsForSync(rawText, this.config.home, this.settingsExclude())
        : normalizeClaudeJsonForSync(rawText, this.config.syncMcpServers, this.config.home);
      const content = Buffer.from(norm.text, "utf-8");
      out.set(key, { content, contentHash: norm.hash, size: norm.size });
    }
    return out;
  }

  /** blob 업로드: <base>/blobs/<sha256(logicalKey)>.age (armored 암호문). */
  private async uploadBlob(key: LogicalKey, plaintext: Buffer | string): Promise<void> {
    // gzip 압축(비동기, 이벤트루프 양보) 후 버전 매직 prepend → age 암호화. contentHash 는 평문 기준이라 영향 없음.
    const armored = await sealBlob(this.crypto, plaintext);
    await this.remote.putAtomic(`blobs/${blobName(key)}`, armored, this.machineId);
  }

  /** blob 다운로드+복호 → 평문 Buffer. 없으면 null. */
  private async downloadBlob(key: LogicalKey): Promise<Buffer | null> {
    const armored = await this.remote.getTextIfExists(`blobs/${blobName(key)}`);
    if (armored === null) return null;
    // CSZ1 매직이면 gzip 압축 blob → 매직 제거 후 해제. 아니면 레거시 비압축 blob 으로 그대로 반환(하위호환).
    return openBlob(this.crypto, armored);
  }

  // ── pull ────────────────────────────────────────────────────

  /** dryRun pull 계획. */
  private async planPull(): Promise<PullResult> {
    const { status, manifest, state } = await this.statusContext();
    const applied: LogicalKey[] = [
      ...status.summary.remoteAdded,
      ...status.summary.remoteModified,
    ];
    const removed = [...status.summary.remoteDeleted];
    const reasons = await this.collectReasons(
      manifest,
      [...applied, ...removed, ...status.conflicts.map((c) => c.logicalKey)],
      state,
    );
    return {
      dryRun: true,
      applied,
      removed,
      conflicts: status.conflicts,
      backupDir: null,
      ...(reasons ? { reasons } : {}),
    };
  }

  private inScopeRemoteItems(items: DiffItem[], manifest: Manifest): DiffItem[] {
    const homeRootKeys = new Set(Object.keys(this.config.homeRootTargets ?? {}));
    return items.filter(
      (i) =>
        (i.kind === "remoteAdded" || i.kind === "remoteModified") &&
        !manifest.entries[i.logicalKey]?.scopeExcluded &&
        (homeRootKeys.has(i.logicalKey) ||
          isKeyInScope(i.logicalKey, this.config.targets) ||
          (Boolean(this.config.skills_keyword) &&
            isSkillSubscribeKey(i.logicalKey, this.config.targets))),
    );
  }

  /** 원격 엔트리가 tombstone 없이 사라진 키 — 적용도 삭제도 하지 않으므로 눈에 띄게 남긴다. */
  private warnRemoteMissing(missingKeys: LogicalKey[]): void {
    if (missingKeys.length === 0) return;
    const head = missingKeys.slice(0, 5).join(", ");
    const tail = missingKeys.length > 5 ? ` 외 ${missingKeys.length - 5}건` : "";
    this.logger?.warn(
      `[engine] pull: 원격 매니페스트에 엔트리 부재 ${missingKeys.length}건 — 적용·삭제 모두 하지 않음: ${head}${tail}`,
    );
  }

  /** pull 1회 — fast-forward 적용 + tombstone 삭제 + 충돌 정책. 백업/롤백. */
  private async runPull(secondPass = false): Promise<PullResult> {
    if (!secondPass) this.createdDirs.clear();
    const remoteManifest = await this.manifestStore.read();
    if (remoteManifest === null) {
      // 원격 매니페스트 부재 → 적용할 것 없음.
      return { dryRun: false, applied: [], removed: [], conflicts: [], backupDir: null };
    }

    const local = await this.scanWithHashes();
    const state = await this.readState();
    const status = computeStatus({
      local,
      manifest: remoteManifest,
      state,
      machineId: this.machineId,
    });

    const scopedApply = this.inScopeRemoteItems(status.items, remoteManifest);
    const deferSettings =
      !secondPass &&
      this.reloadConfig !== undefined &&
      scopedApply.some((i) => isConfigJsonKey(i.logicalKey));
    const toApply = deferSettings
      ? scopedApply.filter((i) => !isSettingsKey(i.logicalKey))
      : scopedApply;
    const toRemove = status.items.filter((i) => i.kind === "remoteDeleted");
    const convergedItems = status.items.filter((i) => i.kind === "converged");

    this.warnRemoteMissing(status.summary.remoteMissing);

    if (toApply.length === 0 && toRemove.length === 0 && convergedItems.length === 0) {
      // 충돌만 있을 수 있음 — 정책 적용은 resolve 가 담당, pull 은 보고만.
      const conflictReasons = await this.collectReasons(
        remoteManifest,
        status.conflicts.map((c) => c.logicalKey),
        state,
      );
      return {
        dryRun: false,
        applied: [],
        removed: [],
        conflicts: status.conflicts,
        backupDir: null,
        ...(conflictReasons ? { reasons: conflictReasons } : {}),
      };
    }

    const runTs = this.makeRunTs();
    const backupRoot = path.join(this.backupsDir, runTs);
    const applied: LogicalKey[] = [];
    const removed: LogicalKey[] = [];
    const lateConflicts: ConflictItem[] = [];
    const nextState: SyncState = { ...state };
    // 롤백용 백업 매핑.
    const backedUp: Array<{ key: LogicalKey; absPath: string; backupPath: string | null }> = [];

    try {
      // 다운로드+적용(네트워크/IO 바운드)을 동시성 제한 병렬. 키별 nextState/배열 push 는 동기 구간이라 안전.
      await mapLimit(toApply, IO_CONCURRENCY, async (item) => {
        const key = item.logicalKey;
        const entry = remoteManifest.entries[key];
        if (!entry || entry.deleted) {
          this.logger?.warn(
            `[engine] pull: 원격 엔트리 부재/삭제로 적용 건너뜀 ${key}`,
          );
          return;
        }

        // 원격 키 경로 검증(탈출 방어). 유효하지 않으면 건너뜀.
        const absPath = this.safeAbsPath(key);
        if (absPath === null) return;

        const plain = await this.downloadBlob(key);
        if (plain === null) {
          this.logger?.warn(`[engine] pull: blob 부재로 건너뜀 ${key}`);
          return;
        }

        const backupPath = await this.backupFile(absPath, key, backupRoot);
        backedUp.push({ key, absPath, backupPath });

        if (isSettingsKey(key)) {
          const conflict = await this.applyPullSettings(
            key,
            absPath,
            plain,
            entry,
            item.localHash,
            nextState,
          );
          if (conflict !== null) {
            lateConflicts.push(conflict);
            return;
          }
        } else if (isClaudeJsonKey(key)) {
          await this.applyPullClaudeJson(key, absPath, plain, entry, nextState);
        } else {
          await this.atomicWriteFile(absPath, plain);
          await this.writeBaseSnapshot(key, plain);
          nextState[key] = {
            syncedHash: entry.contentHash,
            syncedGeneration: entry.generation,
          };
        }
        applied.push(key);
      });

      await mapLimit(toRemove, IO_CONCURRENCY, async (item) => {
        const key = item.logicalKey;
        const entry = remoteManifest.entries[key];
        if (!entry) return;
        const absPath = this.safeAbsPath(key);
        if (absPath === null) return;
        const backupPath = await this.backupFile(absPath, key, backupRoot);
        backedUp.push({ key, absPath, backupPath });

        await this.deleteLocalFile(absPath);
        await this.removeBaseSnapshot(key);
        nextState[key] = {
          syncedHash: "",
          syncedGeneration: entry.generation,
        };
        removed.push(key);
      });

      // 수렴(converged) 항목은 전송 없이 base/state watermark 만 전진(거짓 충돌 방지).
      await this.advanceConverged(convergedItems, nextState);

      await this.writeState(nextState);
    } catch (err) {
      // 롤백: 백업본 복원.
      this.logger?.error(`[engine] pull 적용 중 오류 — 롤백 시도: ${String((err as Error).message)}`);
      await this.rollback(backedUp);
      throw err;
    }
    await this.removeEmptyParents(removed);

    const hadBackup = backedUp.some((b) => b.backupPath !== null);
    const conflicts = [...status.conflicts, ...lateConflicts];
    const reasons = await this.collectReasons(
      remoteManifest,
      [...applied, ...removed, ...conflicts.map((c) => c.logicalKey)],
      state,
    );
    const result: PullResult = {
      dryRun: false,
      applied,
      removed,
      conflicts,
      backupDir: hadBackup ? backupRoot : null,
      ...(reasons ? { reasons } : {}),
    };

    if (
      !secondPass &&
      this.reloadConfig &&
      applied.some(
        (k) =>
          isConfigJsonKey(k) ||
          (Boolean(this.config.skills_keyword) && k.startsWith(".claude/skills/")),
      )
    ) {
      let reloaded: Config;
      try {
        reloaded = await this.reloadConfig();
      } catch (err) {
        // 방금 pull 한 config 가 malformed(JSON/스키마 위반)면 reload 가 throw 한다.
        // pass1 은 이미 커밋됐으므로 throw 로 전체를 실패시키지 말고, 2-pass 를 건너뛰고
        // pass1 결과를 반환한다(새 include 는 다음 sync 에서 반영 — 1-cycle 지연 폴백).
        this.logger?.warn(
          `[engine] config reload 실패 — same-cycle adoption 건너뜀(다음 sync 에서 반영): ${String((err as Error).message)}`,
        );
        return result;
      }
      // targets 와 settingsExclude 만 채택한다. home/stateDir/remote 등 머신 로컬·생성자 baked 경로는 그대로 두어
      // pass2 가 옛 remote/경로와 일관되게 동작하도록 한다(full-replace 시 baked-path 발산 위험 회피).
      this.config = {
        ...this.config,
        targets: reloaded.targets,
        settingsExclude: reloaded.settingsExclude,
      };
      const second = await this.runPull(true);
      const mergedReasons = { ...second.reasons, ...result.reasons };
      return {
        dryRun: false,
        applied: [...result.applied, ...second.applied],
        removed: [...result.removed, ...second.removed],
        conflicts: second.conflicts,
        backupDir: result.backupDir ?? second.backupDir,
        ...(Object.keys(mergedReasons).length > 0 ? { reasons: mergedReasons } : {}),
      };
    }
    return result;
  }

  private async wipeRemoteData(): Promise<void> {
    const manifestFullPath = `${this.config.remote.remoteBaseDir.replace(/\/+$/, "")}/${MANIFEST_FILE}`;
    await this.remote.deleteFile(manifestFullPath);
    const blobs = await this.remote.list("blobs");
    await mapLimit(
      blobs.filter((e) => e.type === "file"),
      IO_CONCURRENCY,
      (e) => this.remote.deleteFile(`blobs/${e.basename}`),
    );
    // keyparams.json 은 의도적으로 보존 — 삭제 시 vault 복호 불능.
  }

  private async resetLocalState(): Promise<void> {
    await this.writeState({});
    await fs.rm(this.baseDir, { recursive: true, force: true });
  }

  private async runForceDownload(): Promise<PullResult> {
    this.createdDirs.clear();
    const remoteManifest = await this.manifestStore.read();
    const local = await this.scanWithHashes();
    const runTs = this.makeRunTs();
    const backupRoot = path.join(this.backupsDir, runTs);
    const applied: LogicalKey[] = [];
    const removed: LogicalKey[] = [];
    const nextState: SyncState = {};
    const backedUp: Array<{ key: LogicalKey; absPath: string; backupPath: string | null }> = [];
    const remoteKeys = new Set<LogicalKey>();

    try {
      if (remoteManifest) {
        const homeRootKeysForce = new Set(Object.keys(this.config.homeRootTargets ?? {}));
        const entries = Object.entries(remoteManifest.entries).filter(
          ([k, e]) =>
            !e.deleted &&
            !e.scopeExcluded &&
            (homeRootKeysForce.has(k) ||
              isKeyInScope(k, this.config.targets) ||
              (Boolean(this.config.skills_keyword) && isSkillSubscribeKey(k, this.config.targets))),
        );
        const applyEntry = async ([key, entry]: [string, FileEntry]): Promise<void> => {
          remoteKeys.add(key as LogicalKey);
          const absPath = this.safeAbsPath(key as LogicalKey);
          if (absPath === null) return;
          const plain = await this.downloadBlob(key as LogicalKey);
          if (plain === null) {
            this.logger?.warn(`[engine] force-down: blob 부재 ${key}`);
            return;
          }
          const backupPath = await this.backupFile(absPath, key as LogicalKey, backupRoot);
          backedUp.push({ key: key as LogicalKey, absPath, backupPath });
          // .claude.json·settings.json 은 로컬 전용 키(로그인 identity·머신고유 설정) 보존 머지.
          // 그 외 파일은 원격 raw 로 덮어쓴다.
          if (isClaudeJsonKey(key as LogicalKey)) {
            await this.applyPullClaudeJson(key as LogicalKey, absPath, plain, entry, nextState);
          } else if (isSettingsKey(key as LogicalKey)) {
            await this.applyForceDownSettings(
              key as LogicalKey,
              absPath,
              await this.readTextFile(absPath),
              plain,
              entry,
              nextState,
            );
          } else {
            await this.atomicWriteFile(absPath, plain);
            await this.writeBaseSnapshot(key as LogicalKey, plain);
            nextState[key as LogicalKey] = {
              syncedHash: entry.contentHash,
              syncedGeneration: entry.generation,
            };
          }
          applied.push(key as LogicalKey);
        };
        const isSettingsEntry = ([k]: [string, FileEntry]): boolean => isSettingsKey(k as LogicalKey);
        await mapLimit(entries.filter((e) => !isSettingsEntry(e)), IO_CONCURRENCY, applyEntry);
        let keepLocalSettings = false;
        if (this.reloadConfig && applied.some((k) => isConfigJsonKey(k))) {
          try {
            const reloaded = await this.reloadConfig();
            this.config = { ...this.config, settingsExclude: reloaded.settingsExclude };
          } catch (err) {
            keepLocalSettings = true;
            this.logger?.warn(
              `[engine] force-down: config reload 실패 — settings.json 적용 건너뜀 err=${String((err as Error).message)}`,
            );
          }
        }
        const settingsEntries = entries.filter(isSettingsEntry);
        if (keepLocalSettings) {
          for (const [k] of settingsEntries) remoteKeys.add(k as LogicalKey);
        } else {
          await mapLimit(settingsEntries, IO_CONCURRENCY, applyEntry);
        }
      }

      // 미러 삭제: 원격에 없는 로컬 관리 파일 제거.
      const toDelete = local.filter((f) => !remoteKeys.has(f.logicalKey));
      await mapLimit(toDelete, IO_CONCURRENCY, async (f) => {
        const absPath = this.safeAbsPath(f.logicalKey);
        if (absPath === null) return;
        const backupPath = await this.backupFile(absPath, f.logicalKey, backupRoot);
        backedUp.push({ key: f.logicalKey, absPath, backupPath });
        await this.deleteLocalFile(absPath);
        await this.removeBaseSnapshot(f.logicalKey);
        removed.push(f.logicalKey);
      });

      await this.writeState(nextState);
    } catch (err) {
      this.logger?.error(
        `[engine] force-down 중 오류 — 롤백: ${String((err as Error).message)}`,
      );
      await this.rollback(backedUp);
      throw err;
    }
    await this.removeEmptyParents(removed);

    const hadBackup = backedUp.some((b) => b.backupPath !== null);
    return {
      dryRun: false,
      applied,
      removed,
      conflicts: [],
      backupDir: hadBackup ? backupRoot : null,
    };
  }

  /** settings.json pull: 원격 채택(로컬고유키 보존). scan 뒤 바뀐 로컬은 3-way 머지, 불가하면 충돌 반환. */
  private async applyPullSettings(
    key: LogicalKey,
    absPath: string,
    remotePlain: Buffer,
    entry: FileEntry,
    scannedHash: Sha256Hex | null,
    nextState: SyncState,
  ): Promise<ConflictItem | null> {
    const localRaw = await this.readTextFile(absPath);
    const localHash =
      localRaw === null
        ? null
        : normalizeSettingsForSync(localRaw, this.config.home, this.settingsExclude()).hash;
    if (localHash === scannedHash) {
      await this.applyForceDownSettings(key, absPath, localRaw, remotePlain, entry, nextState);
      return null;
    }

    const localReal = localRaw === null ? null : this.parseJson(localRaw);
    const baseShared = await this.readBaseSnapshotJson(key);
    if (localReal !== null && baseShared !== null) {
      const remoteShared = this.parseJson(remotePlain.toString("utf-8")) ?? {};
      const { merged, hasConflict } = this.mergeSettings(localReal, remoteShared, baseShared);
      if (!hasConflict) {
        await this.adoptSettings(key, absPath, localReal, merged, remotePlain, entry, nextState);
        return null;
      }
    }
    return toConflictItem(key, localHash, entry);
  }

  private async applyForceDownSettings(
    key: LogicalKey,
    absPath: string,
    localRaw: string | null,
    remotePlain: Buffer,
    entry: FileEntry,
    nextState: SyncState,
  ): Promise<void> {
    const localReal = (localRaw === null ? null : this.parseJson(localRaw)) ?? {};
    const remoteShared = this.parseJson(remotePlain.toString("utf-8")) ?? {};
    const localObj = tokenizeHome(localReal, this.config.home) as Record<string, unknown>;
    const { merged } = this.mergeSettings(localReal, remoteShared, localObj);
    await this.adoptSettings(key, absPath, localReal, merged, remotePlain, entry, nextState);
  }

  private mergeSettings(
    localReal: Record<string, unknown>,
    remoteShared: Record<string, unknown>,
    baseShared: Record<string, unknown>,
  ): SettingsMergeResult {
    const localObj = tokenizeHome(localReal, this.config.home) as Record<string, unknown>;
    return threeWayMerge(localObj, remoteShared, baseShared, this.settingsExclude());
  }

  private async adoptSettings(
    key: LogicalKey,
    absPath: string,
    localReal: Record<string, unknown>,
    merged: Record<string, unknown>,
    remotePlain: Buffer,
    entry: FileEntry,
    nextState: SyncState,
  ): Promise<void> {
    const mergedReal = restoreHome(merged, this.config.home, localReal);
    await this.atomicWriteFile(absPath, JSON.stringify(mergedReal, null, 2));
    // base 스냅샷도 제외키를 뺀 상태로 남긴다. 다음 3-way 의 base 가 이 파일이다.
    await this.writeBaseSnapshot(key, this.normalizeSnapshot(key, remotePlain, ""));
    nextState[key] = { syncedHash: entry.contentHash, syncedGeneration: entry.generation };
  }

  // .claude.json pull 적용: 원격 mcpServers 만 로컬에 머지하되 mcpServers 외 나머지 키는 로컬 보존.
  private async applyPullClaudeJson(
    key: LogicalKey,
    absPath: string,
    remotePlain: Buffer,
    entry: FileEntry,
    nextState: SyncState,
  ): Promise<void> {
    const remoteContent = remotePlain.toString("utf-8");
    let localRaw: string | null;
    try {
      localRaw = await fs.readFile(absPath, "utf-8");
    } catch {
      localRaw = null;
    }
    const mergedText = mergeClaudeJsonForPull(localRaw, remoteContent, this.config.syncMcpServers, this.config.home);
    await this.atomicWriteFile(absPath, mergedText);
    // base 스냅샷은 원격 반영분(mcpServers-only 정규화)을 보관해 다음 scan 의 base 로 사용.
    await this.writeBaseSnapshot(key, remoteContent);
    nextState[key] = {
      syncedHash: entry.contentHash,
      syncedGeneration: entry.generation,
    };
  }

  // ── de-scope purge ─────────────────────────────────────────

  /**
   * de-scope 키를 in-memory manifest 에 scopeExcluded:true 로 마킹만 하고 마킹된 키 목록을 반환한다.
   * classifyKey 가 이 플래그로 단락해 out-of-scope 키를 "deleted"(tombstone) 로 오분류하지 않게 한다.
   * base 스냅샷·state 엔트리 제거는 커밋-지점 원자성을 위해 caller(runPush)의 post-commit 으로 지연한다
   * — 부작용이 없어 planPush(dry-run)에서도 로컬 상태를 파괴하지 않는다.
   * local 스캔에 없고 state 에 잔존하는 키 = de-scope 후보.
   * marker 모드 스킬 키는 스코프가 로컬 FS 파생(resolveSkillsInclude)이라 dir 삭제가 유일한
   * 삭제 채널이다. 그 키가 디스크에서도 사라졌으면(isDeletedOnDisk) 마킹을 생략해 classifyKey
   * 가 "deleted" 로 분류하게 하고, 파일이 남아 있으면(마커 제거 등 unpublish) 기존대로 마킹한다.
   * 비스킬 키는 config 로 스코프를 줄인 머신별 opt-out 이 정당하므로 FS 판정을 적용하지 않는다.
   */
  private async purgeDescopedKeys(
    local: LocalFileState[],
    state: SyncState,
    manifest: Manifest,
  ): Promise<LogicalKey[]> {
    const localKeys = new Set(local.map((f) => f.logicalKey));
    const homeRootKeys = new Set(Object.keys(this.config.homeRootTargets ?? {}));
    const descoped: LogicalKey[] = [];

    for (const key of Object.keys(state) as LogicalKey[]) {
      if (localKeys.has(key)) continue;
      if (homeRootKeys.has(key)) continue;
      if (isKeyInScope(key, this.config.targets)) continue;

      const markerSkill =
        Boolean(this.config.skills_keyword) &&
        isSkillSubscribeKey(key, this.config.targets);
      if (markerSkill && (await this.isDeletedOnDisk(key))) continue;

      if (manifest.entries[key] && !manifest.entries[key].deleted) {
        manifest.entries[key] = { ...manifest.entries[key], scopeExcluded: true };
        descoped.push(key);
      }
    }

    return descoped;
  }

  /**
   * 로컬 파일이 실제로 사라졌는지 판정한다. 삭제로 보는 유일한 조건은 stat 이 ENOENT 인 경우다.
   * safeAbsPath 가 null(경로 이탈)이거나 권한·IO 오류, 경로에 디렉터리가 있는 비정상 상태는
   * 모두 false 를 돌려 de-scope 경로로 보낸다 — 불확실성을 삭제 전파로 승격하지 않는다.
   */
  private async isDeletedOnDisk(key: LogicalKey): Promise<boolean> {
    const absPath = this.safeAbsPath(key);
    if (absPath === null) return false;
    try {
      await fs.stat(absPath);
      return false;
    } catch (err) {
      return (err as NodeJS.ErrnoException).code === "ENOENT";
    }
  }

  // ── resolve ─────────────────────────────────────────────────

  /** dryRun resolve 계획. */
  private async loadConflictContext(): Promise<{
    remoteManifest: Manifest | null;
    state: SyncState;
    status: SyncStatus;
  }> {
    const remoteManifest = await this.manifestStore.read();
    const local = await this.scanWithHashes();
    const state = await this.readState();
    const status = computeStatus({
      local,
      manifest: remoteManifest,
      state,
      machineId: this.machineId,
    });
    return { remoteManifest, state, status };
  }

  private async planResolve(
    policy: ResolvePolicy,
    keys?: string[],
  ): Promise<ResolveResult> {
    const { remoteManifest, state, status } = await this.loadConflictContext();
    const targets = this.selectConflicts(status.conflicts, keys);
    const preview: ResolvePreviewItem[] = [];
    const previewReasons = await this.collectReasons(
      remoteManifest,
      targets.map((c) => c.logicalKey),
      state,
    );

    for (const conflict of targets) {
      const key = conflict.logicalKey;
      const entry = remoteManifest?.entries[key];
      if (!entry) continue;

      const absPath = this.safeAbsPath(key);
      if (absPath === null) continue;

      const mid = sanitizeToken(conflict.remoteMachineId);
      const gen = sanitizeToken(conflict.remoteGeneration);
      let sidecarPath: string | null = entry.deleted
        ? `${absPath}${CONFLICT_SIDECAR_INFIX}deleted-${mid}-${gen}`
        : `${absPath}${CONFLICT_SIDECAR_INFIX}${mid}-${gen}`;
      if (!isWithinHome(this.config.home, sidecarPath)) sidecarPath = null;

      let plannedCopyPath: string | null;
      let mergeable: boolean | null = null;
      let conflictKeys: string[] = [];
      let copyPathUncertain = false;

      const effectivePolicy = isConfigJsonKey(key) ? "latest-wins" : policy;

      if (policy === "manual") {
        plannedCopyPath = null;
      } else if (effectivePolicy === "preserve-both") {
        plannedCopyPath = sidecarPath;
      } else if (effectivePolicy === "merge") {
        if (!isSettingsKey(key) || entry.deleted) {
          plannedCopyPath = sidecarPath;
        } else {
          let remotePlain: Buffer | null;
          try {
            remotePlain = await this.downloadBlob(key);
          } catch {
            remotePlain = null;
          }

          if (remotePlain === null) {
            mergeable = null;
            plannedCopyPath = null;
            copyPathUncertain = true;
          } else {
            if (sha256(remotePlain) !== entry.contentHash) {
              this.logger?.warn(`[engine] planResolve: blob 해시 불일치 ${key}`);
            }
            const remoteShared = this.parseJson(remotePlain.toString("utf-8"));
            const localReal = await this.readJsonFile(absPath);
            if (remoteShared !== null && localReal !== null) {
              const home = this.config.home;
              const localObj = home
                ? (tokenizeHome(localReal, home) as Record<string, unknown>)
                : localReal;
              const baseShared = (await this.readBaseSnapshotJson(key)) ?? {};
              const mergeResult = threeWayMerge(
                localObj,
                remoteShared,
                baseShared,
                this.settingsExclude(),
              );
              mergeable = !mergeResult.hasConflict;
              conflictKeys = mergeResult.conflictKeys;
              plannedCopyPath = mergeable ? null : sidecarPath;
            } else {
              mergeable = false;
              plannedCopyPath = sidecarPath;
            }
          }
        }
      } else {
        // latest-wins / ours: sidecar 를 만들지 않음.
        plannedCopyPath = null;
      }

      preview.push({
        logicalKey: key,
        deletionConflict: conflict.isDeletionConflict,
        localHash: conflict.localHash,
        remoteHash: conflict.remoteHash,
        remoteMachineId: conflict.remoteMachineId,
        remoteGeneration: conflict.remoteGeneration,
        plannedCopyPath,
        copyPathUncertain,
        mergeable,
        conflictKeys,
        remoteChangeDiff: conflict.remoteChangeDiff ?? null,
        localChangeDiff: await this.computeLocalChangeDiff(key, absPath),
        ...(previewReasons?.[key] ? { remoteReasons: previewReasons[key] } : {}),
      });
    }

    return {
      policy,
      resolved: targets.map((c) => c.logicalKey),
      conflictCopies: [],
      backupDir: null,
      preview,
    };
  }

  /** resolve 1회. preserve-both/latest-wins/manual 정책 적용. */
  private async runResolve(policy: ResolvePolicy, keys?: string[]): Promise<ResolveResult> {
    const { remoteManifest, state, status } = await this.loadConflictContext();
    if (remoteManifest === null) {
      return {
        policy,
        resolved: [],
        conflictCopies: [],
        backupDir: null,
        ...(policy === "merge" ? { mergeFallbacks: [] } : {}),
      };
    }

    const targets = this.selectConflicts(status.conflicts, keys);
    if (targets.length === 0) {
      return {
        policy,
        resolved: [],
        conflictCopies: [],
        backupDir: null,
        ...(policy === "merge" ? { mergeFallbacks: [] } : {}),
      };
    }

    if (policy === "manual") {
      // manual 은 자동 처리 금지 — 충돌 목록만 반환(해소하지 않음).
      return {
        policy,
        resolved: [],
        conflictCopies: [],
        backupDir: null,
      };
    }

    const runTs = this.makeRunTs();
    const backupRoot = path.join(this.backupsDir, runTs);
    const resolved: LogicalKey[] = [];
    const conflictCopies: ConflictCopy[] = [];
    const mergeFallbacks: MergeFallback[] = [];
    const nextState: SyncState = { ...state };
    let hadBackup = false;
    let anyAdopted = false;
    const latestWinsDeleted: LogicalKey[] = [];

    for (const conflict of targets) {
      const key = conflict.logicalKey;
      const entry = remoteManifest.entries[key];
      if (!entry) continue;

      // 원격 키 경로 검증(탈출 방어).
      const absPath = this.safeAbsPath(key);
      if (absPath === null) continue;

      const effectivePolicy = isConfigJsonKey(key) ? "latest-wins" : policy;

      const fallbackWithSidecar = async (
        reason: MergeFallbackReason,
        conflictKeys: string[],
        remotePlainForSidecar: Buffer | null,
        missing?: string[],
      ): Promise<void> => {
        const copy = await this.writeConflictSidecar(key, absPath, entry, conflict, remotePlainForSidecar);
        if (copy) conflictCopies.push(copy);
        mergeFallbacks.push({
          logicalKey: key,
          reason,
          conflictKeys,
          ...(missing ? { missing } : {}),
        });
        resolved.push(key);
      };

      if (effectivePolicy === "merge") {
        if (!isSettingsKey(key) || entry.deleted) {
          await fallbackWithSidecar(entry.deleted ? "deleted" : "not-settings", [], null);
          continue;
        }

        const remotePlain = await this.downloadBlob(key);
        if (remotePlain === null) {
          this.logger?.warn(`[engine] resolve(merge): blob 부재 ${key}`);
          mergeFallbacks.push({ logicalKey: key, reason: "blob-missing", conflictKeys: [] });
          continue;
        }

        const remoteShared = this.parseJson(remotePlain.toString("utf-8"));
        if (remoteShared === null) {
          await fallbackWithSidecar("remote-unparseable", [], remotePlain);
          continue;
        }

        const localExists = await fs.access(absPath).then(() => true).catch(() => false);
        if (!localExists) {
          await fallbackWithSidecar("local-missing", [], remotePlain);
          continue;
        }

        let localRaw: Buffer;
        try {
          localRaw = await fs.readFile(absPath);
        } catch {
          await fallbackWithSidecar("local-unparseable", [], remotePlain);
          continue;
        }
        const localReal = this.parseJson(localRaw.toString("utf-8"));
        if (localReal === null) {
          await fallbackWithSidecar("local-unparseable", [], remotePlain);
          continue;
        }

        const home = this.config.home;
        const localObj = home
          ? (tokenizeHome(localReal, home) as Record<string, unknown>)
          : localReal;
        const baseShared = (await this.readBaseSnapshotJson(key)) ?? {};

        const mergeResult = threeWayMerge(
          localObj,
          remoteShared,
          baseShared,
          this.settingsExclude(),
        );
        if (mergeResult.hasConflict) {
          await fallbackWithSidecar("leaf-conflict", mergeResult.conflictKeys, remotePlain);
          continue;
        }

        const prereq = checkInstallPrereqs(
          mergeResult.merged,
          path.join(this.config.home, ".claude", "plugins"),
        );
        if (!prereq.ok) {
          await fallbackWithSidecar("install-prereq", [], remotePlain, prereq.missing);
          continue;
        }

        const backupPath = await this.backupFile(absPath, key, backupRoot, localRaw);
        if (backupPath !== null) hadBackup = true;

        const currentLocalHash = await hashFile(absPath);
        if (currentLocalHash !== sha256(localRaw)) {
          this.logger?.warn(
            `[engine] resolve(merge): 병합 입력 캡처 이후 로컬 변경 감지, 쓰기 취소 ${key}`,
          );
          await fallbackWithSidecar("adopt-failed", [], remotePlain);
          continue;
        }

        const mergedReal = restoreHome(mergeResult.merged, home, localReal);
        const prevStateEntry = nextState[key];
        try {
          await this.atomicWriteFile(absPath, JSON.stringify(mergedReal, null, 2));
          await this.writeBaseSnapshot(key, remotePlain);
          nextState[key] = {
            syncedHash: entry.contentHash,
            syncedGeneration: entry.generation,
          };
        } catch (err) {
          if (backupPath !== null) {
            await this.rollback([{ key, absPath, backupPath }]);
          }
          if (prevStateEntry === undefined) delete nextState[key];
          else nextState[key] = prevStateEntry;
          await fallbackWithSidecar("adopt-failed", [], remotePlain);
          this.logger?.warn(
            `[engine] resolve(merge): 쓰기 실패 롤백 ${key}: ${String((err as Error).message)}`,
          );
          continue;
        }

        resolved.push(key);
        anyAdopted = true;
        continue;
      }

      if (effectivePolicy === "preserve-both") {
        // 양쪽 보존: 로컬 유지 + 원격 의도를 사본/마커로 기록(멱등 — 동일 사본 있으면 재기록 생략).
        const copy = await this.writeConflictSidecar(key, absPath, entry, conflict, null);
        if (copy) conflictCopies.push(copy);
        // base/state 갱신은 보류 — 사용자가 수동 정리 후 push 하도록.
        resolved.push(key);
        continue;
      }

      if (effectivePolicy === "ours") {
        if (entry.deleted) {
          delete nextState[key];
          await this.removeBaseSnapshot(key);
        } else {
          const remotePlain = await this.downloadBlob(key);
          if (remotePlain === null) {
            this.logger?.warn(`[engine] resolve(ours): blob 부재 ${key}`);
            continue;
          }
          await this.writeBaseSnapshot(key, remotePlain);
          nextState[key] = {
            syncedHash: entry.contentHash,
            syncedGeneration: entry.generation,
          };
        }
        resolved.push(key);
        continue;
      }

      // latest-wins: 충돌 시 원격을 무조건 채택.
      const backupPath = await this.backupFile(absPath, key, backupRoot);
      if (backupPath !== null) hadBackup = true;

      if (entry.deleted) {
        await this.deleteLocalFile(absPath);
        await this.removeBaseSnapshot(key);
        nextState[key] = { syncedHash: "", syncedGeneration: entry.generation };
        latestWinsDeleted.push(key);
      } else {
        const remotePlain = await this.downloadBlob(key);
        if (remotePlain === null) {
          this.logger?.warn(`[engine] resolve(latest-wins): blob 부재 ${key}`);
          continue;
        }
        // .claude.json·settings.json 은 raw 로 덮으면 로그인 identity·머신고유 설정·
        // settingsExclude 키가 사라진다. forceDownload 와 같은 remote-wins 머지를 쓴다.
        if (isClaudeJsonKey(key)) {
          await this.applyPullClaudeJson(key, absPath, remotePlain, entry, nextState);
        } else if (isSettingsKey(key)) {
          await this.applyForceDownSettings(
            key,
            absPath,
            await this.readTextFile(absPath),
            remotePlain,
            entry,
            nextState,
          );
        } else {
          await this.atomicWriteFile(absPath, remotePlain);
          await this.writeBaseSnapshot(key, remotePlain);
          nextState[key] = {
            syncedHash: entry.contentHash,
            syncedGeneration: entry.generation,
          };
        }
      }
      resolved.push(key);
      if (isConfigJsonKey(key)) anyAdopted = true;
    }

    if (policy === "latest-wins" || policy === "ours" || anyAdopted) {
      await this.writeState(nextState);
    }
    await this.removeEmptyParents(latestWinsDeleted);

    return {
      policy,
      resolved,
      conflictCopies,
      backupDir: hadBackup ? backupRoot : null,
      ...(policy === "merge" ? { mergeFallbacks } : {}),
    };
  }

  /** 충돌 목록에서 keys 로 필터(생략 시 전체). */
  private selectConflicts(conflicts: ConflictItem[], keys?: string[]): ConflictItem[] {
    if (keys === undefined || keys.length === 0) return conflicts;
    const set = new Set(keys);
    return conflicts.filter((c) => set.has(c.logicalKey));
  }

  // ── 파일 입출력 유틸 ────────────────────────────────────────

  /** 로컬 원자적 쓰기: 같은 디렉터리에 tmp 작성 → rename. 부모 mkdir -p. */
  private async atomicWriteFile(absPath: string, data: Buffer | string): Promise<void> {
    const dir = path.dirname(absPath);
    let missing: string | null = null;
    for (let d = dir; ; d = path.dirname(d)) {
      if (await fs.stat(d).then(() => true, () => false)) break;
      missing = d;
      if (path.dirname(d) === d) break;
    }
    await fs.mkdir(dir, { recursive: true });
    if (missing !== null) this.createdDirs.add(missing);
    const tmpPath = path.join(
      dir,
      `.${path.basename(absPath)}.tmp.${this.machineId}.${process.pid}.${atomicWriteSeq++}`,
    );
    // 임시파일에 쓰고 fsync 후 rename → 전원손실/크래시 시 0바이트/부분파일 방지.
    const fh = await fs.open(tmpPath, "w");
    try {
      await fh.writeFile(data);
      await fh.sync();
    } finally {
      await fh.close();
    }
    await fs.rename(tmpPath, absPath);
    // 부모 디렉터리 fsync 로 rename 영속화. 일부 FS/Windows 는 미지원 → best-effort.
    try {
      const dh = await fs.open(dir, "r");
      try {
        await dh.sync();
      } finally {
        await dh.close();
      }
    } catch {
      // 디렉터리 fsync 미지원 — 무시.
    }
  }

  /** 로컬 파일 삭제. 없으면 무시(멱등). */
  private async deleteLocalFile(absPath: string): Promise<void> {
    try {
      await fs.unlink(absPath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
  }

  private cleanupRoots(): Set<string> {
    const skillsRoot = ".claude/skills";
    const marker = Boolean(this.config.skills_keyword);
    const roots = new Set<string>();
    for (const pattern of this.config.targets.include) {
      const segs = pattern.split("/");
      const globAt = segs.findIndex((seg) => /[*?[\]{}()!]/.test(seg));
      let base = (globAt < 0 ? segs.slice(0, -1) : segs.slice(0, globAt)).join("/");
      if (marker && (base === skillsRoot || base.startsWith(`${skillsRoot}/`))) base = skillsRoot;
      if (base !== "") roots.add(base);
    }
    if (marker) roots.add(skillsRoot);
    return roots;
  }

  private async removeEmptyParents(keys: LogicalKey[], limitTo?: Set<string>): Promise<void> {
    try {
      if (keys.length === 0) return;
      const roots = this.cleanupRoots();
      const insideRoot = (d: string) => [...roots].some((r) => d.startsWith(`${r}/`));
      const underCreated = (abs: string) =>
        [...(limitTo ?? [])].some((c) => {
          const rel = path.relative(c, abs);
          return !rel.startsWith("..") && !path.isAbsolute(rel);
        });
      const dirs = [...new Set(keys.map((k) => path.posix.dirname(k)))].sort(
        (a, b) => b.split("/").length - a.split("/").length,
      );
      for (let d of dirs) {
        while (d !== "." && !roots.has(d) && insideRoot(d)) {
          const abs = this.safeAbsPath(d as LogicalKey);
          if (abs === null) break;
          if (limitTo && !underCreated(abs)) break;
          const st = await fs.lstat(abs).catch(() => null);
          if (st === null || !st.isDirectory() || st.isSymbolicLink()) break;
          if (!(await fs.rmdir(abs).then(() => true, () => false))) break;
          this.logger?.info(`[engine] SyncEngine.removeEmptyParents 빈 폴더 삭제 dir=${d}`);
          d = path.posix.dirname(d);
        }
      }
    } catch (err) {
      this.logger?.warn(
        `[engine] SyncEngine.removeEmptyParents 빈 폴더 정리 실패 err=${String((err as Error).message)}`,
      );
    }
  }

  // 원격 매니페스트에서 온 논리키를 검증하고 OS 절대경로로 변환한다(경로 탈출 방어).
  // 유효하지 않거나 home 밖이면 null 을 반환하여 호출부가 건너뛰게 한다.
  private safeAbsPath(key: LogicalKey): string | null {
    if (!isValidLogicalKey(key)) {
      this.logger?.warn(`[engine] 유효하지 않은 원격 논리키 무시: ${JSON.stringify(key)}`);
      return null;
    }
    const absPath = toOS(this.config.home, key);
    if (!isWithinHome(this.config.home, absPath)) {
      this.logger?.warn(`[engine] home 밖 경로 무시(탈출 방어): ${key}`);
      return null;
    }
    return absPath;
  }

  // converged(양측 동일 콘텐츠 수렴) 항목의 watermark 를 전송 없이 전진시킨다.
  // 이렇게 해야 다음 실행에서 stale base 로 인한 거짓 충돌이 생기지 않는다.
  private async advanceConverged(
    items: import("../types.js").DiffItem[],
    nextState: SyncState,
  ): Promise<LogicalKey[]> {
    const advanced: LogicalKey[] = [];
    for (const item of items) {
      if (item.kind !== "converged") continue;
      const key = item.logicalKey;
      if (item.localHash === null) {
        // 양측 동시 삭제로 수렴 → 추적 해제.
        await this.removeBaseSnapshot(key);
        delete nextState[key];
      } else {
        // 양측 동일 콘텐츠 → base/state 를 현재 콘텐츠로 전진(로컬 파일에서 스냅샷 갱신).
        const absPath = this.safeAbsPath(key);
        if (absPath !== null) {
          try {
            const content = await fs.readFile(absPath);
            await this.writeBaseSnapshot(key, this.normalizeSnapshot(key, content));
          } catch {
            // 로컬 파일을 읽지 못해도 state watermark 는 전진시킨다(다음 스캔에서 재평가).
          }
        }
        nextState[key] = {
          syncedHash: item.localHash,
          syncedGeneration: item.remoteGeneration ?? 0,
        };
      }
      advanced.push(key);
    }
    return advanced;
  }

  private async readTextFile(absPath: string): Promise<string | null> {
    try {
      return await fs.readFile(absPath, "utf-8");
    } catch {
      return null;
    }
  }

  /** JSON 파일 읽어 객체로. 없거나 파싱 실패 시 null. */
  private async readJsonFile(absPath: string): Promise<Record<string, unknown> | null> {
    const raw = await this.readTextFile(absPath);
    return raw === null ? null : this.parseJson(raw);
  }

  /** 문자열 JSON 파싱. plain 객체 아니면 null. */
  private parseJson(raw: string): Record<string, unknown> | null {
    try {
      const obj = JSON.parse(raw) as unknown;
      if (typeof obj === "object" && obj !== null && !Array.isArray(obj)) {
        return obj as Record<string, unknown>;
      }
      return null;
    } catch {
      return null;
    }
  }

  // ── base 스냅샷 ─────────────────────────────────────────────

  /** base 스냅샷 경로: <stateDir>/base/<sha256(logicalKey)>. */
  private baseSnapshotPath(key: LogicalKey): string {
    return path.join(this.baseDir, sha256(key));
  }

  /** base 스냅샷 기록(마지막 동기화 평문 보관). */
  private async writeBaseSnapshot(key: LogicalKey, data: Buffer | string): Promise<void> {
    await this.atomicWriteFile(this.baseSnapshotPath(key), data);
  }

  /** base 스냅샷 삭제. */
  private async removeBaseSnapshot(key: LogicalKey): Promise<void> {
    await this.deleteLocalFile(this.baseSnapshotPath(key));
  }

  /** base 스냅샷을 JSON 으로 읽기(settings 3-way base). 없으면 null. */
  private async readBaseSnapshotJson(key: LogicalKey): Promise<Record<string, unknown> | null> {
    const base = await this.readBaseSnapshotBuffer(key);
    return base === null ? null : this.parseJson(base.toString("utf-8"));
  }

  /** base 스냅샷 정규화 바이트. 없거나 읽기 실패면 null(diff 는 advisory 라 실패를 전파하지 않는다). */
  private async readBaseSnapshotBuffer(key: LogicalKey): Promise<Buffer | null> {
    let raw: Buffer;
    try {
      raw = await fs.readFile(this.baseSnapshotPath(key));
    } catch {
      return null;
    }
    if (!isSettingsKey(key) && !isClaudeJsonKey(key)) return raw;
    const canonical = this.normalizeSnapshot(key, raw, "");
    const synced = (await this.readState())[key]?.syncedHash;
    return sha256(canonical) === synced ? canonical : this.normalizeSnapshot(key, raw);
  }

  private normalizeSnapshot(key: LogicalKey, raw: Buffer, home?: string): Buffer {
    if (!isSettingsKey(key) && !isClaudeJsonKey(key)) return raw;
    return Buffer.from(this.normalizeForDiff(key, raw.toString("utf-8"), home), "utf-8");
  }

  /**
   * diff 비교용 정규화. settings.json·.claude.json 은 양쪽을 같은 정규화폼으로 맞춰야
   * 키 순서·들여쓰기·후행 개행 차이가 diff 잡음으로 새지 않는다.
   * base 스냅샷은 기록 경로마다 직렬화가 미세하게 달라(예: pull 경로는 후행 개행 없음)
   * 로컬만 정규화하면 어긋난다 — 양쪽 모두 이 함수를 통과시킨다.
   */
  /** settings.json 제외 키 경로. config 미지정 머신은 기본값을 쓴다. */
  private settingsExclude(): string[] {
    return this.config.settingsExclude ?? DEFAULT_SETTINGS_EXCLUDE;
  }

  private normalizeForDiff(key: LogicalKey, text: string, home: string = this.config.home): string {
    if (isSettingsKey(key)) {
      return normalizeSettingsForSync(text, home, this.settingsExclude()).text;
    }
    if (isClaudeJsonKey(key)) {
      return normalizeClaudeJsonForSync(text, this.config.syncMcpServers, home).text;
    }
    return text;
  }

  /**
   * 충돌 시점의 base→로컬 diff. 저장하지 않고 보고할 때마다 계산한다.
   * settings.json·.claude.json 은 base 스냅샷이 정규화폼이므로 로컬도 같은 정규화를 거쳐야
   * 키 순서·${HOME} 토큰 차이가 diff 로 새지 않는다.
   * 계산 불가(로컬 부재·base 부재·읽기 실패)면 null — 충돌 보고 자체를 막지 않는다.
   */
  private async computeLocalChangeDiff(
    key: LogicalKey,
    absPath: string,
    maxBytes: number = MAX_DIFF_BYTES_PER_KEY,
  ): Promise<ChangeDiff | null> {
    const base = await this.readBaseSnapshotBuffer(key);
    let nextText: string | null = null;
    try {
      nextText = this.normalizeForDiff(key, await fs.readFile(absPath, "utf-8"));
    } catch {
      nextText = null;
    }
    if (base === null && nextText === null) return null;

    const baseText = base === null ? null : base.toString("utf-8");
    const baseHash = base === null ? null : sha256(base);
    return computeChangeDiff(baseText, nextText, {
      maxBytes,
      baseHash,
      // 삭제는 "그 콘텐츠가 사라짐" 이므로 contentHash 도 base 해시다(tombstone 쪽 규약과 동일).
      contentHash: nextText === null ? (baseHash ?? "") : sha256(Buffer.from(nextText, "utf-8")),
      now: Date.now(),
    });
  }

  /** 충돌 사이드카 옆에 양쪽 diff 를 기록한다. 본문이 JSON 일 수 있는 사이드카를 건드리지 않는다. */
  private async writeConflictDiffSidecar(
    absPath: string,
    conflict: ConflictItem,
    remoteDiff: ChangeDiff | null,
    localDiff: ChangeDiff | null,
  ): Promise<string | null> {
    const mid = sanitizeToken(conflict.remoteMachineId);
    const gen = sanitizeToken(conflict.remoteGeneration);
    const diffPath = `${absPath}${CONFLICT_SIDECAR_INFIX}${mid}-${gen}.diff`;
    if (!isWithinHome(this.config.home, diffPath)) {
      this.logger?.warn(`[engine] conflict diff 경로가 home 밖 — 건너뜀: ${conflict.logicalKey}`);
      return null;
    }
    const body = [
      `# ${conflict.logicalKey}`,
      `# 원격: ${conflict.remoteMachineId} gen ${conflict.remoteGeneration}`,
      "",
      "## 원격 변경 (base -> 원격)",
      renderDiffSection(remoteDiff),
      "",
      "## 로컬 변경 (base -> 로컬)",
      renderDiffSection(localDiff),
      "",
    ].join("\n");
    try {
      await this.atomicWriteFile(diffPath, body);
    } catch {
      return null;
    }
    return diffPath;
  }

  /** 설치 선결조건 검사 범위 축소용 로컬/base settings. 둘 다 있을 때만 반환. */
  private async readPrereqScope(): Promise<
    { localSettings: Record<string, unknown>; baseSettings: Record<string, unknown> } | undefined
  > {
    const key = ".claude/settings.json" as LogicalKey;
    const localSettings = await this.readJsonFile(
      path.join(this.config.home, ".claude", "settings.json"),
    );
    if (localSettings === null) return undefined;
    const baseSettings = await this.readBaseSnapshotJson(key);
    if (baseSettings === null) return undefined;
    return { localSettings, baseSettings };
  }

  // ── 백업/롤백 ───────────────────────────────────────────────

  /** runTs 디렉터리명(파일시스템 안전). */
  private makeRunTs(): string {
    return new Date().toISOString().replace(/[:.]/g, "-");
  }

  /**
   * 대상 파일을 backups/<runTs>/<logicalKey> 로 백업.
   * 파일이 없으면(생성 케이스) null 반환(복원 시 삭제로 롤백).
   */
  private async backupFile(
    absPath: string,
    key: LogicalKey,
    backupRoot: string,
    data?: Buffer,
  ): Promise<string | null> {
    try {
      const content = data ?? (await fs.readFile(absPath));
      const backupPath = path.join(backupRoot, ...key.split("/"));
      await fs.mkdir(path.dirname(backupPath), { recursive: true });
      await fs.writeFile(backupPath, content);
      return backupPath;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw err;
    }
  }

  /** 롤백: 백업본을 원위치로 복원. 백업 없던(=새로 생성된) 파일은 삭제. */
  private async rollback(
    backedUp: Array<{ key: LogicalKey; absPath: string; backupPath: string | null }>,
  ): Promise<void> {
    const removedNew: LogicalKey[] = [];
    for (const b of backedUp) {
      try {
        if (b.backupPath === null) {
          // 적용 전 부재 → 적용으로 생긴 파일 제거.
          await this.deleteLocalFile(b.absPath);
          removedNew.push(b.key);
        } else {
          const data = await fs.readFile(b.backupPath);
          await this.atomicWriteFile(b.absPath, data);
        }
      } catch (err) {
        this.logger?.error(`[engine] 롤백 실패 ${b.key}: ${String((err as Error).message)}`);
      }
    }
    await this.removeEmptyParents(removedNew, this.createdDirs);
  }

  private async writeConflictSidecar(
    key: LogicalKey,
    absPath: string,
    entry: FileEntry,
    conflict: ConflictItem,
    remotePlain: Buffer | null,
  ): Promise<ConflictCopy | null> {
    // 원격 유래 machineId/generation 은 파일명 접미사로 쓰기 전 반드시 정제(경로 탈출 방어).
    const mid = sanitizeToken(conflict.remoteMachineId);
    const gen = sanitizeToken(conflict.remoteGeneration);
    if (entry.deleted) {
      const markerPath = `${absPath}${CONFLICT_SIDECAR_INFIX}deleted-${mid}-${gen}`;
      if (!isWithinHome(this.config.home, markerPath)) {
        this.logger?.warn(`[engine] conflict 마커 경로가 home 밖 — 건너뜀: ${key}`);
        return null;
      }
      if (!(await fs.access(markerPath).then(() => true).catch(() => false))) {
        await this.atomicWriteFile(
          markerPath,
          `원격(${conflict.remoteMachineId}, gen ${conflict.remoteGeneration})이 이 파일을 삭제했습니다.\n` +
            `로컬본은 유지되었습니다. 검토 후 로컬을 삭제하거나 sync_push 로 원격에 복원하세요.\n`,
        );
      }
      return { logicalKey: key, copyPath: markerPath };
    }

    const plain = remotePlain ?? (await this.downloadBlob(key));
    if (plain === null) return null;
    const copyPath = `${absPath}${CONFLICT_SIDECAR_INFIX}${mid}-${gen}`;
    if (!isWithinHome(this.config.home, copyPath)) {
      this.logger?.warn(`[engine] conflict 사본 경로가 home 밖 — 건너뜀: ${key}`);
      return null;
    }
    if (!(await fs.access(copyPath).then(() => true).catch(() => false))) {
      await this.atomicWriteFile(copyPath, plain);
    }
    return { logicalKey: key, copyPath };
  }

  /** manifest-only read + pulledSettings 추출. 블롭 다운로드·로컬 파일 미변경.
   *  락 획득 前 read-only 단계 전용.
   */
  private async fetchRemote(): Promise<{
    remoteManifest: Manifest | null;
    pulledSettings: unknown;
    status: SyncStatus;
    local: LocalFileState[];
    state: SyncState;
  }> {
    const remoteManifest = await this.manifestStore.read();
    const local = await this.scanWithHashes();
    const state = await this.readState();
    const status = computeStatus({ local, manifest: remoteManifest, state, machineId: this.machineId });

    let pulledSettings: unknown = null;
    if (remoteManifest !== null) {
      const settingsKey = Object.keys(remoteManifest.entries).find((k) => isSettingsKey(k));
      if (settingsKey) {
        try {
          const plain = await this.downloadBlob(settingsKey);
          if (plain !== null) {
            pulledSettings = JSON.parse(plain.toString("utf-8"));
          }
        } catch {
          pulledSettings = null;
        }
      }
    }

    return { remoteManifest, pulledSettings, status, local, state };
  }

  private async hasSyncWork(
    manifest: Manifest,
    status: SyncStatus,
    local: LocalFileState[],
    state: SyncState,
  ): Promise<boolean> {
    const { added, modified, deleted, remoteDeleted, conflicts, converged } = status.summary;
    if ([added, modified, deleted, remoteDeleted, conflicts, converged].some((k) => k.length > 0)) {
      return true;
    }
    if (this.inScopeRemoteItems(status.items, manifest).length > 0) return true;
    return (await this.purgeDescopedKeys(local, state, manifest)).length > 0;
  }

  /** 단일 락 파이프라인: fetch(manifest-only) → install-check → 할 일이 없으면 락 없이 종료 → withLock(재검증→pull→push).
   *  미설치 플러그인 참조 시 `{aborted: true, missing}` 반환.
   */
  async syncAtomic(opts: {
    pluginsDir: string;
    policy?: ResolvePolicy;
    reasons?: ReasonInput[];
  }): Promise<
    | ({ aborted: true; reason: "missing-plugins"; missing: string[] } & PluginInstallGuidance)
    | { aborted: true; reason: "conflicts"; conflicts: ConflictDetail[]; pull: PullResult }
    | { aborted: false; pull: PullResult; push: PushResult }
  > {
    const { pluginsDir, policy, reasons } = opts;

    const { remoteManifest, pulledSettings, status, local, state } = await this.fetchRemote();
    const prereqScope = await this.readPrereqScope();

    const prereq = checkInstallPrereqs(pulledSettings, pluginsDir, prereqScope);
    if (!prereq.ok) {
      return {
        aborted: true,
        reason: "missing-plugins",
        missing: prereq.missing,
        ...buildPluginInstallGuidance(prereq.missing, pulledSettings, pluginsDir),
      };
    }

    if (
      remoteManifest !== null &&
      !reasons?.length &&
      !(await this.hasSyncWork(remoteManifest, status, local, state))
    ) {
      this.warnRemoteMissing(status.summary.remoteMissing);
      return {
        aborted: false,
        pull: { dryRun: false, applied: [], removed: [], conflicts: [], backupDir: null },
        push: {
          dryRun: false,
          pushed: [],
          deleted: [],
          skipped: status.summary.unchanged.length,
          manifestGeneration: remoteManifest.manifestGeneration,
          conflicts: [],
        },
      };
    }

    return this.mutex.runExclusive(async () =>
      withLock(this.lock, async () => {
        const { pulledSettings: freshSettings } = await this.fetchRemote();
        const recheck = checkInstallPrereqs(freshSettings, pluginsDir, await this.readPrereqScope());
        if (!recheck.ok) {
          return {
            aborted: true as const,
            reason: "missing-plugins" as const,
            missing: recheck.missing,
            ...buildPluginInstallGuidance(recheck.missing, freshSettings, pluginsDir),
          };
        }

        const pull = await this.runPull();
        let resolveResult: ResolveResult | null = null;
        if (pull.conflicts.length > 0) {
          const effective = policy ?? this.config.conflictPolicy;
          resolveResult = await this.runResolve(effective);
        }

        const afterContext = await this.statusContext();
        const afterStatus = afterContext.status;
        if (afterStatus.conflicts.length > 0) {
          const conflictReasons = await this.collectReasons(
            afterContext.manifest,
            afterStatus.conflicts.map((c) => c.logicalKey),
            afterContext.state,
          );
          const copyMap = new Map(
            (resolveResult?.conflictCopies ?? []).map((c) => [c.logicalKey, c.copyPath]),
          );
          // 양쪽 diff 는 저장분(원격)과 그 자리 계산분(로컬)을 함께 싣는다 — 한쪽만으로는
          // 비교 대상이 없어 충돌 판단에 쓸 수 없다. 사이드카는 별도 .diff 파일로 남긴다.
          const conflicts: ConflictDetail[] = [];
          for (const c of afterStatus.conflicts) {
            const absPath = toOS(this.config.home, c.logicalKey);
            const localChangeDiff = await this.computeLocalChangeDiff(c.logicalKey, absPath);
            const remoteChangeDiff = c.remoteChangeDiff ?? null;
            const diffPath = await this.writeConflictDiffSidecar(
              absPath,
              c,
              remoteChangeDiff,
              localChangeDiff,
            );
            conflicts.push({
              logicalKey: c.logicalKey,
              localHash: c.localHash,
              remoteHash: c.remoteHash,
              remoteMachineId: c.remoteMachineId,
              remoteGeneration: c.remoteGeneration,
              copyPath: copyMap.get(c.logicalKey) ?? null,
              remoteChangeDiff,
              localChangeDiff,
              diffPath,
              ...(conflictReasons?.[c.logicalKey]
                ? { remoteReasons: conflictReasons[c.logicalKey] }
                : {}),
            });
          }
          return { aborted: true as const, reason: "conflicts" as const, conflicts, pull };
        }

        const push = await this.runPushWithRetry(reasons);
        return { aborted: false as const, pull, push };
      }),
    );
  }
}
