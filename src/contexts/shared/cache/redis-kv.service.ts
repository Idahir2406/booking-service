import { randomUUID } from "node:crypto";

import { Injectable, Logger, type OnModuleDestroy } from "@nestjs/common";
import { RedisConnection } from "bullmq";

import { envs } from "../configs/envs";

/**
 * Subconjunto de comandos que usamos del cliente Redis de BullMQ (ioredis
 * envuelto). booking ya depende de Redis para la cola de correo (BullMQ), así
 * que reutilizamos su cliente en vez de añadir otra dependencia.
 */
export interface RedisKvClient {
  get(key: string): Promise<string | null>;
  set(
    key: string,
    value: string,
    options?: { PX?: number; EX?: number },
  ): Promise<string | null>;
  del(...keys: string[]): Promise<number>;
  defineCommand(
    name: string,
    definition: { numberOfKeys: number; lua: string },
  ): void;
  runCommand(name: string, args: unknown[]): Promise<unknown>;
}

export interface RedisKvConnection {
  readonly client: Promise<RedisKvClient>;
  on(event: "error", listener: (error: unknown) => void): unknown;
  close(): Promise<void>;
}

const LOCK_ACQUIRE = "v4pLockAcquire";
const LOCK_RELEASE = "v4pLockRelease";
/** SET NX PX atómico (la interfaz estructurada de BullMQ no expone NX). */
const LOCK_ACQUIRE_LUA = `if redis.call('SET', KEYS[1], ARGV[1], 'NX', 'PX', ARGV[2]) then return 1 else return 0 end`;
/** Borra solo si el lock sigue siendo nuestro (token). */
const LOCK_RELEASE_LUA = `if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) else return 0 end`;

/** Prefijo de todas las claves de este servicio (no choca con bull:*). */
export const REDIS_KV_PREFIX = "v4p:";

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`Redis timeout after ${ms} ms`));
    }, ms);
    promise.then(
      value => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error instanceof Error ? error : new Error(String(error)));
      },
    );
  });
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export type RedisConnectionFactory = () => RedisKvConnection;

function defaultConnectionFactory(): RedisKvConnection {
  // Conexión propia, no bloqueante: falla rápido si Redis no responde
  // (sin cola offline) para que los llamadores usen su respaldo.
  return new RedisConnection(
    {
      host: envs.REDIS_HOST,
      port: envs.REDIS_PORT,
      maxRetriesPerRequest: 1,
      enableOfflineQueue: false,
      connectTimeout: 2000,
    },
    { blocking: false, skipVersionCheck: true },
  ) as unknown as RedisKvConnection;
}

/**
 * Clave/valor y locks distribuidos sobre Redis. NUNCA lanza: si Redis no
 * está o tarda más de REDIS_KV_TIMEOUT_MS, get devuelve null, set no hace
 * nada y tryLock devuelve "unavailable" para que el llamador decida (caché en
 * memoria, lock local...). REDIS_KV_ENABLED=false lo desactiva.
 */
@Injectable()
export class RedisKvService implements OnModuleDestroy {
  private readonly logger = new Logger(RedisKvService.name);
  private connection: RedisKvConnection | null = null;
  private commandsDefined = false;
  private lastErrorLogAt = 0;

  constructor(
    private readonly connectionFactory: RedisConnectionFactory = defaultConnectionFactory,
    private readonly options: { enabled: boolean; timeoutMs: number } = {
      enabled: envs.REDIS_KV_ENABLED,
      timeoutMs: envs.REDIS_KV_TIMEOUT_MS,
    },
  ) {}

  get enabled(): boolean {
    return this.options.enabled;
  }

  async get(key: string): Promise<string | null> {
    const client = await this.client();
    if (!client) {
      return null;
    }
    try {
      return await withTimeout(
        client.get(REDIS_KV_PREFIX + key),
        this.options.timeoutMs,
      );
    } catch (error) {
      this.logError("get", error);
      return null;
    }
  }

  /** true si se guardó. */
  async set(key: string, value: string, ttlMs: number): Promise<boolean> {
    const client = await this.client();
    if (!client || ttlMs <= 0) {
      return false;
    }
    try {
      await withTimeout(
        client.set(REDIS_KV_PREFIX + key, value, {
          PX: Math.max(1, Math.round(ttlMs)),
        }),
        this.options.timeoutMs,
      );
      return true;
    } catch (error) {
      this.logError("set", error);
      return false;
    }
  }

  /**
   * SET NX PX: "acquired" con su token, "busy" si otro lo tiene o
   * "unavailable" si Redis no responde (el llamador decide).
   */
  async tryLock(
    key: string,
    ttlMs: number,
  ): Promise<
    | { status: "acquired"; token: string }
    | { status: "busy" }
    | { status: "unavailable" }
  > {
    const client = await this.client();
    if (!client) {
      return { status: "unavailable" };
    }
    const token = randomUUID();
    try {
      const result = await withTimeout(
        client.runCommand(LOCK_ACQUIRE, [
          REDIS_KV_PREFIX + key,
          token,
          String(Math.max(1, Math.round(ttlMs))),
        ]),
        this.options.timeoutMs,
      );
      return Number(result) === 1
        ? { status: "acquired", token }
        : { status: "busy" };
    } catch (error) {
      this.logError("lock", error);
      return { status: "unavailable" };
    }
  }

  /** Libera solo si el token coincide (un lock caducado y retomado por otro no se toca). */
  async unlock(key: string, token: string): Promise<void> {
    const client = await this.client();
    if (!client) {
      return;
    }
    try {
      await withTimeout(
        client.runCommand(LOCK_RELEASE, [REDIS_KV_PREFIX + key, token]),
        this.options.timeoutMs,
      );
    } catch (error) {
      // Si no se puede liberar, caduca solo (PX).
      this.logError("unlock", error);
    }
  }

  async onModuleDestroy(): Promise<void> {
    const connection = this.connection;
    this.connection = null;
    if (connection) {
      await connection.close().catch((error: unknown) => {
        this.logError("close", error);
      });
    }
  }

  private async client(): Promise<RedisKvClient | null> {
    if (!this.options.enabled) {
      return null;
    }
    try {
      if (!this.connection) {
        this.connection = this.connectionFactory();
        this.connection.on("error", (error: unknown) => {
          this.logError("connection", error);
        });
      }
      const client = await withTimeout(
        this.connection.client,
        this.options.timeoutMs,
      );
      if (!this.commandsDefined) {
        client.defineCommand(LOCK_ACQUIRE, {
          numberOfKeys: 1,
          lua: LOCK_ACQUIRE_LUA,
        });
        client.defineCommand(LOCK_RELEASE, {
          numberOfKeys: 1,
          lua: LOCK_RELEASE_LUA,
        });
        this.commandsDefined = true;
      }
      return client;
    } catch (error) {
      this.logError("connect", error);
      return null;
    }
  }

  /** Como mucho un aviso por minuto (Redis caído no debe inundar el log). */
  private logError(operation: string, error: unknown): void {
    const now = Date.now();
    if (now - this.lastErrorLogAt < 60_000) {
      return;
    }
    this.lastErrorLogAt = now;
    this.logger.warn(`Redis ${operation} failed: ${errorMessage(error)}`);
  }
}
