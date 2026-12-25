import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { promises as fs, mkdtempSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as age from "age-encryption";

import { SyncEngine } from "./engine.js";
import { AgeCrypto } from "../crypto/age.js";
import type { ChangeDiff, Config, Manifest, SyncState } from "../types.js";
import { MockWebdavRemote } from "../test-helpers/mock-webdav.js";
import { sha256 } from "./hash.js";

const SETTINGS = ".claude/settings.json";
const CLAUDE_JSON = ".claude.json";
const MANIFEST_PATH = "/claude-sync/manifest.json.age";

let crypto: AgeCrypto;
const tmpDirs: string[] = [];

before(async () => {
  crypto = new AgeCrypto();
  await crypto.initWithIdentity(await age.generateIdentity());
});

after(() => {
  for (const dir of tmpDirs) rmSync(dir, { recursive: true, force: true });
});

type Json = Record<string, unknown>;

function makeReplica(remote: MockWebdavRemote, id: string) {
  const home = mkdtempSync(path.join(os.tmpdir(), `wh-spell-${id}-`));
  tmpDirs.push(home);
  const stateDir = path.join(home, ".claude-sync");
  const warns: string[] = [];
  const config = {
    stateDir,
    home,
    remote: { url: "http://mock.invalid", username: "", password: "", remoteBaseDir: "/claude-sync" },
    targets: { include: [SETTINGS, ".claude/*.bin", ".claude/*.md"], exclude: [] },
    homeRootTargets: { [CLAUDE_JSON]: { subkeys: ["mcpServers"], preserveMode: "denylist" } },
    syncMcpServers: ["srv"],
    conflictPolicy: "preserve-both",
    lock: { ttlMs: 60_000, acquireRetries: 2, acquireRetryDelayMs: 1 },
  } as unknown as Config;
  const engine = new SyncEngine({
    config,
    crypto,
    remote: remote.asRemoteStore(),
    machineId: id,
    logger: { info() {}, debug() {}, error() {}, warn: (s: string) => void warns.push(s) },
  });
  const abs = (key: string): string => path.join(home, ...key.split("/"));
  const basePath = (key: string): string => path.join(stateDir, "base", sha256(key));
  return {
    home,
    engine,
    warns,
    abs,
    basePath,
    async write(key: string, value: Json | string | Buffer): Promise<void> {
      await fs.mkdir(path.dirname(abs(key)), { recursive: true });
      const data = typeof value === "string" || Buffer.isBuffer(value) ? value : JSON.stringify(value, null, 2);
      await fs.writeFile(abs(key), data);
    },
    raw: (key: string): Promise<string> => fs.readFile(abs(key), "utf-8"),
    json: async (key: string): Promise<Json> => JSON.parse(await fs.readFile(abs(key), "utf-8")) as Json,
    base: (key: string): Promise<Buffer> => fs.readFile(basePath(key)),
    state: async (): Promise<SyncState> =>
      JSON.parse(await fs.readFile(path.join(stateDir, "state.json"), "utf-8")) as SyncState,
    onDownload(edit: () => Promise<void>): void {
      const target = engine as unknown as { downloadBlob(key: string): Promise<Buffer | null> };
      const original = target.downloadBlob.bind(engine);
      target.downloadBlob = async (key) => {
        const plain = await original(key);
        await edit();
        return plain;
      };
    },
  };
}

type Replica = ReturnType<typeof makeReplica>;

async function readManifest(remote: MockWebdavRemote): Promise<Manifest> {
  const got = await remote.asRemoteStore().getTextWithETag(MANIFEST_PATH);
  assert.ok(got);
  return JSON.parse(await crypto.decryptToString(got.text)) as Manifest;
}

async function patchRemoteDiff(remote: MockWebdavRemote, key: string, over: Partial<ChangeDiff>): Promise<void> {
  const manifest = await readManifest(remote);
  const entry = manifest.entries[key]!;
  entry.changeDiff = { ...entry.changeDiff!, ...over };
  await remote.asRemoteStore().putAtomic(MANIFEST_PATH, await crypto.encrypt(JSON.stringify(manifest)), "a");
}

const hooks = (home: string, names: string[], sep = "\\"): Json => ({
  env: { X: "0" },
  hooks: { Stop: names.map((n) => ({ hooks: [{ type: "command", command: `${home}${sep}.orca${sep}${n}.exe` }] })) },
});
const twoPaths = (home: string): string => `node ${home}\\a.js --cfg ${home}\\b.json`;

async function converged(): Promise<{ remote: MockWebdavRemote; a: Replica; b: Replica }> {
  const remote = new MockWebdavRemote();
  const a = makeReplica(remote, "a");
  const b = makeReplica(remote, "b");
  await a.write(SETTINGS, hooks(a.home, ["one", "two"]));
  await a.engine.push();
  await b.write(SETTINGS, hooks(b.home, ["one", "two"]));
  await b.engine.pull();
  return { remote, a, b };
}

async function assertDeletionAdopted(remote: MockWebdavRemote, b: Replica): Promise<void> {
  const pull = await b.engine.pull();
  assert.deepEqual(pull.conflicts, []);
  assert.deepEqual(
    ((await b.json(SETTINGS)).hooks as { Stop: unknown[] }).Stop.length,
    1,
    "원격이 지운 hook 이 로컬에서도 사라져야 한다",
  );
  assert.deepEqual((await b.engine.push()).pushed, []);
  assert.equal((await readManifest(remote)).entries[SETTINGS]!.generation, 2);
}

describe("pull — 바꾸지 않은 로컬에 원격 삭제를 반영한다", () => {
  for (const [label, prepareBase] of [
    ["수렴 직후 base", async () => {}],
    ["정규화되지 않은 base", async (b) => fs.writeFile(b.basePath(SETTINGS), await b.raw(SETTINGS))],
    ["없는 base", (b) => fs.rm(b.basePath(SETTINGS))],
  ] as Array<[string, (b: Replica) => Promise<void>]>) {
    test(label, async () => {
      const { remote, a, b } = await converged();
      await prepareBase(b);
      await a.write(SETTINGS, hooks(a.home, ["one"]));
      await a.engine.push();
      await assertDeletionAdopted(remote, b);
    });
  }

  test("수렴한 base 는 원격과 같은 정규화 형태다", async () => {
    const remote = new MockWebdavRemote();
    const a = makeReplica(remote, "a");
    const b = makeReplica(remote, "b");
    for (const r of [a, b]) {
      await r.write(SETTINGS, hooks(r.home, ["one"]));
      await r.write(CLAUDE_JSON, { userID: r.home, mcpServers: { srv: { command: `${r.home}\\srv.exe` } } });
    }
    await a.engine.push();
    await b.engine.pull();
    const manifest = await readManifest(remote);
    for (const key of [SETTINGS, CLAUDE_JSON]) {
      assert.equal(sha256(await b.base(key)), manifest.entries[key]!.contentHash, key);
    }
  });

  test("binary base 는 byte 그대로다", async () => {
    const remote = new MockWebdavRemote();
    const a = makeReplica(remote, "a");
    const b = makeReplica(remote, "b");
    const bytes = Buffer.from([0xff, 0xfe, 0x00, 0x80, 0x0a]);
    for (const r of [a, b]) await r.write(".claude/x.bin", bytes);
    await a.engine.push();
    await b.engine.pull();
    assert.deepEqual(await b.base(".claude/x.bin"), bytes);
  });
});

describe("pull — scan 뒤 로컬이 바뀐 경우", () => {
  async function raced(edit: (b: Replica) => Promise<void>, dropBase = false) {
    const { remote, a, b } = await converged();
    await a.write(SETTINGS, { ...hooks(a.home, ["one"]), theme: "remote" });
    await a.engine.push({ reasons: [{ logicalKey: SETTINGS, reason: "정리" }] });
    await patchRemoteDiff(remote, SETTINGS, { added: 0, removed: 0 });
    if (dropBase) await fs.rm(b.basePath(SETTINGS));
    const stateBefore = await b.state();
    b.onDownload(() => edit(b));
    return { b, stateBefore, pull: await b.engine.pull() };
  }

  const assertUntouched = async (r: Awaited<ReturnType<typeof raced>>, local: string): Promise<void> => {
    assert.deepEqual(r.pull.applied, []);
    assert.deepEqual(r.pull.conflicts.map((c) => c.logicalKey), [SETTINGS]);
    assert.equal(await r.b.raw(SETTINGS), local);
    assert.deepEqual(await r.b.state(), r.stateBefore);
    const later = (await r.b.engine.status()).conflicts;
    assert.equal(later.length, 1, "resolve 가 볼 수 있는 충돌이어야 한다");
    assert.equal(later[0]!.localHash, r.pull.conflicts[0]!.localHash);
    assert.equal(later[0]!.remoteHash, r.pull.conflicts[0]!.remoteHash);
    assert.equal(r.pull.conflicts[0]!.remoteChangeDiff, null);
    assert.equal(r.pull.reasons?.[SETTINGS]?.items[0]?.reason, "정리");
  };

  test("같은 key 를 고쳤으면 아무것도 바꾸지 않고 충돌로 보고한다", async () => {
    let local = "";
    const r = await raced(async (b) => {
      local = JSON.stringify(hooks(b.home, ["one", "two", "three"]));
      await b.write(SETTINGS, local);
    });
    await assertUntouched(r, local);
  });

  test("base 가 없으면 병합하지 않고 충돌로 보고한다", async () => {
    let local = "";
    const r = await raced(async (b) => {
      local = JSON.stringify({ ...hooks(b.home, ["one", "two"]), mine: 1 });
      await b.write(SETTINGS, local);
    }, true);
    await assertUntouched(r, local);
  });

  test("해석할 수 없는 로컬은 덮지 않는다", async () => {
    const r = await raced((b) => b.write(SETTINGS, "{ 쓰는 중"));
    await assertUntouched(r, "{ 쓰는 중");
  });

  test("다른 key 를 고쳤으면 양쪽을 합친다", async () => {
    const r = await raced((b) => b.write(SETTINGS, { ...hooks(b.home, ["one", "two"]), mine: 1 }));
    assert.deepEqual(r.pull.conflicts, []);
    assert.deepEqual(await r.b.json(SETTINGS), { ...hooks(r.b.home, ["one"]), mine: 1, theme: "remote" });
  });
});

describe("resolve merge — 저장된 base 형태", () => {
  test("정규화되지 않은 base 에서도 원격 삭제와 로컬 변경을 함께 반영한다", async () => {
    const { a, b } = await converged();
    await fs.writeFile(b.basePath(SETTINGS), await b.raw(SETTINGS));
    await a.write(SETTINGS, hooks(a.home, ["one"]));
    await a.engine.push();
    await b.write(SETTINGS, { ...hooks(b.home, ["one", "two"]), mine: 1 });
    const preview = await b.engine.resolve("merge", undefined, { dryRun: true });
    assert.equal(preview.preview![0]!.mergeable, true);
    assert.deepEqual((await b.engine.resolve("merge")).mergeFallbacks, []);
    assert.deepEqual(await b.json(SETTINGS), { ...hooks(b.home, ["one"]), mine: 1 });
  });

  test("경로가 둘인 명령이 거짓 충돌을 만들지 않는다", async () => {
    const remote = new MockWebdavRemote();
    const a = makeReplica(remote, "a");
    const b = makeReplica(remote, "b");
    await b.write(SETTINGS, { cmd: [twoPaths(b.home)], x: 1 });
    await b.engine.push();
    await b.write(SETTINGS, { cmd: [twoPaths(b.home)], x: 2 });
    b.warns.length = 0;
    await b.engine.push();
    const diff = (await readManifest(remote)).entries[SETTINGS]!.changeDiff!;
    assert.deepEqual([diff.added, diff.removed, b.warns], [1, 1, []]);

    await a.engine.pull();
    await a.write(SETTINGS, { ...(await a.json(SETTINGS)), fromA: 1 });
    await a.engine.push();
    await b.write(SETTINGS, { cmd: [twoPaths(b.home)], x: 3 });
    assert.deepEqual((await b.engine.resolve("merge")).mergeFallbacks, []);
    const merged = await b.json(SETTINGS);
    assert.deepEqual([merged.x, merged.fromA], [3, 1]);
  });
});

describe("로컬 경로 표기 — 원격을 받은 뒤에도 같은 글자다", () => {
  const spellings = (home: string): Json => ({
    back: `${home}\\one\\a.exe`,
    fwd: `${home.split("\\").join("/")}/two/a.exe`,
    mixed: `${home}\\three/a.exe`,
    tilde: "~/four/a.exe",
    quoted: `"${home}\\five\\a.exe" --x "${home}\\five\\b.json"`,
  });

  const flows: Record<string, (b: Replica) => Promise<unknown>> = {
    pull: (b) => b.engine.pull(),
    "force-down": (b) => b.engine.forceDownload(),
    merge: async (b) => {
      await b.write(SETTINGS, { ...(await b.json(SETTINGS)), mine: 1 });
      return b.engine.resolve("merge");
    },
    "latest-wins": async (b) => {
      await b.write(SETTINGS, { ...(await b.json(SETTINGS)), theme: "local" });
      return b.engine.resolve("latest-wins");
    },
  };

  for (const [name, run] of Object.entries(flows)) {
    test(name, async () => {
      const remote = new MockWebdavRemote();
      const a = makeReplica(remote, "a");
      const b = makeReplica(remote, "b");
      await a.write(SETTINGS, { paths: spellings(a.home) });
      await a.engine.push();
      await b.write(SETTINGS, { paths: spellings(b.home) });
      await b.engine.pull();
      await a.write(SETTINGS, { paths: spellings(a.home), theme: "remote", added: `${a.home}\\new.exe` });
      await a.engine.push();

      await run(b);

      const after = await b.json(SETTINGS);
      assert.deepEqual(after.paths, spellings(b.home));
      assert.equal(after.theme, "remote");
      assert.equal(after.added, `${b.home.split("\\").join("/")}/new.exe`);
      assert.deepEqual((await b.engine.status()).conflicts, []);
      assert.equal((await b.engine.push()).pushed.length, name === "merge" ? 1 : 0);
    });
  }

  test(".claude.json", async () => {
    const remote = new MockWebdavRemote();
    const a = makeReplica(remote, "a");
    const b = makeReplica(remote, "b");
    const doc = (home: string, extra: Json = {}): Json => ({
      userID: home,
      mcpServers: { srv: { args: ["~/x"], command: `${home}\\srv.exe`, ...extra } },
    });
    await a.write(CLAUDE_JSON, doc(a.home));
    await a.engine.push();
    await b.write(CLAUDE_JSON, doc(b.home));
    await b.engine.pull();
    await a.write(CLAUDE_JSON, doc(a.home, { type: "stdio" }));
    await a.engine.push();
    await b.engine.pull();
    assert.deepEqual(await b.json(CLAUDE_JSON), doc(b.home, { type: "stdio" }));
  });

  test("원격에 저장하는 내용과 hash 는 토큰 형태 그대로다", async () => {
    const remote = new MockWebdavRemote();
    const a = makeReplica(remote, "a");
    await a.write(SETTINGS, { b: `${a.home}\\x\\y.exe`, a: "~/z" });
    await a.engine.push();
    const expected = '{\n  "a": "${HOME}/z",\n  "b": "${HOME}/x/y.exe"\n}\n';
    const target = a.engine as unknown as { downloadBlob(key: string): Promise<Buffer> };
    assert.equal((await target.downloadBlob(SETTINGS)).toString("utf-8"), expected);
    assert.equal(
      (await readManifest(remote)).entries[SETTINGS]!.contentHash,
      sha256(Buffer.from(expected, "utf-8")),
    );
  });
});

describe("changeDiff — 직전 원격과 다른 base 로 만들지 않는다", () => {
  const NOTE = ".claude/note.md";

  for (const [label, corrupt] of [
    ["다른 내용", (r: Replica) => fs.writeFile(r.basePath(NOTE), "옛 내용\n")],
    ["부재", (r: Replica) => fs.rm(r.basePath(NOTE))],
  ] as const) {
    test(`base 가 ${label}이면 upload 와 delete 모두 diff 를 남기지 않는다`, async () => {
      const remote = new MockWebdavRemote();
      const a = makeReplica(remote, "a");
      await a.write(NOTE, "l1\n");
      await a.engine.push();
      await a.write(NOTE, "l1\nl2\n");
      await corrupt(a);
      await a.engine.push();
      assert.equal((await readManifest(remote)).entries[NOTE]!.changeDiff, undefined);

      await a.write(NOTE, "l1\nl2\nl3\n");
      await a.engine.push();
      assert.ok((await readManifest(remote)).entries[NOTE]!.changeDiff);
      await corrupt(a);
      await fs.rm(a.abs(NOTE));
      await a.engine.push();
      const entry = (await readManifest(remote)).entries[NOTE]!;
      assert.equal(entry.deleted, true);
      assert.equal(entry.changeDiff, undefined);
    });
  }

  test("정상 pull 뒤 push 는 경고 없이 diff 를 남긴다", async () => {
    const { remote, a, b } = await converged();
    await a.write(SETTINGS, hooks(a.home, ["one"]));
    await a.engine.push();
    await b.engine.pull();
    b.warns.length = 0;
    await b.write(SETTINGS, { ...(await b.json(SETTINGS)), env: { X: "9" } });
    await b.engine.push();
    const diff = (await readManifest(remote)).entries[SETTINGS]!.changeDiff!;
    assert.deepEqual([diff.format, diff.added, diff.removed, b.warns], ["unified", 1, 1, []]);
  });

  test("원문으로 저장된 .claude.json base 도 바꾼 줄만 diff 로 남긴다", async () => {
    const remote = new MockWebdavRemote();
    const a = makeReplica(remote, "a");
    const doc = (type: string): Json => ({ userID: "u", mcpServers: { srv: { command: `${a.home}\\s.exe`, type } } });
    await a.write(CLAUDE_JSON, doc("stdio"));
    await a.engine.push();
    await fs.writeFile(a.basePath(CLAUDE_JSON), await a.raw(CLAUDE_JSON));
    await a.write(CLAUDE_JSON, doc("http"));
    a.warns.length = 0;
    await a.engine.push();
    const diff = (await readManifest(remote)).entries[CLAUDE_JSON]!.changeDiff!;
    assert.deepEqual([diff.added, diff.removed, a.warns], [1, 1, []]);
  });

  test("저장된 +0 -0 은 충돌 보고와 preview 에서 정보 없음이다", async () => {
    const { remote, a, b } = await converged();
    await a.write(SETTINGS, { ...hooks(a.home, ["one", "two"]), theme: "a" });
    await a.engine.push();
    await patchRemoteDiff(remote, SETTINGS, { added: 0, removed: 0 });
    await b.write(SETTINGS, { ...hooks(b.home, ["one", "two"]), theme: "b" });
    assert.equal((await b.engine.status()).conflicts[0]!.remoteChangeDiff, null);
    const preview = await b.engine.resolve("merge", undefined, { dryRun: true });
    assert.equal(preview.preview![0]!.remoteChangeDiff, null);
  });
});
