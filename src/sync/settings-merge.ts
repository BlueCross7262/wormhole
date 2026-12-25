import type { SettingsMergeResult } from "../types.js";
import { sha256 } from "./hash.js";

// settings.json 키단위 deep 3-way 머지.
// dot-path + 와일드카드(mcpServers.*.command) 로 로컬고유키를 식별·제외한다.
// shared subset 만 동기화하고 로컬고유키는 항상 로컬값을 보존한다.

// plain 객체(배열/null 아님)인지 판별 — deep 머지 재귀 진입 조건.
function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

// 프로토타입 오염 방어: 원격 JSON 에서 온 위험 키를 객체 빌드 시 차단한다.
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
function isForbiddenKey(k: string): boolean {
  return FORBIDDEN_KEYS.has(k);
}

// 경로 이식성: home 절대경로를 "${HOME}" 토큰으로 치환(tokenize)/복원(detokenize).
// 동기화되는 값(.mcp.json 의 타 서버 command/args 등)이 머신별 절대경로로 깨지는 것을 막는다.
const HOME_TOKEN = "${HOME}";

export function tokenizeHome(value: unknown, home: string): unknown {
  if (typeof value === "string") {
    if (home === "") return value;
    // 임베디드 bounded 매칭: mid-string 에 박힌 home 경로도 토큰화한다.
    // home 을 구분자(/ or \)로 분할 → 각 segment regex-escape → [/\\] 로 join.
    // 경계 조건: home 뒤에 구분자/따옴표/공백/줄끝만 허용 → 형제 dir 오매칭 방지.
    // ponytail: greedy [^"']* 는 따옴표가 bound. 한 문자열에 ${HOME} 2개거나 unquoted
    //           다중토큰이면 첫 매치가 과그랩 가능 — 실 hook command(따옴표 wrap)는 안전.
    //           업그레이드 경로 = 따옴표 인지 파서.
    const escReSeg = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const homePat = home.split(/[/\\]/).map(escReSeg).join("[/\\\\]");
    let out = value.replace(
      new RegExp(homePat + "([/\\\\][^\"']*|(?=[\"'\\s]|$))", "g"),
      (_m: string, suf: string) => HOME_TOKEN + suf.split(/[/\\]/).join("/"),
    );
    out = out.replace(
      /(^|["'\s=])~([/\\][^"']*)/g,
      (_m: string, pre: string, suf: string) => pre + HOME_TOKEN + suf.split(/[/\\]/).join("/"),
    );
    return out;
  }
  if (Array.isArray(value)) return value.map((v) => tokenizeHome(v, home));
  if (isPlainObject(value)) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      if (isForbiddenKey(k)) continue;
      out[k] = tokenizeHome(v, home);
    }
    return out;
  }
  return value;
}

export function detokenizeHome(value: unknown, home: string): unknown {
  if (typeof value === "string") {
    // forward-slash 정준 복원: 실 Claude Code settings 데이터가 forward-slash 라
    // forward 복원해야 same-OS 라운드트립이 identity(churn 없음).
    const homeFwd = home.split(/[\\/]/).join("/");
    return value.replace(
      /\$\{HOME\}([^"']*)/g,
      (_m: string, suf: string) => homeFwd + suf.split(/[\\/]/).join("/"),
    );
  }
  if (Array.isArray(value)) return value.map((v) => detokenizeHome(v, home));
  if (isPlainObject(value)) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      if (isForbiddenKey(k)) continue;
      out[k] = detokenizeHome(v, home);
    }
    return out;
  }
  return value;
}

function mapStrings(value: unknown, fn: (s: string) => unknown): unknown {
  if (typeof value === "string") return fn(value);
  if (Array.isArray(value)) return value.map((v) => mapStrings(v, fn));
  if (isPlainObject(value)) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      if (!isForbiddenKey(k)) out[k] = mapStrings(v, fn);
    }
    return out;
  }
  return value;
}

export function restoreHome(value: unknown, home: string, local: unknown): unknown {
  if (home === "") return value;
  const originals = new Map<string, string>();
  mapStrings(local, (s) => {
    const token = tokenizeHome(s, home) as string;
    const known = originals.get(token);
    if (token !== s && (known === undefined || (s.includes("\\") && !known.includes("\\")))) {
      originals.set(token, s);
    }
    return s;
  });
  return mapStrings(value, (s) => originals.get(s) ?? detokenizeHome(s, home));
}

