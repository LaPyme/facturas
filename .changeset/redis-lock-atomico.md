---
"facturas": minor
---

El bloqueo de secuencia de `createRedisStore` ya no puede renovar ni borrar el bloqueo de otro proceso. La renovación y la liberación verifican el dueño y cambian la clave en un solo script Lua. Antes leían la clave y después la cambiaban, así que un proceso que despertaba con su bloqueo vencido podía extender o borrar el del proceso siguiente, y si lo borraba, un tercero podía tomarlo mientras el segundo seguía trabajando. Con Upstash, `withLock` ahora necesita `eval` en el cliente, que `@upstash/redis` ya tiene. Con ioredis no cambia nada.
