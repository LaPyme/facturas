---
"facturas": patch
---

`timeout` ahora limita cada pedido HTTP completo, como dice la documentación. Antes solo contaba el tiempo sin datos, así que una respuesta que mandaba bytes de a poco podía colgar el pedido. Abortar el `signal` también corta la espera entre reintentos. `node-forge` sube a 1.4.5 y `fast-xml-parser` a 5.12.1, que corrigen las vulnerabilidades que reporta `npm audit`.
