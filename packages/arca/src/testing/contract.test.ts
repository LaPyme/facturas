import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { type ArcaClient, createArcaClient } from "../client";
import type { IssueInput } from "../services/wsfe-derive";
import { createFileStore } from "../store/file";
import { createFakeArca } from "../testing";

/**
 * One scenario for two ARCAs. By default it runs against `createFakeArca()`.
 * `pnpm --filter facturas test:contract` also runs it against homologación,
 * where it issues one voucher, and compares which fields come back and how
 * they are written. It reads the `ARCA_*` variables, plus
 * `ARCA_CONTRACT_SALES_POINT` and `ARCA_CONTRACT_ISSUER`.
 */
const againstArca = process.env.ARCA_CONTRACT === "1";
const monotributo: IssueInput = {
  issuer: "monotributo",
  salesPoint: 1,
  to: { condition: "consumidor_final" },
  items: [{ amount: 100 }],
};
const responsableInscripto: IssueInput = {
  issuer: "responsable_inscripto",
  salesPoint: 1,
  to: { condition: "consumidor_final" },
  items: [{ gross: 100, vat: 21 }],
};

async function scenario(
  client: ArcaClient,
  input: IssueInput,
  // ARCA rejects the exchange rate by itself. The fake has to be told.
  breakRule: () => void = () => undefined
) {
  const { salesPoint } = input;
  const { voucherType } = client.preview(input);
  const sequence = { salesPoint, voucherType };
  const last = await client.lastAuthorized(sequence);
  const include = { rawResponse: true } as const;
  const issued = await client.issue(input, { include });
  if (issued.kind !== "authorized" || issued.recoveredByMatch) {
    throw new Error(`Expected a direct authorization, got ${issued.kind}.`);
  }
  expect(issued.voucher.number).toBe(last + 1);
  const skipped = await client.issue(input, { include, number: last + 5 });
  if (skipped.kind !== "rejected") {
    throw new Error(`Expected a rejection, got ${skipped.kind}.`);
  }
  expect(skipped.issues).toMatchObject([{ code: "10016" }]);
  breakRule();
  const broken = await client.issue(
    { ...input, currency: "USD", exchangeRate: "1" },
    { include }
  );
  if (broken.kind !== "rejected") {
    throw new Error(`Expected a rejection, got ${broken.kind}.`);
  }
  expect(broken.issues).toMatchObject([{ code: "10119" }]);
  const found = await client.wsfe.lookupVoucher({
    ...sequence,
    number: last + 1,
  });
  expect(found.kind).toBe("found");
  const missing = await client.wsfe.lookupVoucher({
    ...sequence,
    number: last + 5,
  });
  expect(missing.kind).toBe("not_found");
  return {
    authorized: shape(issued.authorization.rawResponse),
    outOfSequence: shape(skipped.authorization.rawResponse),
    brokenRule: shape(broken.authorization.rawResponse),
    found: shape(found.raw),
    missing: shape(missing.raw),
  };
}

/** Every field of an answer with the way its value is written. */
function shape(value: unknown, path = ""): Record<string, string> {
  if (value !== null && typeof value === "object") {
    return Object.assign(
      {},
      ...Object.entries(value)
        .filter(([key]) => !key.startsWith("@_"))
        .map(([key, child]) => shape(child, path ? `${path}.${key}` : key))
    );
  }
  return { [path]: written(String(value ?? "")) };
}

function written(text: string): string {
  if (/^\d{8}$/.test(text) || /^\d{14}$/.test(text)) {
    return `${text.length} digits`;
  }
  if (text === "") {
    return "empty";
  }
  return Number.isNaN(Number(text)) ? "text" : "number";
}

function fakeScenario(input: IssueInput) {
  const arca = createFakeArca();
  return scenario(arca.createClient(), input, () =>
    arca.rejectNext({ code: "10119", message: "Tipo de cambio fuera de rango" })
  );
}