// 제외 경로 매칭. 패턴은 dot-path 이며 세그먼트 하나를 '*' 로 대체할 수 있다.
// 'model' 은 최상위 model 만, 'env.*' 는 env 바로 아래 한 단계만 매치한다.
// 세그먼트 수가 다르면 매치하지 않는다 — 'env' 패턴은 env 서브트리를 통째로 제외한다.
export function isExcludedPath(segments: string[], excludes: string[]): boolean {
  for (const pattern of excludes) {
    const pat = pattern.split(".");
    if (pat.length !== segments.length) continue;
    let hit = true;
    for (let i = 0; i < pat.length; i++) {
      if (pat[i] === "*") continue;
      if (pat[i] !== segments[i]) {
        hit = false;
        break;
      }
    }
    if (hit) return true;
  }
  return false;
}

// 객체를 깊이 순회하며 forbidden 키와 제외 경로를 제거한 깊은 복제를 반환한다.
function pruneLocal(
  obj: Record<string, unknown>,
  excludes: string[],
  prefix: string[],
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (isForbiddenKey(k)) continue;
    const segments = [...prefix, k];
    if (excludes.length > 0 && isExcludedPath(segments, excludes)) continue;
    if (isPlainObject(v)) {
      out[k] = pruneLocal(v, excludes, segments);
    } else {
      out[k] = v;
    }
  }
  return out;
}

export function extractSharedSubset(
  obj: Record<string, unknown>,
  excludes: string[] = [],
): Record<string, unknown> {
  return pruneLocal(obj, excludes, []);
}

// 동등성 비교(구조적). 동시 변경 충돌 판정용.
function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (isPlainObject(a) && isPlainObject(b)) {
    const ka = Object.keys(a);
    const kb = Object.keys(b);
    if (ka.length !== kb.length) return false;
    for (const k of ka) {
      if (!Object.prototype.hasOwnProperty.call(b, k)) return false;
      if (!deepEqual(a[k], b[k])) return false;
    }
    return true;
  }
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (!deepEqual(a[i], b[i])) return false;
    }
    return true;
  }
  return false;
}

// 키단위 3-way 머지 재귀. 각 키별로 local/remote/base 를 비교한다.
// - 양측 미변경 → base(=동일) 유지.
// - 한쪽만 변경 → 변경된 쪽 채택.
// - 양측 상이 변경 → 객체면 하위로 재귀, leaf 면 conflict 수집 후 local 유지.
function mergeRecursive(
  local: Record<string, unknown>,
  remote: Record<string, unknown>,
  base: Record<string, unknown>,
  prefix: string,
  conflicts: string[],
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const keys = new Set<string>([
    ...Object.keys(base),
    ...Object.keys(local),
    ...Object.keys(remote),
  ]);

  for (const k of keys) {
    if (isForbiddenKey(k)) continue;
    const path = prefix ? `${prefix}.${k}` : k;
    const hasLocal = Object.prototype.hasOwnProperty.call(local, k);
    const hasRemote = Object.prototype.hasOwnProperty.call(remote, k);
    const hasBase = Object.prototype.hasOwnProperty.call(base, k);
    const lv = local[k];
    const rv = remote[k];
    const bv = base[k];

    const localChanged = hasLocal !== hasBase || (hasLocal && !deepEqual(lv, bv));
    const remoteChanged = hasRemote !== hasBase || (hasRemote && !deepEqual(rv, bv));

    if (!localChanged && !remoteChanged) {
      if (hasBase) out[k] = bv;
      continue;
    }
    if (localChanged && !remoteChanged) {
      if (hasLocal) out[k] = lv;
      continue;
    }
    if (!localChanged && remoteChanged) {
      if (hasRemote) out[k] = rv;
      continue;
    }

    // 양측 변경.
    if (deepEqual(lv, rv)) {
      if (hasLocal) out[k] = lv;
      continue;
    }
    if (isPlainObject(lv) && isPlainObject(rv)) {
      out[k] = mergeRecursive(
        lv,
        rv,
        isPlainObject(bv) ? bv : {},
        path,
        conflicts,
      );
      continue;
    }
    // leaf 충돌 — local 유지, conflict 기록.
    conflicts.push(path);
    if (hasLocal) out[k] = lv;
  }
  return out;
}

