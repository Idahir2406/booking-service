import { Injectable, Logger, Optional } from "@nestjs/common";

import { RedisKvService } from "./redis-kv.service";

export type LockHandle =
  | { acquired: true; release: () => Promise<void>; distributed: boolean }
  | { acquired: false; reason: "busy" };

/**
 * Lock entre instancias (Redis SET NX PX, caduca solo) con un lock local en
 * proceso siempre activo. Si Redis no responde se sigue solo con el local y
 * se avisa: con una única instancia (lo normal) basta, y no dejamos de
 * ejecutar los crons críticos (anular autorizaciones, capturas...).
 */
@Injectable()
export class DistributedLockService {
  private readonly logger = new Logger(DistributedLockService.name);
  private readonly local = new Set<string>();
  /** Throttle en memoria cuando Redis no está (clave -> instante de fin). */
  private readonly localThrottle = new Map<string, number>();

  constructor(@Optional() private readonly kv?: RedisKvService) {}

  async acquire(name: string, ttlMs: number): Promise<LockHandle> {
    if (this.local.has(name)) {
      return { acquired: false, reason: "busy" };
    }
    this.local.add(name);
    const releaseLocal = () => {
      this.local.delete(name);
    };
    if (!this.kv?.enabled) {
      return {
        acquired: true,
        distributed: false,
        release: () => {
          releaseLocal();
          return Promise.resolve();
        },
      };
    }
    const key = `lock:${name}`;
    const result = await this.kv.tryLock(key, ttlMs);
    if (result.status === "busy") {
      releaseLocal();
      return { acquired: false, reason: "busy" };
    }
    if (result.status === "unavailable") {
      this.logger.warn(
        `Redis unavailable: lock ${name} is local to this instance only`,
      );
      return {
        acquired: true,
        distributed: false,
        release: () => {
          releaseLocal();
          return Promise.resolve();
        },
      };
    }
    const kv = this.kv;
    return {
      acquired: true,
      distributed: true,
      release: async () => {
        releaseLocal();
        await kv.unlock(key, result.token);
      },
    };
  }

  /**
   * true como mucho una vez por `windowMs` y clave (entre instancias si Redis
   * está). Para alertas: el primer fallo avisa, los siguientes se silencian.
   */
  async allowOncePer(name: string, windowMs: number): Promise<boolean> {
    if (this.kv?.enabled) {
      const result = await this.kv.tryLock(`throttle:${name}`, windowMs);
      if (result.status === "acquired") {
        return true;
      }
      if (result.status === "busy") {
        return false;
      }
    }
    const now = Date.now();
    const until = this.localThrottle.get(name) ?? 0;
    if (until > now) {
      return false;
    }
    this.localThrottle.set(name, now + windowMs);
    return true;
  }
}