// The shapes homologación returned on 2026-12-21.
it("keeps the shape of the fake's answers", async () => {
  expect(await fakeScenario(monotributo)).toMatchInlineSnapshot(`
    {
      "authorized": {
        "FeCabResp.CantReg": "number",
        "FeCabResp.CbteTipo": "number",
        "FeCabResp.Cuit": "number",
        "FeCabResp.FchProceso": "14 digits",
        "FeCabResp.PtoVta": "number",
        "FeCabResp.Reproceso": "text",
        "FeCabResp.Resultado": "text",
        "FeDetResp.FECAEDetResponse.CAE": "14 digits",
        "FeDetResp.FECAEDetResponse.CAEFchVto": "8 digits",
        "FeDetResp.FECAEDetResponse.CbteDesde": "number",
        "FeDetResp.FECAEDetResponse.CbteFch": "8 digits",
        "FeDetResp.FECAEDetResponse.CbteHasta": "number",
        "FeDetResp.FECAEDetResponse.Concepto": "number",
        "FeDetResp.FECAEDetResponse.DocNro": "number",
        "FeDetResp.FECAEDetResponse.DocTipo": "number",
        "FeDetResp.FECAEDetResponse.Resultado": "text",
      },
      "brokenRule": {
        "FeCabResp.CantReg": "number",
        "FeCabResp.CbteTipo": "number",
        "FeCabResp.Cuit": "number",
        "FeCabResp.FchProceso": "14 digits",
        "FeCabResp.PtoVta": "number",
        "FeCabResp.Reproceso": "text",
        "FeCabResp.Resultado": "text",
        "FeDetResp.FECAEDetResponse.CAE": "empty",
        "FeDetResp.FECAEDetResponse.CAEFchVto": "empty",
        "FeDetResp.FECAEDetResponse.CbteDesde": "number",
        "FeDetResp.FECAEDetResponse.CbteFch": "8 digits",
        "FeDetResp.FECAEDetResponse.CbteHasta": "number",
        "FeDetResp.FECAEDetResponse.Concepto": "number",
        "FeDetResp.FECAEDetResponse.DocNro": "number",
        "FeDetResp.FECAEDetResponse.DocTipo": "number",
        "FeDetResp.FECAEDetResponse.Observaciones.Obs.Code": "number",
        "FeDetResp.FECAEDetResponse.Observaciones.Obs.Msg": "text",
        "FeDetResp.FECAEDetResponse.Resultado": "text",
      },
      "found": {
        "ResultGet.CbteDesde": "number",
        "ResultGet.CbteFch": "8 digits",
        "ResultGet.CbteHasta": "number",
        "ResultGet.CbteTipo": "number",
        "ResultGet.CodAutorizacion": "14 digits",
        "ResultGet.Concepto": "number",
        "ResultGet.CondicionIVAReceptorId": "number",
        "ResultGet.DocNro": "number",
        "ResultGet.DocTipo": "number",
        "ResultGet.EmisionTipo": "text",
        "ResultGet.FchProceso": "14 digits",
        "ResultGet.FchServDesde": "empty",
        "ResultGet.FchServHasta": "empty",
        "ResultGet.FchVto": "8 digits",
        "ResultGet.FchVtoPago": "empty",
        "ResultGet.ImpIVA": "number",
        "ResultGet.ImpNeto": "number",
        "ResultGet.ImpOpEx": "number",
        "ResultGet.ImpTotConc": "number",
        "ResultGet.ImpTotal": "number",
        "ResultGet.ImpTrib": "number",
        "ResultGet.MonCotiz": "number",
        "ResultGet.MonId": "text",
        "ResultGet.PtoVta": "number",
        "ResultGet.Resultado": "text",
      },
      "missing": {
        "Errors.Err.Code": "number",
        "Errors.Err.Msg": "text",
      },
      "outOfSequence": {
        "Errors.Err.Code": "number",
        "Errors.Err.Msg": "text",
        "FeCabResp.CantReg": "number",
        "FeCabResp.CbteTipo": "number",
        "FeCabResp.Cuit": "number",
        "FeCabResp.FchProceso": "14 digits",
        "FeCabResp.PtoVta": "number",
        "FeCabResp.Reproceso": "text",
        "FeCabResp.Resultado": "text",
        "FeDetResp.FECAEDetResponse.CAE": "empty",
        "FeDetResp.FECAEDetResponse.CAEFchVto": "empty",
        "FeDetResp.FECAEDetResponse.CbteDesde": "number",
        "FeDetResp.FECAEDetResponse.CbteFch": "8 digits",
        "FeDetResp.FECAEDetResponse.CbteHasta": "number",
        "FeDetResp.FECAEDetResponse.Concepto": "number",
        "FeDetResp.FECAEDetResponse.DocNro": "number",
        "FeDetResp.FECAEDetResponse.DocTipo": "number",
        "FeDetResp.FECAEDetResponse.Resultado": "text",
      },
    }
  `);
});

it.runIf(againstArca)(
  "matches homologación field by field",
  async () => {
    // The store only keeps the ticket: ARCA refuses a second login for minutes.
    const client = createArcaClient({
      store: createFileStore(join(tmpdir(), "facturas-contract")),
    });
    if (client.config.environment !== "test") {
      throw new Error("This scenario issues a voucher: use homologación.");
    }
    const input = {
      ...(process.env.ARCA_CONTRACT_ISSUER === "responsable_inscripto"
        ? responsableInscripto
        : monotributo),
      salesPoint: Number(process.env.ARCA_CONTRACT_SALES_POINT ?? 1),
    };
    const real = await scenario(client, input);
    expect(await fakeScenario(input)).toEqual(real);
  },
  120_000
);
