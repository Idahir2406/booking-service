import { Global, Module } from "@nestjs/common";

import { DistributedLockService } from "./distributed-lock.service";
import { RedisKvService } from "./redis-kv.service";

/** Global: un único cliente Redis (clave/valor + locks) para toda la app. */
@Global()
@Module({
  providers: [
    { provide: RedisKvService, useFactory: () => new RedisKvService() },
    {
      provide: DistributedLockService,
      useFactory: (kv: RedisKvService) => new DistributedLockService(kv),
      inject: [RedisKvService],
    },
  ],
  exports: [RedisKvService, DistributedLockService],
})
export class RedisKvModule {}
