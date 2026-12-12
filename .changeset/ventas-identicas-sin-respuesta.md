---
"facturas": minor
---

Dos ventas con los mismos datos fiscales ya no pueden terminar con tres comprobantes. Cuando el envío de una clave queda sin respuesta y su número sigue vacío, otra clave con los mismos datos ya no lo toma: `issue()` devuelve `indeterminate` con `lookup.kind === "blocked"` y no escribe nada hasta que se resuelva la clave `by`. Para resolverla, repetí la llamada original de `by` con su misma clave y su mismo input. Si ARCA rechaza esa repetición, la espera termina. La reserva guarda ese rechazo en `retryRejectedAt`. Una venta con datos distintos toma el número como antes, y una venta cuya anterior tuvo respuesta no consulta nada más.
