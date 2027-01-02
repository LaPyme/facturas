---
"facturas": minor
---

`client.wsfe` cubre CAEA, para vender cuando ARCA no responde. `requestCaea()` pide el código de la quincena o devuelve el que ya estaba otorgado, `reportCaeaVoucher()` informa cada comprobante con un solo envío y devuelve `reported`, `rejected` o `indeterminate`, y `reportCaeaUnused()` informa un punto de venta sin uso. `createFakeArca()` cubre los cinco métodos. Está en la guía [Contingencia con CAEA](https://facturas-sdk.dev/guides/contingency).