// 3-way deep merge.
// local(현재 로컬 전체), remoteShared(원격 shared subset), baseShared(마지막 동기화 shared subset).
// 로컬고유키는 머지에서 제외하고 로컬값 그대로 보존, shared 영역만 3-way 머지한다.
// 반환 merged 는 로컬에 기록할 최종(로컬고유키 + 머지된 shared),
// sharedSubset 은 원격 반영분(로컬고유키 제거).
export function threeWayMerge(
  local: Record<string, unknown>,
  remoteShared: Record<string, unknown>,
  baseShared: Record<string, unknown>,
  excludes: string[] = [],
): SettingsMergeResult {
  const localShared = extractSharedSubset(local, excludes);
  const conflictKeys: string[] = [];

  // 원격·base 도 같은 제외 목록으로 잘라야 한다. 구버전 머신이나 옛 base 스냅샷이
  // 제외키를 들고 있으면 mergeRecursive 가 그 값을 remote-only 변경으로 채택해
  // 로컬에 되살린다.
  const mergedShared = mergeRecursive(
    localShared,
    extractSharedSubset(remoteShared, excludes),
    extractSharedSubset(baseShared, excludes),
    "",
    conflictKeys,
  );

  const merged: Record<string, unknown> = structuredCloneSafe(local);
  applyShared(merged, mergedShared, localShared);

  return {
    merged,
    sharedSubset: mergedShared,
    conflictKeys,
    hasConflict: conflictKeys.length > 0,
  };
}

// 구조적 복제(순환 없는 JSON 류 settings 가정). structuredClone 미지원 환경 대비 폴백.
function structuredCloneSafe<T>(v: T): T {
  if (typeof structuredClone === "function") return structuredClone(v);
  return JSON.parse(JSON.stringify(v)) as T;
}


// 안정적(키 정렬) JSON 직렬화. 동일 내용이면 항상 동일 바이트열을 내도록 객체 키를 재귀 정렬한다.
// 배열은 의미상 순서가 중요하므로 순서를 보존하고 원소만 재귀 정규화한다.
function stableStringify(value: unknown): string {
  return JSON.stringify(stableNormalize(value), null, 2) + "\n";
}

function stableNormalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stableNormalize);
  if (isPlainObject(value)) {
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(value).sort()) {
      if (isForbiddenKey(k)) continue;
      out[k] = stableNormalize(value[k]);
    }
    return out;
  }
  return value;
}

// settings.json 동기화용 정규화: 머신 고유키를 제거한 shared subset 을 결정적(stableStringify)으로
// 직렬화하고 해시한다. scan 의 localHash 와 push 의 contentHash 가 동일 파이프라인을 통과해야
// "변경 없음" 이 unchanged 로 판정된다(멱등성). 파싱 실패 시 원본 바이트 기준으로 폴백.
export function normalizeSettingsForSync(
  rawText: string,
  home = "",
  excludes: string[] = [],
): { text: string; hash: string; size: number } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    const buf = Buffer.from(rawText, "utf-8");
    return { text: rawText, hash: sha256(buf), size: buf.byteLength };
  }
  const obj = isPlainObject(parsed) ? parsed : {};
  const shared = extractSharedSubset(obj, excludes);
  const tokenized = home ? tokenizeHome(shared, home) : shared;
  const text = stableStringify(tokenized);
  const buf = Buffer.from(text, "utf-8");
  return { text, hash: sha256(buf), size: buf.byteLength };
}

/**
 * pull 시 원격 shared(.mcp.json, 이미 self 제거됨)를 로컬에 머지한다.
 * - 로컬의 self mcpServers 엔트리는 항상 보존한다(기기 로컬 wormhole 등록 유지).
 * - 원격의 비-self 서버 엔트리는 원격 우선으로 적용한다.
 * - 로컬 파싱 실패/부재면 원격을 기반으로 self 만 비우고 반환한다.
 * - 안정 직렬화된 텍스트를 반환한다.
 */

