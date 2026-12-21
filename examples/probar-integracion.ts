import assert from "node:assert/strict";
import { test } from "node:test";
import { type ArcaClient, createMemoryStore } from "facturas";
import { createFakeArca } from "facturas/testing";

// El código de tu aplicación. Recibe el cliente, así el test le pasa uno falso.
function facturar(arca: ArcaClient, venta: { id: string; amount: number }) {
  return arca.issue(
    {
      issuer: "monotributo",
      salesPoint: 1,
      to: { condition: "consumidor_final" },
      items: [{ amount: venta.amount }],
    },
    { idempotencyKey: venta.id }
  );
}

test("no factura dos veces si se pierde la respuesta de ARCA", async () => {
  const arca = createFakeArca();
  const store = createMemoryStore();
  const venta = { id: "venta-001", amount: 150_000 };

  arca.loseNextResponse(); // ARCA autoriza, pero la respuesta no llega
  arca.failNextLookup(); // y la consulta que sigue también falla
  const primera = await facturar(arca.createClient({ store }), venta);
  assert.equal(primera.kind, "indeterminate");

  // El proceso se reinicia: otro cliente, el mismo store y la misma ARCA.
  const segunda = await facturar(arca.createClient({ store }), venta);
  assert.equal(segunda.kind, "authorized");

  assert.equal(arca.vouchers.length, 1);
  assert.deepEqual(arca.pending, []);
});
