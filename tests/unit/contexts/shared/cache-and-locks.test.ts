import { DistributedLockService } from "@/contexts/shared/cache/distributed-lock.service";
import {
  type RedisKvClient,
  type RedisKvConnection,
  RedisKvService,
} from "@/contexts/shared/cache/redis-kv.service";
import { TtlLruCache } from "@/contexts/shared/cache/ttl-lru-cache";

describe("TtlLruCache", () => {
  it("expires entries and evicts the least recently used", () => {
    const cache = new TtlLruCache<string>(2);
    cache.set("a", "1", 1000, 0);
    cache.set("b", "2", 1000, 0);
    expect(cache.get("a", 10)).toBe("1"); // a pasa a ser el más reciente
    cache.set("c", "3", 1000, 20); // expulsa b
    expect(cache.get("b", 30)).toBeUndefined();
    expect(cache.get("a", 30)).toBe("1");
    expect(cache.get("c", 1020)).toBeUndefined(); // caducada
    expect(cache.size).toBe(1);
  });

  it("ignores non-positive TTLs", () => {
    const cache = new TtlLruCache<string>(5);
    cache.set("a", "1", 0, 0);
    expect(cache.get("a", 0)).toBeUndefined();
  });
});

/** Redis en memoria con la semántica de los scripts Lua de lock. */
function fakeRedis() {
  const store = new Map<string, string>();
  const client: RedisKvClient = {
    get: vi.fn((key: string) => Promise.resolve(store.get(key) ?? null)),
    set: vi.fn((key: string, value: string) => {
      store.set(key, value);
      return Promise.resolve("OK");
    }),
    del: vi.fn((...keys: string[]) =>
      Promise.resolve(keys.filter(key => store.delete(key)).length),
    ),
    defineCommand: vi.fn(),
    runCommand: vi.fn((name: string, args: unknown[]) => {
      const [key, token] = args as [string, string];
      if (name === "v4pLockAcquire") {
        if (store.has(key)) {
          return Promise.resolve(0);
        }
        store.set(key, token);
        return Promise.resolve(1);
      }
      if (store.get(key) === token) {
        store.delete(key);
        return Promise.resolve(1);
      }
      return Promise.resolve(0);
    }),
  };
  const connection: RedisKvConnection = {
    client: Promise.resolve(client),
    on: vi.fn(),
    close: vi.fn(() => Promise.resolve()),
  };
  return { store, client, connection };
}

describe("RedisKvService", () => {
  it("prefixes keys, sets PX and defines the lock scripts once", async () => {
    const redis = fakeRedis();
    const kv = new RedisKvService(() => redis.connection, {
      enabled: true,
      timeoutMs: 100,
    });
    await kv.set("k", "v", 1500);
    expect(redis.client.set).toHaveBeenCalledWith("v4p:k", "v", { PX: 1500 });
    await expect(kv.get("k")).resolves.toBe("v");
    const lock = await kv.tryLock("lock:x", 1000);
    expect(lock.status).toBe("acquired");
    await expect(kv.tryLock("lock:x", 1000)).resolves.toEqual({
      status: "busy",
    });
    expect(redis.client.defineCommand).toHaveBeenCalledTimes(2);
  });

  it("never throws: unavailable Redis -> null / unavailable", async () => {
    const kv = new RedisKvService(
      () => ({
        client: new Promise<RedisKvClient>(vi.fn()), // nunca conecta
        on: vi.fn(),
        close: vi.fn(() => Promise.resolve()),
      }),
      { enabled: true, timeoutMs: 20 },
    );
    await expect(kv.get("k")).resolves.toBeNull();
    await expect(kv.set("k", "v", 100)).resolves.toBe(false);
    await expect(kv.tryLock("l", 100)).resolves.toEqual({
      status: "unavailable",
    });
  });
});

describe("DistributedLockService", () => {
  it("is exclusive across instances sharing Redis and releases by token", async () => {
    const redis = fakeRedis();
    const options = { enabled: true, timeoutMs: 100 };
    const a = new DistributedLockService(
      new RedisKvService(() => redis.connection, options),
    );
    const b = new DistributedLockService(
      new RedisKvService(() => redis.connection, options),
    );
    const first = await a.acquire("job", 1000);
    expect(first).toMatchObject({ acquired: true, distributed: true });
    await expect(b.acquire("job", 1000)).resolves.toEqual({
      acquired: false,
      reason: "busy",
    });
    if (first.acquired) {
      await first.release();
    }
    await expect(b.acquire("job", 1000)).resolves.toMatchObject({
      acquired: true,
    });
  });

  it("without Redis keeps a local lock (same process never overlaps)", async () => {
    const locks = new DistributedLockService();
    const first = await locks.acquire("job", 1000);
    expect(first).toMatchObject({ acquired: true, distributed: false });
    await expect(locks.acquire("job", 1000)).resolves.toMatchObject({
      acquired: false,
    });
    if (first.acquired) {
      await first.release();
    }
    await expect(locks.acquire("job", 1000)).resolves.toMatchObject({
      acquired: true,
    });
  });

  it("allowOncePer throttles per key", async () => {
    const locks = new DistributedLockService();
    await expect(locks.allowOncePer("alert:x", 60_000)).resolves.toBe(true);
    await expect(locks.allowOncePer("alert:x", 60_000)).resolves.toBe(false);
    await expect(locks.allowOncePer("alert:y", 60_000)).resolves.toBe(true);
  });
});