// *_PAT / *_TOKEN / *_SECRET 형태 env 키 패턴 — pull 시 시크릿 strip 기준.
const SECRET_ENV_PATTERN = /_(PAT|TOKEN|SECRET)$/;

/**
 * push/scan 공용 정규화: 로컬 .claude.json raw → allowlist mcpServers 서브트리만 추출 + home 토큰화.
 * allowlist 에 등록된 서버만 포함. 미등록 서버(wormhole 등)는 제외.
 * env 의 시크릿(*_PAT/*_TOKEN/*_SECRET) strip. JSON 파싱 실패 시 원본 텍스트/해시 반환(throw 금지).
 */
export function normalizeClaudeJsonForSync(
  jsonText: string,
  allowlist: string[],
  home = "",
): { text: string; hash: string; size: number } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonText);
  } catch {
    const buf = Buffer.from(jsonText, "utf-8");
    return { text: jsonText, hash: sha256(buf), size: buf.byteLength };
  }

  const root = isPlainObject(parsed) ? (parsed as Record<string, unknown>) : {};
  const out: Record<string, unknown> = {};
  if (Object.prototype.hasOwnProperty.call(root, "mcpServers")) {
    const servers = root.mcpServers;
    if (isPlainObject(servers)) {
      const strippedServers: Record<string, unknown> = {};
      for (const [name, serverVal] of Object.entries(servers)) {
        if (!allowlist.includes(name)) continue;
        if (!isPlainObject(serverVal)) {
          strippedServers[name] = serverVal;
          continue;
        }
        const srv = structuredCloneSafe(serverVal) as Record<string, unknown>;
        const env = srv.env;
        if (isPlainObject(env)) {
          for (const envKey of Object.keys(env)) {
            if (SECRET_ENV_PATTERN.test(envKey)) {
              delete (env as Record<string, unknown>)[envKey];
            }
          }
        }
        strippedServers[name] = srv;
      }
      if (Object.keys(strippedServers).length > 0) {
        out.mcpServers = strippedServers;
      }
    } else {
      out.mcpServers = servers;
    }
  }

  const tokenized = home ? tokenizeHome(out, home) : out;
  const text = stableStringify(tokenized);
  const buf = Buffer.from(text, "utf-8");
  return { text, hash: sha256(buf), size: buf.byteLength };
}

/**
 * pull 시 원격 mcpServers 를 로컬 .claude.json 에 머지한다.
 * - allowlist 에 등록된 서버만 원격 기준으로 overlay. 미등록 서버는 로컬 그대로.
 * - overlay 후 로컬의 *_PAT/*_TOKEN/*_SECRET env 키를 re-graft(머신별 시크릿 보존).
 * - mcpServers 외 나머지 키는 로컬 byte-identical 보존.
 * - 로컬 파싱 실패/부재(null) 시 원격 allowlist 서버만 반환(시크릿 strip된 상태).
 * - 원격 content 는 ${HOME} 토큰 공간 → home 인자로 detokenize.
 */
