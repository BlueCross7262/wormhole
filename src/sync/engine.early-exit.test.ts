import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { promises as fs, mkdtempSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as age from "age-encryption";

import { SyncEngine } from "./engine.js";
import { AgeCrypto } from "../crypto/age.js";
import type { Config, Logger, MachineId, PullResult, PushResult } from "../types.js";
import { MockWebdavRemote } from "../test-helpers/mock-webdav.js";

const LOCK_PATH = "lock.json";
const BASE_KEY = ".claude/base.md";
const FILE_KEY = ".claude/file.md";
const SETTINGS_KEY = ".claude/settings.json";

const crypto = new AgeCrypto();
const tmpDirs: string[] = [];

before(async () => {
  await crypto.initWithIdentity(await age.generateIdentity());
});

after(() => {
  for (const dir of tmpDirs) rmSync(dir, { recursive: true, force: true });
});

class LockSpyRemote extends MockWebdavRemote {
  lockWrites = 0;

  override async putIfNoneMatch(p: string, data: string | Buffer, machineId: string): Promise<void> {
    if (p === LOCK_PATH) this.lockWrites += 1;
    return super.putIfNoneMatch(p, data, machineId);
  }

  override async putIfMatch(
    p: string,
    data: string | Buffer,
    etag: string | null,
    machineId: string,
  ): Promise<void> {
    if (p === LOCK_PATH) this.lockWrites += 1;
    return super.putIfMatch(p, data, etag, machineId);
  }
}

interface Replica {
  engine: SyncEngine;
  home: string;
  config: Config;
  warnings: string[];
}

interface SyncOutcome {
  aborted: boolean;
  reason?: string;
  missing?: string[];
  conflicts?: Array<{ logicalKey: string }>;
  pull: PullResult;
  push: PushResult;
}

function makeReplica(remote: MockWebdavRemote, machineId: string): Replica {
  const home = mkdtempSync(path.join(os.tmpdir(), "wh-early-"));
  tmpDirs.push(home);
  const stateDir = path.join(home, ".claude-sync");
  const config: Config = {
    stateDir,
    home,
    remote: { url: "http://mock.invalid", username: "", password: "", remoteBaseDir: "/claude-sync" },
    crypto: {
      passphraseEnv: "CLAUDE_SYNC_PASSPHRASE",
      passphraseFile: path.join(stateDir, "passphrase"),
      derivedKeyPath: path.join(stateDir, "age-key.txt"),
      kdfN: 2,
      kdfR: 8,
      kdfP: 1,
    },
    targets: { include: [".claude/**"], exclude: [] },
    syncMcpServers: [],
    conflictPolicy: "preserve-both",
    lock: { ttlMs: 60_000, acquireRetries: 0, acquireRetryDelayMs: 1 },
  };
  const warnings: string[] = [];
  const logger: Logger = {
    debug: () => {},
    info: () => {},
    warn: (msg) => void warnings.push(msg),
    error: () => {},
  };
  const engine = new SyncEngine({
    config,
    crypto,
    remote: remote.asRemoteStore(),
    machineId: machineId as MachineId,
    logger,
  });
  return { engine, home, config, warnings };
}

function abs(r: Replica, key: string): string {
  return path.join(r.home, ...key.split("/"));
}

async function write(r: Replica, key: string, content: string): Promise<void> {
  await fs.mkdir(path.dirname(abs(r, key)), { recursive: true });
  await fs.writeFile(abs(r, key), content, "utf-8");
}

async function sync(r: Replica, reasons?: Array<{ logicalKey: string; reason: string }>): Promise<SyncOutcome> {
  const result = await r.engine.syncAtomic({
    pluginsDir: path.join(r.home, ".claude", "plugins"),
    ...(reasons ? { reasons } : {}),
  });
  return result as unknown as SyncOutcome;
}

async function changedKinds(r: Replica): Promise<string[]> {
  const status = await r.engine.status();
  return status.items.filter((i) => i.kind !== "unchanged").map((i) => `${i.kind}:${i.logicalKey}`);
}

async function settledPair(
  files: Record<string, string> = { [BASE_KEY]: "base\n", [FILE_KEY]: "v1\n" },
): Promise<{ remote: LockSpyRemote; a: Replica; b: Replica }> {
  const remote = new LockSpyRemote();
  const a = makeReplica(remote, "machine-a");
  const b = makeReplica(remote, "machine-b");
  for (const [key, content] of Object.entries(files)) await write(a, key, content);
  await a.engine.push();
  await b.engine.pull();
  return { remote, a, b };
}

async function assertEarlyExit(
  remote: LockSpyRemote,
  r: Replica,
  reasons?: Array<{ logicalKey: string; reason: string }>,
): Promise<SyncOutcome> {
  const callsBefore = { ...remote.calls };
  const locksBefore = remote.lockWrites;
  const result = await sync(r, reasons);
  assert.equal(result.aborted, false);
  assert.equal(remote.lockWrites, locksBefore, "락을 쓰지 않는다");
  assert.deepEqual(
    { ...remote.calls, getTextIfExists: 0 },
    { ...callsBefore, getTextIfExists: 0, getTextWithETag: callsBefore.getTextWithETag + 1 },
    "manifest 를 1번 읽고 원격을 바꾸지 않는다",
  );
  assert.deepEqual([result.pull.applied, result.pull.removed], [[], []]);
  assert.deepEqual([result.push.pushed, result.push.deleted], [[], []]);
  return result;
}

async function syncWithLock(
  remote: LockSpyRemote,
  r: Replica,
  reasons?: Array<{ logicalKey: string; reason: string }>,
): Promise<SyncOutcome> {
  const before = remote.lockWrites;
  const result = await sync(r, reasons);
  assert.equal(remote.lockWrites, before + 1, "락을 1번 잡는다");
  return result;
}

describe("syncAtomic 조기 종료 — 할 일이 없을 때", () => {
  test("변경이 없으면 락 없이 끝나고 결과 키를 모두 담는다", async () => {
    const { remote, b } = await settledPair();
    const generation = (await b.engine.status()).manifestGeneration;
    assert.deepEqual(await changedKinds(b), []);

    const result = await assertEarlyExit(remote, b);

    assert.equal(typeof generation, "number");
    assert.deepEqual(result, {
      aborted: false,
      pull: { dryRun: false, applied: [], removed: [], conflicts: [], backupDir: null },
      push: {
        dryRun: false,
        pushed: [],
        deleted: [],
        skipped: 2,
        manifestGeneration: generation,
        conflicts: [],
      },
    });
  });

  test("다른 머신이 락을 쥐고 있어도 변경이 없으면 끝난다", async () => {
    const { remote, b } = await settledPair();
    await remote.put(
      LOCK_PATH,
      JSON.stringify({ machineId: "machine-x", acquiredAt: Date.now(), ttlMs: 60_000 }),
    );

    await assertEarlyExit(remote, b);
    await write(b, FILE_KEY, "v2\n");
    await assert.rejects(sync(b), /failed to acquire remote lock/);
  });

  test("대상 밖 원격 파일만 남으면 끝나고, 대상을 늘리면 같은 세대에서 받는다", async () => {
    const remote = new LockSpyRemote();
    const a = makeReplica(remote, "machine-a");
    const b = makeReplica(remote, "machine-b");
    b.config.targets = { include: [BASE_KEY], exclude: [] };
    await write(a, BASE_KEY, "base\n");
    await write(a, FILE_KEY, "v1\n");
    await a.engine.push();
    await b.engine.pull();
    assert.deepEqual(await changedKinds(b), [`remoteAdded:${FILE_KEY}`]);

    const first = await assertEarlyExit(remote, b);
    b.config.targets = { include: [BASE_KEY, FILE_KEY], exclude: [] };
    const second = await syncWithLock(remote, b);

    assert.deepEqual(second.pull.applied, [FILE_KEY]);
    assert.equal(second.push.manifestGeneration, first.push.manifestGeneration);
  });

  test("reasons 가 빈 배열이면 이유가 없는 것으로 보고 끝난다", async () => {
    const { remote, b } = await settledPair();

    const result = await assertEarlyExit(remote, b, []);

    assert.equal("reasons" in result.push, false);
  });

  test("remoteMissing 만 있으면 경고를 1번 내고 끝난다", async () => {
    const { remote, a, b } = await settledPair();
    await fs.rm(abs(a, FILE_KEY));
    await a.engine.forceUpload();
    assert.deepEqual(await changedKinds(b), [`remoteMissing:${FILE_KEY}`]);
    b.warnings.length = 0;

    await assertEarlyExit(remote, b);

    const missing = b.warnings.filter((w) => w.includes("엔트리 부재 1건") && w.includes(FILE_KEY));
    assert.equal(missing.length, 1);
  });
});

describe("syncAtomic 조기 종료 — 할 일이 있으면 전체 흐름", () => {
  test("원격 추가", async () => {
    const { remote, a, b } = await settledPair({ [BASE_KEY]: "base\n" });
    await write(a, FILE_KEY, "v1\n");
    await a.engine.push();
    assert.deepEqual(await changedKinds(b), [`remoteAdded:${FILE_KEY}`]);

    assert.deepEqual((await syncWithLock(remote, b)).pull.applied, [FILE_KEY]);
  });

  test("원격 수정", async () => {
    const { remote, a, b } = await settledPair();
    await write(a, FILE_KEY, "v2\n");
    await a.engine.push();
    assert.deepEqual(await changedKinds(b), [`remoteModified:${FILE_KEY}`]);

    assert.deepEqual((await syncWithLock(remote, b)).pull.applied, [FILE_KEY]);
  });

  test("원격 삭제", async () => {
    const { remote, a, b } = await settledPair();
    await fs.rm(abs(a, FILE_KEY));
    await a.engine.push();
    assert.deepEqual(await changedKinds(b), [`remoteDeleted:${FILE_KEY}`]);

    assert.deepEqual((await syncWithLock(remote, b)).pull.removed, [FILE_KEY]);
  });

  test("로컬 추가", async () => {
    const { remote, b } = await settledPair({ [BASE_KEY]: "base\n" });
    await write(b, FILE_KEY, "v1\n");
    assert.deepEqual(await changedKinds(b), [`added:${FILE_KEY}`]);

    assert.deepEqual((await syncWithLock(remote, b)).push.pushed, [FILE_KEY]);
  });

  test("로컬 수정", async () => {
    const { remote, b } = await settledPair();
    await write(b, FILE_KEY, "v2\n");
    assert.deepEqual(await changedKinds(b), [`modified:${FILE_KEY}`]);

    assert.deepEqual((await syncWithLock(remote, b)).push.pushed, [FILE_KEY]);
  });

  test("로컬 삭제는 올리고, 추적을 정리한 뒤에는 조기 종료한다", async () => {
    const { remote, b } = await settledPair();
    await fs.rm(abs(b, FILE_KEY));
    assert.deepEqual(await changedKinds(b), [`deleted:${FILE_KEY}`]);

    assert.deepEqual((await syncWithLock(remote, b)).push.deleted, [FILE_KEY]);
    assert.deepEqual(await changedKinds(b), [`converged:${FILE_KEY}`]);
    await syncWithLock(remote, b);
    await assertEarlyExit(remote, b);
  });

  test("충돌", async () => {
    const { remote, a, b } = await settledPair();
    await write(a, FILE_KEY, "from-a\n");
    await a.engine.push();
    await write(b, FILE_KEY, "from-b\n");
    assert.deepEqual(await changedKinds(b), [`conflict:${FILE_KEY}`]);

    const result = await syncWithLock(remote, b);

    assert.equal(result.reason, "conflicts");
    assert.deepEqual(result.conflicts?.map((c) => c.logicalKey), [FILE_KEY]);
  });

  test("수렴은 추적을 전진시키고 다음 실행은 조기 종료한다", async () => {
    const { remote, a, b } = await settledPair();
    await write(a, FILE_KEY, "same\n");
    await a.engine.push();
    await write(b, FILE_KEY, "same\n");
    assert.deepEqual(await changedKinds(b), [`converged:${FILE_KEY}`]);

    await syncWithLock(remote, b);

    assert.deepEqual(await changedKinds(b), []);
    await assertEarlyExit(remote, b);
  });

  test("이미 대상에서 뺀 키의 추적만 남으면 정리하고 다음 실행은 조기 종료한다", async () => {
    const { remote, a, b } = await settledPair();
    a.config.targets = { include: [BASE_KEY], exclude: [] };
    b.config.targets = { include: [BASE_KEY], exclude: [] };
    await a.engine.push();
    assert.deepEqual(await changedKinds(b), []);

    await syncWithLock(remote, b);

    await assertEarlyExit(remote, b);
  });

  test("원격 manifest 가 없으면 락을 잡는다", async () => {
    const remote = new LockSpyRemote();
    const a = makeReplica(remote, "machine-a");
    assert.deepEqual(await changedKinds(a), []);

    assert.equal((await syncWithLock(remote, a)).push.manifestGeneration, 0);
  });

  test("reasons 를 받으면 변경이 없어도 거부 결과를 돌려준다", async () => {
    const { remote, b } = await settledPair();

    const result = await syncWithLock(remote, b, [{ logicalKey: FILE_KEY, reason: "why" }]);

    assert.deepEqual(
      result.push.reasons?.rejected.map((r) => [r.logicalKey, r.code]),
      [[FILE_KEY, "not-pushed"]],
    );
  });

  test("변경이 없어도 미설치 플러그인이 있으면 중단한다", async () => {
    const { b } = await settledPair({
      [SETTINGS_KEY]: JSON.stringify({ enabledPlugins: { "foo@bar": true } }),
    });
    assert.deepEqual(await changedKinds(b), []);

    const result = await sync(b);

    assert.equal(result.reason, "missing-plugins");
    assert.deepEqual(result.missing, ["foo@bar"]);
  });
});
