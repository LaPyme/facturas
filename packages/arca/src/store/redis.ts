import { ArcaConfigurationError } from "../errors";
import { ARCA_LEASE_MS, withLease } from "./lock";
import { type ArcaLockOptions, type ArcaStore, storeCall } from "./types";

type RedisClient = {
  get(key: string): Promise<unknown>;
  set(key: string, value: string): Promise<unknown>;
  call?(...args: string[]): Promise<unknown>;
  del?(key: string): Promise<unknown>;
  /** Upstash's script command; ioredis goes through `call("EVAL", ...)`. */
  eval?(...args: never[]): unknown;
};
// The holder check and the change run as one script, so a process that wakes
// after its lease expired can never extend or free the next holder's lease.
const RENEW_SCRIPT =
  'if redis.call("GET", KEYS[1]) == ARGV[1] then return redis.call("PEXPIRE", KEYS[1], ARGV[2]) end return 0';
const RELEASE_SCRIPT =
  'if redis.call("GET", KEYS[1]) == ARGV[1] then return redis.call("DEL", KEYS[1]) end return 0';
/** Uses ioredis or Upstash without importing either driver. */
export function createRedisStore(
  client: RedisClient,
  options: { flavor?: "ioredis" | "upstash" } = {}
): ArcaStore {
  const flavor =
    options.flavor ??
    (typeof client.call === "function" ? "ioredis" : "upstash");
  if (flavor === "ioredis" && !client.call) {
    throw new ArcaConfigurationError(
      "ARCA Redis ioredis flavor requires client.call."
    );
  }
  // The public structural type accepts ioredis's overloaded set method.
  // Only the Upstash flavor invokes its options-object overload.
  const upstashSet = client.set as (
    key: string,
    value: string,
    options: { nx: true; px?: number }
  ) => Promise<unknown>;
  // Same for eval: ioredis's overloads differ, and only Upstash calls this one.
  const upstashEval = client.eval as
    | ((script: string, keys: string[], args: string[]) => Promise<unknown>)
    | undefined;
  const read = async (key: string) => {
    const value = await client.get(key);
    if (value === null || value === undefined) {
      return null;
    }
    // Upstash can deserialize stored JSON automatically.
    return typeof value === "string" ? value : JSON.stringify(value);
  };
  // A lease, so a crashed holder frees the key; a renewal keeps a live one.
  const acquire = (key: string, owner: string) =>
    storeCall(
      async () =>
        (flavor === "ioredis"
          ? await client.call?.(
              "SET",
              key,
              owner,
              "NX",
              "PX",
              String(ARCA_LEASE_MS)
            )
          : await upstashSet.call(client, key, owner, {
              nx: true,
              px: ARCA_LEASE_MS,
            })) === "OK"
    );
  const script = (source: string, key: string, args: string[]) =>
    storeCall(async () => {
      await (flavor === "ioredis"
        ? client.call?.("EVAL", source, "1", key, ...args)
        : upstashEval?.call(client, source, [key], args));
    });
  // Upstash runs scripts through eval; a client without it gets no lock.
  const scripts = flavor === "ioredis" || typeof client.eval === "function";
  return {
    get: (key) => storeCall(() => read(key)),
    set: (key, value) =>
      storeCall(async () => {
        await client.set(key, value);
      }),
    add: (key, value) =>
      storeCall(
        async () =>
          (flavor === "ioredis"
            ? await client.call?.("SET", key, value, "NX")
            : await upstashSet.call(client, key, value, { nx: true })) === "OK"
      ),
    ...(client.del
      ? {
          delete: (key: string) =>
            storeCall(async () => {
              await client.del?.(key);
            }),
        }
      : {}),
    ...(scripts
      ? {
          withLock: <T>(
            key: string,
            fn: () => Promise<T>,
            options?: ArcaLockOptions
          ) =>
            withLease(
              {
                acquire: (owner) => acquire(key, owner),
                renew: (owner) =>
                  script(RENEW_SCRIPT, key, [owner, String(ARCA_LEASE_MS)]),
                release: (owner) => script(RELEASE_SCRIPT, key, [owner]),
              },
              fn,
              options
            ),
        }
      : {}),
  };
}
