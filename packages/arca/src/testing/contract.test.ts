import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { type ArcaClient, createArcaClient } from "../client";
import type { ExportIssueInput } from "../services/issuance-wsfex";
import type { IssueInput } from "../services/wsfe-derive";
import { matchWsfeVoucherIdentity } from "../services/wsfe-identity";
import { createFileStore } from "../store/file";
import { createFakeArca } from "../testing";

/**
 * One domestic, one export and one CAEA scenario for two ARCAs. By default they
 * run against `createFakeArca()`. `pnpm --filter facturas test:contract` also
 * runs them against homologación, where each issues one voucher, and compares
 * which fields come back and how they are written. It reads the `ARCA_*`
 * variables, plus `ARCA_CONTRACT_SALES_POINT` and `ARCA_CONTRACT_ISSUER`. The
 * CAEA one needs a contingency sales point in `ARCA_CONTRACT_CAEA_SALES_POINT`.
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

const goods: ExportIssueInput = {
  salesPoint: 1,
  to: { country: 203, name: "Prueba", address: "Rua 1", taxId: "TEST-1" },
  export: { kind: "goods", incoterms: "FOB" },
  items: [
    {
      description: "Producto de prueba",
      unit: 7,
      quantity: 1,
      unitPrice: "1",
      amount: 100,
    },
  ],
  paymentTerms: "Contado",
};

async function exportScenario(
  client: ArcaClient,
  input: ExportIssueInput,
  breakRule: () => void = () => undefined
) {
  const { salesPoint } = input;
  const sequence = { salesPoint, voucherType: 19 as const };
  const issued = await client.issue(input, {
    include: { rawResponse: true, request: true },
  });
  if (issued.kind !== "authorized" || issued.recoveredByMatch) {
    throw new Error(`Expected a direct authorization, got ${issued.kind}.`);
  }
  const { number } = issued.voucher;
  const repeated = await client.wsfex.issue(issued.request);
  expect(repeated).toMatchObject({ kind: "authorized", reprocessed: true });
  const id = (await client.wsfex.getLastRequestId()) + 1;
  const skipped = await client.wsfex.issue({
    ...issued.request,
    id,
    number: number + 5,
  });
  expect(skipped).toMatchObject({ errors: [{ code: "1535" }] });
  breakRule();
  const broken = await client.wsfex.issue({
    ...issued.request,
    id,
    number: number + 1,
    currencyId: "DOL",
    exchangeRate: "1",
  });
  expect(broken).toMatchObject({ errors: [{ code: "1667" }] });
  const found = await client.wsfex.lookupVoucher({ ...sequence, number });
  expect(found.kind).toBe("found");
  const missing = await client.wsfex.lookupVoucher({
    ...sequence,
    number: number + 5,
  });
  expect(missing.kind).toBe("not_found");
  return {
    authorized: shape(issued.authorization.rawResponse),
    repeated: shape(repeated.raw),
    outOfSequence: shape(skipped.raw),
    brokenRule: shape(broken.raw),
    found: shape(found.raw),
    missing: shape(missing.raw),
  };
}

async function caeaScenario(client: ArcaClient, input: IssueInput) {
  const { voucherType, request: data } = client.preview(input);
  const { salesPoint } = input;
  const sequence = { salesPoint, voucherType };
  const day = String(data.voucherDate);
  const target = {
    period: `${day.slice(0, 4)}-${day.slice(4, 6)}`,
    fortnight: Number(day.slice(6)) <= 15 ? 1 : 2,
  } as const;
  const { caea } = await client.wsfe.requestCaea(target);
  const granted = await client.wsfe.lookupCaea(target);
  expect(granted?.caea).toBe(caea);
  const last = await client.lastAuthorized(sequence);
  const voucher = { data, caea, generatedAt: new Date() };
  const report = (voucherNumber: number, changes: { caea?: string } = {}) =>
    client.wsfe.reportCaeaVoucher({ ...voucher, ...changes, voucherNumber });
  const reported = await report(last + 1);
  expect(reported).toMatchObject({ kind: "reported", caea });
  const repeated = await report(last + 1);
  expect(repeated).toMatchObject({
    kind: "rejected",
    errors: [{ code: "703" }],
  });
  const unknown = await report(last + 2, { caea: "11111111111111" });
  expect(unknown).toMatchObject({
    kind: "rejected",
    observations: [{ code: "780" }],
  });
  const found = await client.wsfe.lookupVoucher({
    ...sequence,
    number: last + 1,
  });
  if (found.kind !== "found") {
    throw new Error("Expected the reported voucher.");
  }
  expect(found.voucher.cae).toBe(caea);
  expect(matchWsfeVoucherIdentity(data, last + 1, found.voucher)).toEqual({
    matches: true,
  });
  await expect(
    client.wsfe.reportCaeaUnused({ caea, salesPoint })
  ).rejects.toMatchObject({ serviceCode: "1202" });
  expect(await client.wsfe.lookupCaeaUnused({ caea, salesPoint })).toBeNull();
  return {
    granted: shape(granted?.raw),
    reported: shape(reported.raw),
    repeated: shape(repeated.raw),
    unknownCaea: shape(unknown.raw),
    found: shape(found.raw),
  };
}

/** Every field of an answer with the way its value is written. */
function shape(value: unknown, path = ""): Record<string, string> {
  if (value !== null && typeof value === "object") {
    return Object.assign(
      {},
      ...Object.entries(value)
        // `FEXEvents` holds ARCA's notices of the day.
        .filter(([key]) => !key.startsWith("@_") && key !== "FEXEvents")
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

function fakeExportScenario(input: ExportIssueInput) {
  const arca = createFakeArca();
  return exportScenario(arca.createClient(), input, () =>
    arca.rejectNext({ code: "1667", message: "Tipo de cambio fuera de rango" })
  );
}

it("keeps the shape of the fake's export answers", async () => {
  expect(await fakeExportScenario(goods)).toMatchInlineSnapshot(`
    {
      "authorized": {
        "FEXErr.ErrCode": "number",
        "FEXErr.ErrMsg": "text",
        "FEXResultAuth.Cae": "14 digits",
        "FEXResultAuth.Cbte_nro": "number",
        "FEXResultAuth.Cbte_tipo": "number",
        "FEXResultAuth.Cuit": "number",
        "FEXResultAuth.Fch_cbte": "8 digits",
        "FEXResultAuth.Fch_venc_Cae": "8 digits",
        "FEXResultAuth.Id": "number",
        "FEXResultAuth.Motivos_Obs": "empty",
        "FEXResultAuth.Punto_vta": "number",
        "FEXResultAuth.Reproceso": "text",
        "FEXResultAuth.Resultado": "text",
      },
      "brokenRule": {
        "FEXErr.ErrCode": "number",
        "FEXErr.ErrMsg": "text",
      },
      "found": {
        "FEXErr.ErrCode": "number",
        "FEXErr.ErrMsg": "text",
        "FEXResultGet.Cae": "14 digits",
        "FEXResultGet.Cbte_nro": "number",
        "FEXResultGet.Cbte_tipo": "number",
        "FEXResultGet.Cliente": "text",
        "FEXResultGet.Cuit_pais_cliente": "number",
        "FEXResultGet.Domicilio_cliente": "text",
        "FEXResultGet.Dst_cmp": "number",
        "FEXResultGet.Fch_venc_Cae": "8 digits",
        "FEXResultGet.Fecha_cbte": "8 digits",
        "FEXResultGet.Forma_pago": "text",
        "FEXResultGet.Id": "number",
        "FEXResultGet.Id_impositivo": "text",
        "FEXResultGet.Idioma_cbte": "number",
        "FEXResultGet.Imp_total": "number",
        "FEXResultGet.Incoterms": "text",
        "FEXResultGet.Incoterms_Ds": "number",
        "FEXResultGet.Items.Item.Pro_bonificacion": "number",
        "FEXResultGet.Items.Item.Pro_codigo": "empty",
        "FEXResultGet.Items.Item.Pro_ds": "text",
        "FEXResultGet.Items.Item.Pro_precio_uni": "number",
        "FEXResultGet.Items.Item.Pro_qty": "number",
        "FEXResultGet.Items.Item.Pro_total_item": "number",
        "FEXResultGet.Items.Item.Pro_umed": "number",
        "FEXResultGet.Moneda_Id": "text",
        "FEXResultGet.Moneda_ctz": "number",
        "FEXResultGet.Motivos_Obs": "empty",
        "FEXResultGet.Obs": "empty",
        "FEXResultGet.Obs_comerciales": "empty",
        "FEXResultGet.Permiso_existente": "text",
        "FEXResultGet.Punto_vta": "number",
        "FEXResultGet.Resultado": "text",
        "FEXResultGet.Tipo_expo": "number",
      },
      "missing": {
        "FEXErr.ErrCode": "number",
        "FEXErr.ErrMsg": "text",
        "FEXResultGet.Cbte_nro": "number",
        "FEXResultGet.Cbte_tipo": "number",
        "FEXResultGet.Cuit_pais_cliente": "number",
        "FEXResultGet.Dst_cmp": "number",
        "FEXResultGet.Id": "number",
        "FEXResultGet.Idioma_cbte": "number",
        "FEXResultGet.Imp_total": "number",
        "FEXResultGet.Moneda_ctz": "number",
        "FEXResultGet.Punto_vta": "number",
        "FEXResultGet.Tipo_expo": "number",
      },
      "outOfSequence": {
        "FEXErr.ErrCode": "number",
        "FEXErr.ErrMsg": "text",
      },
      "repeated": {
        "FEXErr.ErrCode": "number",
        "FEXErr.ErrMsg": "text",
        "FEXResultAuth.Cae": "14 digits",
        "FEXResultAuth.Cbte_nro": "number",
        "FEXResultAuth.Cbte_tipo": "number",
        "FEXResultAuth.Cuit": "number",
        "FEXResultAuth.Fch_cbte": "8 digits",
        "FEXResultAuth.Fch_venc_Cae": "8 digits",
        "FEXResultAuth.Id": "number",
        "FEXResultAuth.Motivos_Obs": "empty",
        "FEXResultAuth.Punto_vta": "number",
        "FEXResultAuth.Reproceso": "text",
        "FEXResultAuth.Resultado": "text",
      },
    }
  `);
});

const fakeCaeaScenario = (input: IssueInput) =>
  caeaScenario(createFakeArca().createClient(), input);

// The shapes homologación returned on 2026-12-24.
it("keeps the shape of the fake's CAEA answers", async () => {
  expect(await fakeCaeaScenario(responsableInscripto)).toMatchInlineSnapshot(`
    {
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
        "ResultGet.Iva.AlicIva.BaseImp": "number",
        "ResultGet.Iva.AlicIva.Id": "number",
        "ResultGet.Iva.AlicIva.Importe": "number",
        "ResultGet.MonCotiz": "number",
        "ResultGet.MonId": "text",
        "ResultGet.PtoVta": "number",
        "ResultGet.Resultado": "text",
      },
      "granted": {
        "ResultGet.CAEA": "14 digits",
        "ResultGet.FchProceso": "14 digits",
        "ResultGet.FchTopeInf": "8 digits",
        "ResultGet.FchVigDesde": "8 digits",
        "ResultGet.FchVigHasta": "8 digits",
        "ResultGet.Orden": "number",
        "ResultGet.Periodo": "number",
      },
      "repeated": {
        "Errors.Err.Code": "number",
        "Errors.Err.Msg": "text",
        "FeCabResp.CantReg": "number",
        "FeCabResp.CbteTipo": "number",
        "FeCabResp.Cuit": "number",
        "FeCabResp.FchProceso": "14 digits",
        "FeCabResp.PtoVta": "number",
        "FeCabResp.Reproceso": "text",
        "FeCabResp.Resultado": "text",
        "FeDetResp.FECAEADetResponse.CAEA": "14 digits",
        "FeDetResp.FECAEADetResponse.CbteDesde": "number",
        "FeDetResp.FECAEADetResponse.CbteFch": "8 digits",
        "FeDetResp.FECAEADetResponse.CbteHasta": "number",
        "FeDetResp.FECAEADetResponse.Concepto": "number",
        "FeDetResp.FECAEADetResponse.DocNro": "number",
        "FeDetResp.FECAEADetResponse.DocTipo": "number",
        "FeDetResp.FECAEADetResponse.Resultado": "text",
      },
      "reported": {
        "FeCabResp.CantReg": "number",
        "FeCabResp.CbteTipo": "number",
        "FeCabResp.Cuit": "number",
        "FeCabResp.FchProceso": "14 digits",
        "FeCabResp.PtoVta": "number",
        "FeCabResp.Reproceso": "text",
        "FeCabResp.Resultado": "text",
        "FeDetResp.FECAEADetResponse.CAEA": "14 digits",
        "FeDetResp.FECAEADetResponse.CbteDesde": "number",
        "FeDetResp.FECAEADetResponse.CbteFch": "8 digits",
        "FeDetResp.FECAEADetResponse.CbteHasta": "number",
        "FeDetResp.FECAEADetResponse.Concepto": "number",
        "FeDetResp.FECAEADetResponse.DocNro": "number",
        "FeDetResp.FECAEADetResponse.DocTipo": "number",
        "FeDetResp.FECAEADetResponse.Resultado": "text",
      },
      "unknownCaea": {
        "FeCabResp.CantReg": "number",
        "FeCabResp.CbteTipo": "number",
        "FeCabResp.Cuit": "number",
        "FeCabResp.FchProceso": "14 digits",
        "FeCabResp.PtoVta": "number",
        "FeCabResp.Reproceso": "text",
        "FeCabResp.Resultado": "text",
        "FeDetResp.FECAEADetResponse.CAEA": "14 digits",
        "FeDetResp.FECAEADetResponse.CbteDesde": "number",
        "FeDetResp.FECAEADetResponse.CbteFch": "8 digits",
        "FeDetResp.FECAEADetResponse.CbteHasta": "number",
        "FeDetResp.FECAEADetResponse.Concepto": "number",
        "FeDetResp.FECAEADetResponse.DocNro": "number",
        "FeDetResp.FECAEADetResponse.DocTipo": "number",
        "FeDetResp.FECAEADetResponse.Observaciones.Obs.Code": "number",
        "FeDetResp.FECAEADetResponse.Observaciones.Obs.Msg": "text",
        "FeDetResp.FECAEADetResponse.Resultado": "text",
      },
    }
  `);
});

describe.runIf(againstArca)("homologación", () => {
  const caeaSalesPoint = Number(process.env.ARCA_CONTRACT_CAEA_SALES_POINT);
  const salesPoint = Number(process.env.ARCA_CONTRACT_SALES_POINT ?? 1);

  function homologacion() {
    // The store only keeps the ticket: ARCA refuses a second login for minutes.
    const client = createArcaClient({
      store: createFileStore(join(tmpdir(), "facturas-contract")),
    });
    if (client.config.environment !== "test") {
      throw new Error("This scenario issues a voucher: use homologación.");
    }
    return client;
  }

  it("answers a domestic voucher like the fake, field by field", async () => {
    const input = {
      ...(process.env.ARCA_CONTRACT_ISSUER === "responsable_inscripto"
        ? responsableInscripto
        : monotributo),
      salesPoint,
    };
    const real = await scenario(homologacion(), input);
    expect(await fakeScenario(input)).toEqual(real);
  }, 120_000);

  it("answers an export like the fake, field by field", async () => {
    const input = { ...goods, salesPoint };
    const real = await exportScenario(homologacion(), input);
    expect(await fakeExportScenario(input)).toEqual(real);
  }, 120_000);

  it.runIf(caeaSalesPoint)(
    "answers a CAEA report like the fake, field by field",
    async () => {
      const input = { ...responsableInscripto, salesPoint: caeaSalesPoint };
      const real = await caeaScenario(homologacion(), input);
      expect(await fakeCaeaScenario(input)).toEqual(real);
    },
    120_000
  );
});