export function mergeClaudeJsonForPull(
  localRaw: string | null,
  remoteContent: string,
  allowlist: string[],
  home = "",
): string {
  let remote: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(remoteContent);
    if (isPlainObject(parsed)) remote = structuredCloneSafe(parsed);
  } catch {
    remote = {};
  }

  let local: Record<string, unknown> | null = null;
  if (localRaw !== null) {
    try {
      const parsed = JSON.parse(localRaw);
      if (isPlainObject(parsed)) local = structuredCloneSafe(parsed);
    } catch {
      local = null;
    }
  }

  // 원격은 ${HOME} 토큰 공간 → 이 머신 home 절대경로로 복원.
  remote = restoreHome(remote, home, local?.mcpServers) as Record<string, unknown>;

  // 원격 mcpServers env 의 시크릿 방어적 strip(push 측에서 이미 strip됐지만 이중 방어).
  const remoteServers = remote.mcpServers;
  if (isPlainObject(remoteServers)) {
    for (const [, serverVal] of Object.entries(remoteServers)) {
      if (!isPlainObject(serverVal)) continue;
      const env = serverVal.env;
      if (!isPlainObject(env)) continue;
      for (const envKey of Object.keys(env)) {
        if (SECRET_ENV_PATTERN.test(envKey)) {
          delete (env as Record<string, unknown>)[envKey];
        }
      }
    }
  }

  // 로컬 파싱 실패/부재: 원격의 allowlist 서버만 반환.
  if (local === null) {
    const out: Record<string, unknown> = {};
    if (isPlainObject(remote.mcpServers) && allowlist.length > 0) {
      const outServers: Record<string, unknown> = {};
      for (const name of allowlist) {
        if (Object.prototype.hasOwnProperty.call(remote.mcpServers, name)) {
          outServers[name] = (remote.mcpServers as Record<string, unknown>)[name];
        }
      }
      if (Object.keys(outServers).length > 0) out.mcpServers = outServers;
    }
    return stableStringify(out);
  }

  // 로컬 전체 clone → allowlist 서버만 원격 overlay + 로컬 시크릿 re-graft.
  const merged: Record<string, unknown> = structuredCloneSafe(local);
  const mergedServers = isPlainObject(merged.mcpServers)
    ? (merged.mcpServers as Record<string, unknown>)
    : null;

  for (const name of allowlist) {
    if (!isPlainObject(remote.mcpServers)) continue;
    if (!Object.prototype.hasOwnProperty.call(remote.mcpServers, name)) continue;

    const remoteServer = structuredCloneSafe(
      (remote.mcpServers as Record<string, unknown>)[name] as Record<string, unknown>,
    ) as Record<string, unknown>;

    // 로컬 시크릿 re-graft: 원격(strip됨)에 로컬 *_PAT/*_TOKEN/*_SECRET 복원.
    const localServer = mergedServers?.[name];
    const localEnv = isPlainObject(localServer) ? (localServer as Record<string, unknown>).env : undefined;
    if (isPlainObject(remoteServer.env) && isPlainObject(localEnv)) {
      for (const k of Object.keys(localEnv as Record<string, unknown>)) {
        if (SECRET_ENV_PATTERN.test(k)) {
          (remoteServer.env as Record<string, unknown>)[k] = (localEnv as Record<string, unknown>)[k];
        }
      }
    } else if (isPlainObject(localEnv)) {
      const grafted: Record<string, unknown> = {};
      for (const k of Object.keys(localEnv as Record<string, unknown>)) {
        if (SECRET_ENV_PATTERN.test(k)) {
          grafted[k] = (localEnv as Record<string, unknown>)[k];
        }
      }
      if (Object.keys(grafted).length > 0) remoteServer.env = grafted;
    }

    if (!isPlainObject(merged.mcpServers)) merged.mcpServers = {};
    (merged.mcpServers as Record<string, unknown>)[name] = remoteServer;
  }

  return stableStringify(merged);
}

// merged 객체에서 shared 영역을 머지 결과로 치환한다.
// 기존 shared 키는 제거 후 mergedShared 를 덮어 — shared 에서 삭제된 키 반영.
function applyShared(
  target: Record<string, unknown>,
  mergedShared: Record<string, unknown>,
  localShared: Record<string, unknown>,
): void {
  removeShared(target, localShared);
  deepAssign(target, mergedShared);
}

// localShared 에 존재했던 shared 키들을 target 에서 제거(로컬고유키는 건드리지 않음).
function removeShared(
  target: Record<string, unknown>,
  localShared: Record<string, unknown>,
): void {
  for (const [k, v] of Object.entries(localShared)) {
    if (!Object.prototype.hasOwnProperty.call(target, k)) continue;
    if (isPlainObject(v) && isPlainObject(target[k])) {
      removeShared(target[k] as Record<string, unknown>, v);
      if (Object.keys(target[k] as Record<string, unknown>).length === 0) {
        delete target[k];
      }
    } else {
      delete target[k];
    }
  }
}

// src 의 키를 target 에 깊게 병합(중첩 객체는 재귀, leaf 는 치환).
function deepAssign(
  target: Record<string, unknown>,
  src: Record<string, unknown>,
): void {
  for (const [k, v] of Object.entries(src)) {
    if (isForbiddenKey(k)) continue;
    if (isPlainObject(v)) {
      if (!isPlainObject(target[k])) target[k] = {};
      deepAssign(target[k] as Record<string, unknown>, v);
    } else {
      target[k] = v;
    }
  }
}
