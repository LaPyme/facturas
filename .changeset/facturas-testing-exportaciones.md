---
"facturas": minor
---

`createFakeArca()` cubre las facturas de exportación. `issue()` con `export`, las notas E, `recover()` y `lookup()` corren contra la misma ARCA en memoria que las facturas locales, con el identificador de pedido que usa WSFEX para no autorizar dos veces. `wsfex.getExchangeRate()` responde siempre 1000 pesos. `arca.vouchers` junta los comprobantes locales y los de exportación en el orden en que se autorizaron.
