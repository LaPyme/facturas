import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createArcaClient } from "../client";
import { ArcaConfigurationError } from "../errors";
import { createWsaaStoreAdapter } from "../wsaa/store-adapter";
import { createFileStore } from "./file";
import { ARCA_LEASE_MS, withLease } from "./lock";
import { createMemoryStore } from "./memory";
import { createPostgresStore } from "./postgres";
import { createRedisStore } from "./redis";
import { type ArcaStore, canonicalHash } from "./types";

const directories: string[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(
    directories
      .splice(0)
      .map((path) => rm(path, { recursive: true, force: true }))
  );
});
function postgres(array = false) {
  const values = new Map<string, string>();
  const query = vi.fn((sql: string, params: string[]) => {
    const [key, value] = params;
    let rows: { key?: string; value?: string }[] = [];
    if (sql.startsWith("SELECT")) {
      rows = values.has(key) ? [{ value: values.get(key) }] : [];
    }
    if (sql.includes("DO NOTHING") && !values.has(key)) {
      values.set(key, value);
      rows = [{ key }];
    }
    if (sql.includes("DO UPDATE")) {
      values.set(key, value);
    }
    // The lease row: nothing is stale in this double, and only its holder
    // renews or deletes it.
    if (sql.includes("SET value = $2")) {
      rows = [];
    }
    if (
      sql.startsWith("DELETE") &&
      (params.length === 1 || values.get(key) === value)
    ) {
      values.delete(key);
    }
    return Promise.resolve(array ? rows : { rows });
  });
  return { query, store: createPostgresStore({ query }) };
}
function redis(flavor: "upstash" | "ioredis") {
  const values = new Map<string, string>();
  const set = vi.fn(
    (key: string, value: string, options?: { nx?: true; xx?: true }) => {
      if (options?.nx && values.has(key)) {
        return Promise.resolve(null);
      }
      if (options?.xx && !values.has(key)) {
        return Promise.resolve(null);
      }
      values.set(key, value);
      return Promise.resolve("OK");
    }
  );
  // Runs the lease scripts the way Redis would: one step, holder checked.
  const evaluate = vi.fn((script: string, keys: string[], args: string[]) => {
    const [key = ""] = keys;
    if (values.get(key) !== args[0]) {
      return Promise.resolve(0);
    }
    if (script.includes('"DEL"')) {
      values.delete(key);
    }
    return Promise.resolve(1);
  });
  const call = vi.fn((command: string, ...args: string[]) => {
    if (command === "EVAL") {
      const [script = "", count = "0", ...rest] = args;
      const keys = rest.slice(0, Number(count));
      return evaluate(script, keys, rest.slice(keys.length));
    }
    const [key = "", value = "", ...rest] = args;
    return set(key, value, {
      ...(rest.includes("NX") ? { nx: true as const } : {}),
      ...(rest.includes("XX") ? { xx: true as const } : {}),
    });
  });
  const client = {
    get: (key: string) => Promise.resolve(values.get(key) ?? null),
    set,
    ...(flavor === "ioredis" ? { call } : { eval: evaluate }),
    del: (key: string) => Promise.resolve(values.delete(key)),
  };
  return { set, call, evaluate, values, store: createRedisStore(client) };
}
const factories: [string, () => ArcaStore | Promise<ArcaStore>][] = [
  ["memory", createMemoryStore],
  [
    "file",
    async () => {
      const path = await mkdtemp(join(tmpdir(), "arca-store-"));
      directories.push(path);
      return createFileStore(path);
    },
  ],
  ["postgres rows", () => postgres().store],
  ["postgres array", () => postgres(true).store],
  ["upstash", () => redis("upstash").store],
  ["ioredis", () => redis("ioredis").store],
];
for (const [name, factory] of factories) {
  describe(name, () => {
    it("implements the atomic key/value contract", async () => {
      const store = await factory();
      expect(await store.get("a")).toBeNull();
      expect(await store.add("a", "first")).toBe(true);
      expect(await store.add("a", "second")).toBe(false);
      expect(await store.get("a")).toBe("first");
      await store.set("a", "third");
      expect(await store.get("a")).toBe("third");
      await store.delete?.("a");
      expect(await store.get("a")).toBeNull();
      expect(
        (
          await Promise.all(
            Array.from({ length: 10 }, () => store.add("race", "value"))
          )
        ).filter(Boolean)
      ).toHaveLength(1);
    });
  });
}
const lockable: [string, () => ArcaStore | Promise<ArcaStore>][] = [
  ...factories.filter(([name]) => name !== "postgres array"),
];
for (const [name, factory] of lockable) {
  describe(`${name} withLock`, () => {
    it("lets one holder at a time run and releases the lease", async () => {
      const store = await factory();
      let running = 0;
      let concurrent = 0;
      const hold = async () => {
        running += 1;
        concurrent = Math.max(concurrent, running);
        await Promise.resolve();
        running -= 1;
        return "done";
      };
      const held = await Promise.all([
        store.withLock?.("sequence", hold),
        store.withLock?.("sequence", hold),
      ]);
      expect(held).toEqual(["done", "done"]);
      expect(concurrent).toBe(1);
      await expect(
        store.withLock?.("sequence", () => Promise.reject(new Error("fail")))
      ).rejects.toThrow("fail");
      expect(await store.withLock?.("sequence", () => Promise.resolve(3))).toBe(
        3
      );
    });
    it("stops waiting when the caller aborts and leaves the lock usable", async () => {
      const store = await factory();
      let open: () => void = () => undefined;
      const gate = new Promise<void>((resolve) => {
        open = resolve;
      });
      let entered = false;
      const holding = store.withLock?.("sequence", async () => {
        entered = true;
        await gate;
        return "held";
      });
      await vi.waitFor(() => expect(entered).toBe(true));
      const controller = new AbortController();
      const skipped = vi.fn(() => Promise.resolve("skipped"));
      const waiting = store.withLock?.("sequence", skipped, {
        signal: controller.signal,
      });
      const behind = store.withLock?.("sequence", () =>
        Promise.resolve("next")
      );
      controller.abort();
      await expect(waiting).rejects.toMatchObject({
        name: "ArcaLockTimeoutError",
        code: "ARCA_LOCK_TIMEOUT",
        reason: "aborted",
      });
      expect(skipped).not.toHaveBeenCalled();
      open();
      expect(await holding).toBe("held");
      expect(await behind).toBe("next");
      await expect(
        store.withLock?.("sequence", skipped, { signal: controller.signal })
      ).rejects.toMatchObject({ reason: "aborted" });
      expect(skipped).not.toHaveBeenCalled();
    });
    it("never names the lock key, and its CUIT, in the error", async () => {
      const store = await factory();
      const key = "arca:v1:lock:sequence:production:20123456786:1:11";
      const controller = new AbortController();
      controller.abort();
      const failure = await store
        .withLock?.(key, () => Promise.resolve(), {
          signal: controller.signal,
        })
        .catch((error: unknown) => error);
      expect(failure).toMatchObject({ code: "ARCA_LOCK_TIMEOUT" });
      expect(String((failure as Error).message)).not.toContain("20123456786");
    });
    it("keeps the lock held when the last waiter aborts", async () => {
      const store = await factory();
      let open: () => void = () => undefined;
      const gate = new Promise<void>((resolve) => {
        open = resolve;
      });
      let entered = false;
      const holding = store.withLock?.("sequence", async () => {
        entered = true;
        await gate;
      });
      await vi.waitFor(() => expect(entered).toBe(true));
      const controller = new AbortController();
      const waiting = store.withLock?.("sequence", () => Promise.resolve(), {
        signal: controller.signal,
      });
      controller.abort();
      await expect(waiting).rejects.toMatchObject({ reason: "aborted" });
      let released = false;
      let ranWhileHeld: boolean | undefined;
      const next = store.withLock?.("sequence", () => {
        ranWhileHeld = !released;
        return Promise.resolve();
      });
      // One macrotask is enough for a freed memory lock to run `next`.
      await new Promise((resolve) => setTimeout(resolve, 0));
      released = true;
      open();
      await holding;
      await next;
      expect(ranWhileHeld).toBe(false);
    });
  });
}
it("gives up on a lease that stays held, without running the work", async () => {
  vi.useFakeTimers();
  try {
    const work = vi.fn(() => Promise.resolve());
    const waiting = withLease(
      {
        acquire: () => Promise.resolve(false),
        renew: () => Promise.resolve(),
        release: () => Promise.resolve(),
      },
      work
    );
    const failure = expect(waiting).rejects.toMatchObject({
      name: "ArcaLockTimeoutError",
      code: "ARCA_LOCK_TIMEOUT",
      reason: "held",
      message: "ARCA store lock stayed held; no work was attempted.",
    });
    await vi.advanceTimersByTimeAsync(2 * ARCA_LEASE_MS + 1000);
    await failure;
    expect(work).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
  }
});
it("stops at once when the signal aborts during a losing acquire", async () => {
  const controller = new AbortController();
  const started = Date.now();
  await expect(
    withLease(
      {
        acquire: () => {
          controller.abort();
          return Promise.resolve(false);
        },
        renew: () => Promise.resolve(),
        release: () => Promise.resolve(),
      },
      () => Promise.resolve(),
      { signal: controller.signal }
    )
  ).rejects.toMatchObject({ reason: "aborted" });
  // Without the check, the poll sleep would run its full 50 to 100 ms.
  expect(Date.now() - started).toBeLessThan(40);
});
it("gives the lease back when the signal aborts during the winning acquire", async () => {
  const controller = new AbortController();
  const release = vi.fn(() => Promise.resolve());
  const work = vi.fn(() => Promise.resolve());
  await expect(
    withLease(
      {
        acquire: () => {
          controller.abort();
          return Promise.resolve(true);
        },
        renew: () => Promise.resolve(),
        release,
      },
      work,
      { signal: controller.signal }
    )
  ).rejects.toMatchObject({
    name: "ArcaLockTimeoutError",
    reason: "aborted",
  });
  expect(work).not.toHaveBeenCalled();
  expect(release).toHaveBeenCalledTimes(1);
});
it("shares the file lock between independent store instances", async () => {
  const path = await mkdtemp(join(tmpdir(), "arca-store-"));
  directories.push(path);
  let running = 0;
  let concurrent = 0;
  const hold = async () => {
    running += 1;
    concurrent = Math.max(concurrent, running);
    await Promise.resolve();
    running -= 1;
  };
  await Promise.all([
    createFileStore(path).withLock?.("sequence", hold),
    createFileStore(path).withLock?.("sequence", hold),
  ]);
  expect(concurrent).toBe(1);
});
it("lets only one contender steal a stale file lock", async () => {
  const path = await mkdtemp(join(tmpdir(), "arca-store-"));
  directories.push(path);
  const lock = join(
    path,
    `${createHash("sha256").update("sequence").digest("hex")}.lock`
  );
  await mkdir(lock, { recursive: true });
  await writeFile(
    join(lock, "holder"),
    JSON.stringify({ owner: "dead", expiresAt: new Date(0).toISOString() })
  );
  let running = 0;
  let concurrent = 0;
  const hold = async () => {
    running += 1;
    concurrent = Math.max(concurrent, running);
    await new Promise((resolve) => setTimeout(resolve, 5));
    running -= 1;
  };
  await Promise.all(
    Array.from({ length: 20 }, () =>
      createFileStore(path).withLock?.("sequence", hold)
    )
  );
  expect(concurrent).toBe(1);
});
it("offers no Upstash lock without eval", () => {
  expect(
    createRedisStore(
      { get: vi.fn(), set: vi.fn(), del: vi.fn() },
      { flavor: "upstash" }
    ).withLock
  ).toBeUndefined();
});
for (const flavor of ["ioredis", "upstash"] as const) {
  it(`never extends or frees a ${flavor} lease another holder took`, async () => {
    const { evaluate, store, values } = redis(flavor);
    await store.withLock?.("sequence", async () => {
      // The lease expired mid-work and another process took the key.
      values.set("sequence", "next-holder");
      await Promise.resolve();
    });
    expect(values.get("sequence")).toBe("next-holder");
    const [release] = evaluate.mock.calls.at(-1) ?? [];
    expect(release).toContain('"DEL"');
  });
}
it("uses parameterized SQL and validates the table", async () => {
  const { query, store } = postgres();
  await store.add("key'", "private");
  expect(query).toHaveBeenCalledWith(
    'INSERT INTO "arca_store" (key, value) VALUES ($1, $2) ON CONFLICT DO NOTHING RETURNING key',
    ["key'", "private"]
  );
  expect(() =>
    createPostgresStore({ query, table: "x; DROP TABLE x" })
  ).toThrow(ArcaConfigurationError);
});
it("uses each Redis NX protocol and allows a flavor override", async () => {
  const io = redis("ioredis");
  await io.store.add("k", "v");
  expect(io.call).toHaveBeenCalledWith("SET", "k", "v", "NX");
  const up = redis("upstash");
  await up.store.add("k", "v");
  expect(up.set).toHaveBeenCalledWith("k", "v", { nx: true });
  const call = vi.fn();
  const set = vi.fn().mockResolvedValue("OK");
  await createRedisStore(
    { get: vi.fn(), set, call },
    { flavor: "upstash" }
  ).add("k", "v");
  expect(call).not.toHaveBeenCalled();
});
it("wraps driver failure without exposing values", async () => {
  const cause = new Error("secret record");
  await expect(
    createPostgresStore({ query: () => Promise.reject(cause) }).add(
      "secret-key",
      "secret-value"
    )
  ).rejects.toMatchObject({
    name: "ArcaConfigurationError",
    message: "ARCA store operation failed.",
    cause,
  });
});
it("serializes memory locks and releases after failures", async () => {
  const store = createMemoryStore();
  const order: number[] = [];
  await Promise.all([
    store.withLock?.("k", async () => {
      await Promise.resolve();
      order.push(1);
    }),
    store.withLock?.("k", () => {
      order.push(2);
      return Promise.resolve();
    }),
  ]);
  expect(order).toEqual([1, 2]);
  await expect(
    store.withLock?.("k", () => Promise.reject(new Error("fail")))
  ).rejects.toThrow("fail");
  expect(await store.withLock?.("k", () => Promise.resolve(3))).toBe(3);
});
it("seals namespaced WSAA credentials with the private key and honors expiry", async () => {
  const store = createMemoryStore();
  const lock = vi.spyOn(store, "withLock");
  const secret = { privateKeyPem: "-----BEGIN PRIVATE KEY-----\nA" };
  const adapter = createWsaaStoreAdapter(store, secret);
  const key = {
    environment: "test" as const,
    service: "wsfe" as const,
    certificateFingerprint: "fingerprint",
  };
  const credentials = {
    token: "token-secret",
    sign: "sign-secret",
    expiresAt: new Date(Date.now() + 120_000).toISOString(),
  };
  await adapter.set(key, credentials);
  expect(await adapter.get(key)).toEqual(credentials);
  const stored = await store.get("arca:v2:wsaa:test:wsfe:fingerprint");
  expect(stored).not.toBeNull();
  expect(stored).not.toContain("token-secret");
  expect(stored).not.toContain("sign-secret");
  expect(JSON.parse(stored as string)).toMatchObject({ v: 2 });
  // Another private key, another certificate or a tampered record is a miss.
  const other = createWsaaStoreAdapter(store, {
    privateKeyPem: "-----BEGIN PRIVATE KEY-----\nB",
  });
  expect(await other.get(key)).toBeNull();
  expect(
    await adapter.get({ ...key, certificateFingerprint: "another" })
  ).toBeNull();
  const record = JSON.parse(stored as string) as { data: string };
  await store.set(
    "arca:v2:wsaa:test:wsfe:fingerprint",
    JSON.stringify({ ...record, data: `${record.data.slice(0, -2)}AA` })
  );
  expect(await adapter.get(key)).toBeNull();
  await store.set("arca:v2:wsaa:test:wsfe:fingerprint", "not json");
  expect(await adapter.get(key)).toBeNull();
  // The lock stays on the pre-0.15 key so a mixed rollout still serializes.
  await adapter.withLock?.(key, () => Promise.resolve());
  expect(lock).toHaveBeenCalledWith(
    "arca:v1:wsaa:test:wsfe:fingerprint",
    expect.any(Function)
  );
  // A valid ticket a release before 0.15 left in clear is resealed on first
  // read: ARCA would refuse a new login while it lives. The clear copy stays
  // for the older processes of a mixed rollout until it expires.
  await adapter.delete?.(key);
  await store.set(
    "arca:v1:wsaa:test:wsfe:fingerprint",
    JSON.stringify(credentials)
  );
  expect(await adapter.get(key)).toEqual(credentials);
  expect(await store.get("arca:v1:wsaa:test:wsfe:fingerprint")).toBe(
    JSON.stringify(credentials)
  );
  await store.delete?.("arca:v1:wsaa:test:wsfe:fingerprint");
  const resealed = await store.get("arca:v2:wsaa:test:wsfe:fingerprint");
  expect(resealed).not.toContain("token-secret");
  expect(await adapter.get(key)).toEqual(credentials);
  // An expired sealed record does not hide a ticket an older process refreshed.
  await adapter.set(key, {
    ...credentials,
    expiresAt: new Date(0).toISOString(),
  });
  await store.set(
    "arca:v1:wsaa:test:wsfe:fingerprint",
    JSON.stringify({ ...credentials, token: "refreshed-by-old-process" })
  );
  expect(await adapter.get(key)).toMatchObject({
    token: "refreshed-by-old-process",
  });
  expect(await store.get("arca:v2:wsaa:test:wsfe:fingerprint")).not.toContain(
    "refreshed-by-old-process"
  );
  await store.delete?.("arca:v1:wsaa:test:wsfe:fingerprint");
  expect(await adapter.get(key)).toMatchObject({
    token: "refreshed-by-old-process",
  });
  // An expired or unreadable legacy record is a miss and is left alone.
  await adapter.delete?.(key);
  await store.set(
    "arca:v1:wsaa:test:wsfe:fingerprint",
    JSON.stringify({ ...credentials, expiresAt: new Date(0).toISOString() })
  );
  expect(await adapter.get(key)).toBeNull();
  expect(await store.get("arca:v2:wsaa:test:wsfe:fingerprint")).toBeNull();
  await store.set("arca:v1:wsaa:test:wsfe:fingerprint", "not json");
  expect(await adapter.get(key)).toBeNull();
  await store.delete?.("arca:v1:wsaa:test:wsfe:fingerprint");
  await adapter.set(key, {
    ...credentials,
    expiresAt: new Date(0).toISOString(),
  });
  expect(await adapter.get(key)).toBeNull();
  await adapter.delete?.(key);
  expect(await store.get("arca:v2:wsaa:test:wsfe:fingerprint")).toBeNull();
});
it("discovers credentials without mutating the environment", () => {
  vi.stubEnv("ARCA_TAX_ID", "20123456789");
  vi.stubEnv("ARCA_CERTIFICATE_PEM", "-----BEGIN CERTIFICATE-----\ncert");
  vi.stubEnv("ARCA_PRIVATE_KEY_PEM", "-----BEGIN PRIVATE KEY-----\nkey");
  vi.stubEnv("ARCA_ENVIRONMENT", "PRODUCTION");
  expect(createArcaClient().config.environment).toBe("production");
  expect(createArcaClient({ store: createMemoryStore() }).config.taxId).toBe(
    "20123456789"
  );
  expect(
    createArcaClient({ taxId: "20987654321", environment: "test" }).config.taxId
  ).toBe("20987654321");
  expect(process.env.ARCA_ENVIRONMENT).toBe("PRODUCTION");
  vi.stubEnv("ARCA_TAX_ID", undefined);
  expect(() => createArcaClient()).toThrow("taxId (ARCA_TAX_ID)");
});
it("canonicalizes objects without reordering arrays", () => {
  expect(canonicalHash({ b: 1, a: { z: 2, x: undefined } })).toBe(
    canonicalHash({ a: { z: 2 }, b: 1 })
  );
  expect(canonicalHash([1, 2])).not.toBe(canonicalHash([2, 1]));
});
