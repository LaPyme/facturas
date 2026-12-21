---
"facturas": minor
---

`facturas/testing` trae `createFakeArca()`, una ARCA en memoria para probar tu integración sin certificado ni conexión. Corre el `issue()`, el store y la recuperación reales, y te deja provocar los cuatro resultados: rechazar un comprobante, perder un pedido o su respuesta, tomar el número desde otro sistema o rechazar el ticket. `arca.vouchers` muestra lo que ARCA autorizó, para comprobar que nada se facturó dos veces. Cubre WSFE. Está en la guía [Probar tu integración](https://facturas-sdk.dev/guides/testing).
