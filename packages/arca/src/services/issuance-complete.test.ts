import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createMemoryStore } from "../store/memory";
import { attemptKey, sequenceKey } from "../store/types";
import { wsmtxcaHeader, wsmtxcaRequest } from "./issuance-wsmtxca";
import { createVouchersService } from "./vouchers";
import {
  createWsfeService,
  type WsfeIssueInput,
  type WsfeVoucherInfo,
  type WsfeVoucherInput,
  type WsfeVoucherLookupResult,
} from "./wsfe";
import { deriveWsfeInvoice, type IssueInput } from "./wsfe-derive";
import { matchWsfeVoucherIdentity } from "./wsfe-identity";
import { createWsmtxcaService } from "./wsmtxca";

// The fixtures are dated around 2026-09-04, and ARCA only accepts a voucher
// dated near the day it is sent.
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-09-05T15:00:00Z"));
});
afterEach(() => {
  vi.useRealTimers();
});

const invoice: IssueInput = {
  issuer: "responsable_inscripto",
  salesPoint: 1,
  date: "20260906",
  to: { condition: "responsable_inscripto", cuit: "20123456789" },
  items: [{ net: 10_000, vat: 21 }],
};
const tax = { id: 2, description: "IIBB", base: 10_000, rate: 3, amount: 300 };
const evidence = {
  service: "wsfe" as const,
  operation: "FECAESolicitar",
  results: {},
  errors: [],
  observations: [],
};
const absent: WsfeVoucherLookupResult = {
  service: "wsfe",
  operation: "FECompConsultar",
  kind: "not_found",
  observations: [],
  errors: [],
  raw: {},
};
function found(data: WsfeVoucherInput, number: number): WsfeVoucherInfo {
  return {
    ...structuredClone(data),
    documentNumber: String(data.documentNumber),
    exchangeRate: Number(data.exchangeRate),
    voucherNumber: number,
    result: "A",
    cae: "12345678901234",
    caeExpiry: "20260916",
    raw: {},
  };
}
function fixture() {
  const records = new Map<string, WsfeVoucherInfo>();
  const store = createMemoryStore();
  const wsfe = {
    getNextVoucherNumber: vi.fn(() => Promise.resolve(9)),
    lookupVoucher: vi.fn(
      async ({
        voucherType,
        number,
      }: {
        voucherType: number;
        number: number;
      }): Promise<WsfeVoucherLookupResult> => {
        await Promise.resolve();
        const voucher = records.get(`${voucherType}:${number}`);
        return voucher
          ? {
              kind: "found",
              service: "wsfe",
              operation: "FECompConsultar",
              observations: [],
              raw: {},
              voucher,
            }
          : absent;
      }
    ),
    issue: vi.fn(async ({ data, voucherNumber }: WsfeIssueInput) => {
      await Promise.resolve();
      records.set(
        `${data.voucherType}:${voucherNumber}`,
        found(data, voucherNumber)
      );
      return {
        ...evidence,
        kind: "authorized" as const,
        result: "A" as const,
        resultLevel: "detail" as const,
        cae: "12345678901234",
        caeExpiry: "20260916",
        voucherNumber,
      };
    }),
  };
  const client = createVouchersService(wsfe, {
    store,
    environment: "test",
    taxId: "20123456789",
  });
  return { client, wsfe, store, records };
}

describe("complete WSFE issuance", () => {
  it.each([
    ["ordinary", "responsable_inscripto", "responsable_inscripto", 1],
    ["ordinary", "responsable_inscripto", "consumidor_final", 6],
    ["ordinary", "monotributo", "consumidor_final", 11],
    ["retention_legend", "responsable_inscripto", "responsable_inscripto", 51],
    ["fce", "responsable_inscripto", "responsable_inscripto", 201],
    ["fce", "responsable_inscripto", "consumidor_final", 206],
    ["fce", "monotributo", "consumidor_final", 211],
  ] as const)(
    "previews and issues %s %s to %s as %s",
    async (family, issuer, condition, type) => {
      const { client, wsfe } = fixture();
      const input = {
        ...invoice,
        family,
        issuer,
        to: { condition, cuit: "20123456789" },
        items:
          issuer === "monotributo"
            ? [{ amount: 12_100 }]
            : [{ net: 10_000, vat: 21 }],
        dueDate: "20260930",
        ...(family === "fce" ? { fce: { cbu: "1234567890123456789012" } } : {}),
      } as IssueInput;
      const preview = client.preview(input);
      const result = await client.issue(input, {
        number: 42,
        include: { request: true },
      });
      expect(preview).toMatchObject({
        voucherType: type,
        amounts: { sentTotal: 12_100 },
      });
      expect(result).toMatchObject({
        kind: "authorized",
        request: preview.request,
        voucher: { number: 42, voucherType: type },
      });
      expect(wsfe.getNextVoucherNumber).not.toHaveBeenCalled();
    }
  );
  it("preserves reviewed amounts and tributes, including nonstandard historical VAT", async () => {
    const { client } = fixture();
    const result = await client.issue(
      {
        ...invoice,
        items: undefined,
        taxes: [tax],
        amounts: {
          net: 10_000,
          vat: 2099,
          vatRates: [{ id: 5, base: 10_000, amount: 2099 }],
        },
        total: 12_399,
      },
      { include: { request: true } }
    );
    expect(result).toMatchObject({
      kind: "authorized",
      request: {
        netAmount: 100,
        vatAmount: 20.99,
        taxAmount: 3,
        totalAmount: 123.99,
        taxes: [{ id: 2, baseAmount: 100, rate: 3, amount: 3 }],
      },
    });
  });
  it.each([1, 4, 5, 6, 7, 8, 9, 10, 13, 15, 16])(
    "supports numeric receiver condition %s",
    (condition) => {
      const { client } = fixture();
      expect(
        client.preview({
          ...invoice,
          to: { condition, document: { type: 80, number: "20123456789" } },
        }).request.receiverVatConditionId
      ).toBe(condition);
    }
  );
  it("preserves mixed services and payment in foreign currency", () => {
    const { client } = fixture();
    const preview = client.preview({
      ...invoice,
      currency: "USD",
      exchangeRate: "1200.125",
      paidInForeignCurrency: true,
      concept: "products_and_services",
      service: { from: "20260901", to: "20260906", dueDate: "20260930" },
    });
    expect(preview.request).toMatchObject({
      concept: 3,
      currencyId: "DOL",
      exchangeRate: "1200.125",
      sameCurrencyForeignCancellation: "S",
      serviceStartDate: "20260901",
    });
    expect(preview.header).toEqual({
      concept: 3,
      documentType: 80,
      documentNumber: "20123456789",
      receiverVatConditionId: 1,
      currencyId: "DOL",
      exchangeRate: "1200.125",
      serviceStartDate: "2026-09-01",
      serviceEndDate: "2026-09-06",
      paymentDueDate: "2026-09-30",
    });
  });
  it.each([
    [1, 2, 3],
    [6, 7, 8],
    [11, 12, 13],
    [51, 52, 53],
    [201, 202, 203],
    [206, 207, 208],
    [211, 212, 213],
  ])(
    "issues credit and debit notes in family %s/%s/%s",
    async (type, debit, credit) => {
      const { client, records, wsfe } = fixture();
      const isC = [11, 211].includes(type);
      const data = client.preview(
        isC
          ? { ...invoice, issuer: "monotributo", items: [{ amount: 12_100 }] }
          : invoice
      ).request;
      records.set(`${type}:1`, found({ ...data, voucherType: type }, 1));
      records.set(`${debit}:2`, found({ ...data, voucherType: debit }, 2));
      const items = isC
        ? [{ amount: 6050 }]
        : ([{ net: 5000, vat: 21 }] as const);
      const preview = await client.previewDebitNote({
        for: { salesPoint: 1, voucherType: type, number: 1 },
        items,
        date: "20260906",
        ...(type >= 200 ? { fce: { annulment: false } } : {}),
      });
      expect(wsfe.issue).not.toHaveBeenCalled();
      expect(preview.voucherType).toBe(debit);
      const issued = await client.issueDebitNote(
        {
          for: { salesPoint: 1, voucherType: type, number: 1 },
          items,
          date: "20260906",
          ...(type >= 200 ? { fce: { annulment: false } } : {}),
        },
        { include: { request: true } }
      );
      expect(issued).toMatchObject({
        kind: "authorized",
        request: { voucherType: debit, totalAmount: 60.5 },
        voucher: { header: preview.header },
      });
      const credited = await client.issueCreditNote(
        {
          for: { salesPoint: 1, voucherType: debit, number: 2 },
          all: true,
          date: "20260906",
          ...(type >= 200 ? { fce: { annulment: true } } : {}),
        },
        { include: { request: true } }
      );
      expect(credited).toMatchObject({
        kind: "authorized",
        request: {
          voucherType: credit,
          associatedVouchers: [{ type: debit, number: 2 }],
        },
      });
      // `debit` is a plain number here, so the note may be an export one.
      if (
        type >= 200 &&
        credited.kind === "authorized" &&
        !("service" in credited)
      ) {
        expect(credited.request.associatedVouchers?.[0]?.taxId).toBe(
          "20123456789"
        );
      }
    }
  );
  it("mirrors tributes on full notes and uses explicit tributes for partial notes", async () => {
    const { client, records } = fixture();
    records.set(
      "1:1",
      found(client.preview({ ...invoice, taxes: [tax] }).request, 1)
    );
    const target = { salesPoint: 1, voucherType: 1, number: 1 };
    expect(
      await client.previewCreditNote({
        for: target,
        all: true,
        date: "20260906",
      })
    ).toMatchObject({
      request: { totalAmount: 124, taxes: [{ id: 2, amount: 3 }] },
    });
    expect(
      await client.previewCreditNote({
        for: target,
        items: [{ net: 5000, vat: 21 }],
        taxes: [{ ...tax, base: 5000, amount: 150 }],
        date: "20260906",
      })
    ).toMatchObject({ request: { totalAmount: 62, taxes: [{ amount: 1.5 }] } });
  });
  it("rejects reversed periods before any provider call", async () => {
    const { client, wsfe } = fixture();
    await expect(
      client.issueDebitNote({
        ...invoice,
        associatedPeriod: { from: "20260930", to: "20260901" },
      })
    ).rejects.toMatchObject({
      code: "ARCA_INPUT_INVALID_VALUE",
      field: "associatedPeriod",
    });
    expect(wsfe.lookupVoucher).not.toHaveBeenCalled();
    expect(wsfe.getNextVoucherNumber).not.toHaveBeenCalled();
    expect(wsfe.issue).not.toHaveBeenCalled();
  });
  it("creates period-associated notes without consulting an invented original", async () => {
    const { client, wsfe } = fixture();
    const period = {
      ...invoice,
      associatedPeriod: { from: "20260801" as const, to: "20260831" as const },
    };
    const creditPreview = await client.previewCreditNote(period);
    const debitPreview = await client.previewDebitNote(period);
    expect(creditPreview).not.toHaveProperty("originals");
    expect(debitPreview).not.toHaveProperty("originals");
    expect(creditPreview.header).toEqual({
      concept: 1,
      documentType: 80,
      documentNumber: "20123456789",
      receiverVatConditionId: 1,
      currencyId: "PES",
      exchangeRate: "1",
    });
    expect(debitPreview.header).toEqual(creditPreview.header);
    expect(
      await client.issueCreditNote(period, { include: { request: true } })
    ).toMatchObject({
      kind: "authorized",
      voucher: { header: creditPreview.header },
      request: {
        voucherType: 3,
        associatedPeriod: { startDate: "20260801", endDate: "20260831" },
      },
    });
    expect(wsfe.lookupVoucher).not.toHaveBeenCalled();
  });
  it("replays a stored number after authorization and detects changed provider or reserved number", async () => {
    const { client, wsfe, store } = fixture();
    const options = { idempotencyKey: "sale", number: 41 };
    await client.issue({ ...invoice, taxes: [tax] }, options);
    expect(
      await client.issue({ ...invoice, taxes: [tax] }, options)
    ).toMatchObject({
      kind: "authorized",
      recoveredByMatch: true,
      voucher: { number: 41 },
    });
    expect(wsfe.issue).toHaveBeenCalledTimes(1);
    expect(
      JSON.parse(
        (await store.get(attemptKey("test", "20123456789", "sale"))) ?? "{}"
      )
    ).toMatchObject({ number: 41, sent: { taxAmount: 3 } });
    await expect(
      client.issue({ ...invoice, taxes: [tax] }, { ...options, number: 42 })
    ).rejects.toMatchObject({ code: "ARCA_INPUT_IDEMPOTENCY_MISMATCH" });
  });
  it.each([
    { concept: "products_and_services" },
    { dueDate: "20260901" },
    { taxes: [{ ...tax, amount: -1 }] },
    { taxes: [{ ...tax, id: 0 }] },
    { family: "fce" },
    { paidInForeignCurrency: true },
    { to: { condition: 5, document: { type: 80, number: "1" } } },
    { amounts: { net: 10_000, vat: 2100 } },
  ])("rejects invalid extended input before any I/O: %j", async (extra) => {
    const { client, wsfe } = fixture();
    await expect(
      client.issue({ ...invoice, ...extra } as IssueInput)
    ).rejects.toMatchObject({ name: "ArcaInputError" });
    expect(wsfe.issue).not.toHaveBeenCalled();
    expect(wsfe.getNextVoucherNumber).not.toHaveBeenCalled();
  });
  it("keeps reviewed total tolerance without rewriting its VAT", async () => {
    const { client } = fixture();
    const { items: _items, ...common } = invoice;
    const result = await client.issue(
      {
        ...common,
        amounts: {
          net: 10_000,
          vat: 2100,
          vatRates: [{ id: 5, base: 10_000, amount: 2100 }],
        },
        total: 12_101,
      },
      { include: { request: true } }
    );
    expect(result).toMatchObject({
      kind: "authorized",
      request: { totalAmount: 121.01, vatAmount: 21 },
      voucher: {
        amounts: { sentTotal: 12_101, computedTotal: 12_100, vatAdjustment: 0 },
      },
    });
  });
  it("recover only consults even when the reserved document is absent", async () => {
    const { client, records, wsfe } = fixture();
    await client.issue(invoice, { idempotencyKey: "recover", number: 17 });
    expect(await client.recover("recover")).toMatchObject({
      kind: "authorized",
      recoveredByMatch: true,
      voucher: { number: 17 },
    });
    records.clear();
    expect(await client.recover("recover")).toMatchObject({
      kind: "indeterminate",
      attempted: { number: 17 },
      lookup: { kind: "not_found" },
    });
    expect(wsfe.issue).toHaveBeenCalledTimes(1);
    expect(wsfe.getNextVoucherNumber).not.toHaveBeenCalled();
    await expect(
      client.recover("recover", { representedTaxId: "20304050607" })
    ).rejects.toMatchObject({ code: "ARCA_INPUT_IDEMPOTENCY_MISMATCH" });
  });
  it.each([
    "taxes",
    "optionalFields",
    "buyers",
    "activities",
    "sameCurrencyForeignCancellation",
  ] as const)("does not recover a voucher with conflicting %s", (field) => {
    const { client } = fixture();
    const sent = client.preview({
      ...invoice,
      currency: "USD",
      exchangeRate: "1",
      taxes: [tax],
      optionalFields: [{ id: "27", value: "SCA" }],
      buyers: [
        { documentType: 80, documentNumber: 20_123_456_789, percentage: 100 },
      ],
      activities: [{ id: 123 }],
      paidInForeignCurrency: true,
    }).request;
    const actual = found(sent, 9);
    Object.assign(actual, {
      [field]: field === "sameCurrencyForeignCancellation" ? "N" : [],
    });
    expect(matchWsfeVoucherIdentity(sent, 9, actual)).toMatchObject({
      matches: false,
      evidence: "conflict",
    });
    delete actual[field];
    expect(matchWsfeVoucherIdentity(sent, 9, actual)).toMatchObject({
      matches: false,
      evidence: "incomplete",
    });
  });
});

function transportFixture() {
  const vouchers = new Map<number, Record<string, unknown>>();
  const calls: string[] = [];
  const soap = {
    execute: vi
      .fn()
      .mockImplementation(
        async ({
          operation,
          body,
        }: {
          operation: string;
          body: Record<string, unknown>;
        }) => {
          await Promise.resolve();
          calls.push(operation);
          if (operation === "consultarUltimoComprobanteAutorizado") {
            return { result: { numeroComprobante: 8 } };
          }
          if (operation === "autorizarComprobante") {
            const data = body.comprobanteCAERequest as Record<string, unknown>;
            vouchers.set(
              Number(data.codigoTipoComprobante),
              structuredClone(data)
            );
            return {
              result: {
                resultado: "A",
                comprobanteResponse: {
                  CAE: "12345678901234",
                  fechaVencimientoCAE: "20260916",
                  numeroComprobante: data.numeroComprobante,
                },
              },
            };
          }
          const target = body.consultaComprobanteRequest as Record<
            string,
            unknown
          >;
          const data = vouchers.get(Number(target.codigoTipoComprobante));
          return {
            result: data
              ? {
                  comprobante: {
                    ...data,
                    codigoAutorizacion: "12345678901234",
                    fechaVencimiento: "2026-09-16",
                  },
                }
              : {
                  arrayErrores: {
                    codigoDescripcion: {
                      codigo: 1503,
                      descripcion: "No existe",
                    },
                  },
                },
          };
        }
      ),
  };
  const config = {
    taxId: "20123456789",
    certificatePem: "cert",
    privateKeyPem: "key",
    environment: "test" as const,
  };
  const auth = {
    login: vi.fn().mockResolvedValue({
      token: "token",
      sign: "sign",
      expiresAt: "2099-01-01T00:00:00Z",
    }),
  };
  const store = createMemoryStore();
  const client = createVouchersService(
    fixture().wsfe,
    { store, environment: "test", taxId: config.taxId },
    createWsmtxcaService({ config, auth, soap })
  );
  return { client, soap, calls, vouchers, config, auth, store };
}
const line = {
  description: "Product",
  quantity: 1,
  unit: 7,
  unitPrice: "100.000000",
  matrixCode: "7790001001054",
  matrixUnits: 1,
};
const detailed: IssueInput = {
  ...invoice,
  items: [{ ...line, net: 10_000, vat: 21 }],
};
function legacyWsmtxcaRecord(amount = 12_100) {
  return {
    v: 2,
    service: "wsmtxca",
    operation: "issue",
    salesPoint: 1,
    voucherType: 1,
    number: 9,
    inputHash: "legacy-hash",
    createdAt: "2026-09-06T12:00:00Z",
    sent: {
      ...deriveWsfeInvoice(detailed).data,
      details: [
        {
          ...line,
          amount,
          vatAmount: 2100,
          vatCondition: 5,
        },
      ],
    },
  } as const;
}
describe("WSMTXCA high-level API through the real transport adapter", () => {
  it("serializes every field in ComprobanteType sequence order", () => {
    const { comprobanteCAERequest } = wsmtxcaRequest(
      {
        ...legacyWsmtxcaRecord().sent,
        concept: 3,
        serviceStartDate: "20260801",
        serviceEndDate: "20260831",
        paymentDueDate: "20260910",
        totalAmount: 124,
        taxAmount: 3,
        currencyId: "DOL",
        exchangeRate: 1450,
        sameCurrencyForeignCancellation: "N",
        associatedVouchers: [{ type: 1, salesPoint: 1, number: 8 }],
        associatedPeriod: { startDate: "20260801", endDate: "20260831" },
        taxes: [{ id: 7, baseAmount: 100, rate: 3, amount: 3 }],
        optionalFields: [{ id: "27", value: "SCA" }],
        buyers: [
          {
            documentType: 80,
            documentNumber: 20_123_456_786,
            percentage: 100,
          },
        ],
        activities: [{ id: 123 }],
      },
      9
    );
    expect(Object.keys(comprobanteCAERequest)).toEqual([
      "codigoTipoComprobante",
      "numeroPuntoVenta",
      "numeroComprobante",
      "fechaEmision",
      "codigoTipoDocumento",
      "numeroDocumento",
      "condicionIVAReceptor",
      "importeGravado",
      "importeNoGravado",
      "importeExento",
      "importeSubtotal",
      "importeOtrosTributos",
      "importeTotal",
      "codigoMoneda",
      "cotizacionMoneda",
      "cancelaEnMismaMonedaExtranjera",
      "codigoConcepto",
      "fechaServicioDesde",
      "fechaServicioHasta",
      "fechaVencimientoPago",
      "arrayComprobantesAsociados",
      "periodoComprobantesAsociados",
      "arrayOtrosTributos",
      "arrayItems",
      "arraySubtotalesIVA",
      "arrayDatosAdicionales",
      "arrayCompradores",
      "arrayActividades",
    ]);
  });

  it("keeps newly derived request lines on the exact SDK invariant", () => {
    expect(() =>
      wsmtxcaRequest({
        ...deriveWsfeInvoice(detailed).data,
        totalAmount: 121.01,
        lines: [
          {
            ...line,
            discount: 0,
            vatCondition: 5,
            vatAmount: 2100,
            amount: 12_100,
          },
        ],
      })
    ).toThrowError(expect.objectContaining({ code: "ARCA_ISSUE_INVARIANT" }));
  });
  it("omits the tribute amount together with its detail when there are no tributes", () => {
    const { client } = transportFixture();
    // ARCA rejects a zero importeOtrosTributos without arrayOtrosTributos
    // with error 114, so neither field may travel alone.
    const without = client.preview(detailed, { service: "wsmtxca" });
    expect(without.request.comprobanteCAERequest).not.toHaveProperty(
      "importeOtrosTributos"
    );
    expect(without.request.comprobanteCAERequest).not.toHaveProperty(
      "arrayOtrosTributos"
    );
    expect(without.request.comprobanteCAERequest.importeTotal).toBe(121);
    const withTax = client.preview(
      { ...detailed, taxes: [tax] },
      { service: "wsmtxca" }
    );
    expect(withTax.request.comprobanteCAERequest).toMatchObject({
      importeOtrosTributos: 3,
      arrayOtrosTributos: { otroTributo: [{ codigo: 2, importe: 3 }] },
    });
  });
  it("keeps adjusted class A lines and VAT subtotals consistent", () => {
    const { client } = transportFixture();
    const preview = client.preview(
      {
        ...invoice,
        items: [
          { ...line, net: 10_000, vat: 0 },
          { ...line, net: 10_000, vat: 21 },
        ],
        total: 22_101,
      },
      { service: "wsmtxca" }
    );
    expect(preview.request.comprobanteCAERequest).toMatchObject({
      importeTotal: 221.01,
      arrayItems: {
        item: [
          { codigoCondicionIVA: 3, importeIVA: 0, importeItem: 100 },
          { codigoCondicionIVA: 5, importeIVA: 21.01, importeItem: 121.01 },
        ],
      },
      arraySubtotalesIVA: {
        subtotalIVA: [
          { codigo: 3, importe: 0 },
          { codigo: 5, importe: 21.01 },
        ],
      },
    });
  });
  it("keeps class B gross lines on their formula while grouping VAT", () => {
    const { client } = transportFixture();
    const preview = client.preview(
      {
        ...invoice,
        to: { condition: "consumidor_final" },
        items: Array.from({ length: 10 }, () => ({
          ...line,
          unitPrice: "0.02",
          gross: 2,
          vat: 21 as const,
        })),
      },
      { service: "wsmtxca" }
    );
    const request = preview.request.comprobanteCAERequest;
    expect(request.codigoTipoComprobante).toBe(6);
    expect(request.arrayItems.item).toHaveLength(10);
    expect(
      request.arrayItems.item.every(
        (item) => item.importeItem === 0.02 && !("importeIVA" in item)
      )
    ).toBe(true);
    expect(request.arraySubtotalesIVA).toEqual({
      subtotalIVA: [{ codigo: 5, importe: 0.03 }],
    });
  });
  it("previews, issues and recovers complete item and tax evidence", async () => {
    const { client, calls, soap, vouchers } = transportFixture();
    const options = {
      service: "wsmtxca" as const,
      idempotencyKey: "invoice",
      include: { request: true },
    };
    const input = { ...detailed, taxes: [tax] };
    const preview = client.preview(input, { service: "wsmtxca" });
    expect(calls).toEqual([]);
    expect(preview.header).toEqual({
      concept: 1,
      documentType: 80,
      documentNumber: "20123456789",
      receiverVatConditionId: 1,
      currencyId: "PES",
      exchangeRate: "1",
    });
    expect(preview.request.comprobanteCAERequest).toMatchObject({
      importeTotal: 124,
      arrayItems: {
        item: [{ descripcion: "Product", importeIVA: 21, importeItem: 121 }],
      },
      arrayOtrosTributos: { otroTributo: [{ codigo: 2, importe: 3 }] },
    });
    expect(await client.issue(input, options)).toMatchObject({
      kind: "authorized",
      authorization: { service: "wsmtxca" },
      voucher: { number: 9, header: preview.header },
    });
    expect(
      soap.execute.mock.calls.find(
        ([arg]) => arg.operation === "autorizarComprobante"
      )?.[0].retries
    ).toBe(0);
    expect(await client.issue(input, options)).toMatchObject({
      kind: "authorized",
      recoveredByMatch: true,
      voucher: { header: preview.header },
    });
    expect(calls.filter((c) => c === "autorizarComprobante")).toHaveLength(1);
    const raw = vouchers.get(1) as Record<string, unknown>;
    const items = (raw.arrayItems as { item: { descripcion: string }[] }).item;
    if (items[0]) {
      items[0].descripcion = "Different product, same total";
    }
    expect(await client.issue(input, options)).toMatchObject({
      kind: "conflict",
    });
    expect(calls.filter((c) => c === "autorizarComprobante")).toHaveLength(1);
  });
  it("recovers pre-upgrade v2 detail evidence without rewriting it", async () => {
    const { client, store, calls, vouchers } = transportFixture();
    const key = attemptKey("test", "20123456789", "legacy");
    const json = JSON.stringify(legacyWsmtxcaRecord(12_099));
    await store.set(key, json);
    const found = structuredClone(
      client.preview(detailed, { service: "wsmtxca" }).request
        .comprobanteCAERequest
    );
    found.numeroComprobante = 9;
    const [firstLine] = found.arrayItems.item;
    if (!firstLine) {
      throw new Error("fixture has no WSMTXCA line");
    }
    firstLine.importeItem = 120.99;
    vouchers.set(1, found);
    expect(
      await client.recover("legacy", { include: { request: true } })
    ).toMatchObject({
      kind: "authorized",
      recoveredByMatch: true,
      voucher: {
        number: 9,
        header: {
          concept: 1,
          documentType: 80,
          documentNumber: "20123456789",
          receiverVatConditionId: 1,
          currencyId: "PES",
          exchangeRate: "1",
        },
      },
      request: {
        comprobanteCAERequest: {
          numeroComprobante: 9,
          importeTotal: 121,
          arrayItems: {
            item: [{ importeBonificacion: 0, importeItem: 120.99 }],
          },
        },
      },
    });
    expect(calls).toEqual(["consultarComprobante"]);
    expect(await store.get(key)).toBe(json);
  });
  it("no renueva autenticación ni reemite ante un número inválido y un error de token", async () => {
    const { client, soap, calls, auth } = transportFixture();
    soap.execute.mockImplementationOnce(async ({ operation }) => {
      await Promise.resolve();
      calls.push(operation);
      return {
        result: {
          numeroComprobante: "12abc",
          arrayErrores: {
            codigoDescripcion: { codigo: 600, descripcion: "Token vencido" },
          },
        },
      };
    });
    await expect(
      client.issue(detailed, {
        service: "wsmtxca",
        number: 9,
        idempotencyKey: "numero-invalido-token",
      })
    ).resolves.toMatchObject({
      kind: "indeterminate",
      attempt: {
        reason: "invalid_response",
        errors: [{ code: "600", message: "Token vencido" }],
      },
      lookup: { kind: "not_found" },
    });
    expect(calls).toEqual(["autorizarComprobante", "consultarComprobante"]);
    expect(auth.login).toHaveBeenCalledTimes(2);
    expect(auth.login).not.toHaveBeenCalledWith(
      "wsmtxca",
      expect.objectContaining({ forceRefresh: true })
    );
  });
  it.each([
    ["numeroComprobante", "12abc", 9, "12abc"],
    ["numeroComprobante", "1.5", 9, "1.5"],
    ["numeroComprobante", 100_000_000, 9, 100_000_000],
    ["numeroPuntoVenta", "1abc", 1, "12abc"],
    ["numeroPuntoVenta", "1.5", 1, "1.5"],
    ["numeroPuntoVenta", 100_000, 1, 100_000_000],
    ["codigoTipoComprobante", "1abc", 1, "12abc"],
    ["codigoTipoComprobante", "1.5", 1, "1.5"],
    ["codigoTipoComprobante", 1000, 1, 100_000_000],
  ] as const)(
    "conserva la reserva con %s=%s inválido y recupera sin volver a emitir",
    async (field, invalidValue, validValue, invalidAuthorizationNumber) => {
      const { client, soap, calls, vouchers, store } = transportFixture();
      const options = {
        service: "wsmtxca" as const,
        idempotencyKey: "coordenadas-invalidas",
        number: 9,
        include: { request: true, rawResponse: true },
      };
      const raw = {
        resultado: "O",
        comprobanteResponse: {
          CAE: "12345678901234",
          fechaVencimientoCAE: "20260916",
          numeroComprobante: invalidAuthorizationNumber,
        },
        arrayErrores: {
          codigoDescripcion: { codigo: 999, descripcion: "Error informado" },
        },
        arrayObservaciones: {
          codigoDescripcion: {
            codigo: 100,
            descripcion: "Observación informada",
          },
        },
      };
      soap.execute.mockImplementationOnce(async ({ operation, body }) => {
        await Promise.resolve();
        calls.push(operation);
        // ARCA pudo autorizar la reserva aunque ambas respuestas estén dañadas.
        vouchers.set(1, {
          ...structuredClone(body.comprobanteCAERequest),
          [field]: invalidValue,
        });
        return { result: raw };
      });
      const lookup = {
        kind: "failed",
        error: {
          name: "ArcaInvalidSoapResponseError",
          code: "ARCA_INVALID_SOAP_RESPONSE",
          service: "wsmtxca",
          operation: "consultarComprobante",
        },
      };
      const uncertain = {
        kind: "indeterminate",
        attempted: { salesPoint: 1, voucherType: 1, number: 9 },
        lookup,
      };
      expect(await client.issue(detailed, options)).toMatchObject({
        ...uncertain,
        attempt: {
          kind: "indeterminate",
          reason: "invalid_response",
          results: { operation: "O" },
          result: "O",
          cae: "12345678901234",
          caeExpiry: "2026-09-16",
          errors: [{ code: "999", message: "Error informado" }],
          observations: [{ code: "100", message: "Observación informada" }],
          rawResponse: raw,
        },
        request: { comprobanteCAERequest: { numeroComprobante: 9 } },
      });
      const key = attemptKey("test", "20123456789", options.idempotencyKey);
      const reservation = await store.get(key);
      expect(JSON.parse(reservation ?? "{}")).toMatchObject({
        service: "wsmtxca",
        salesPoint: 1,
        voucherType: 1,
        number: 9,
      });
      expect(await client.recover(options.idempotencyKey)).toMatchObject(
        uncertain
      );
      expect(await client.issue(detailed, options)).toMatchObject(uncertain);
      expect(await store.get(key)).toBe(reservation);

      const storedVoucher = vouchers.get(1);
      if (!storedVoucher) {
        throw new Error("Falta el comprobante WSMTXCA de la reserva");
      }
      storedVoucher[field] = validValue;
      expect(await client.recover(options.idempotencyKey)).toMatchObject({
        kind: "authorized",
        recoveredByMatch: true,
        voucher: {
          salesPoint: 1,
          voucherType: 1,
          number: 9,
          cae: "12345678901234",
          caeExpiry: "2026-09-16",
        },
      });
      expect(await store.get(key)).toBe(reservation);
      expect(calls).toEqual([
        "autorizarComprobante",
        "consultarComprobante",
        "consultarComprobante",
        "consultarComprobante",
        "consultarComprobante",
      ]);
      expect(soap.execute.mock.calls[0]?.[0]).toMatchObject({
        operation: "autorizarComprobante",
        retries: 0,
      });
    }
  );
  it("lets the sequence barrier consult and supersede a pre-upgrade v2 record", async () => {
    const { client, store, calls } = transportFixture();
    await store.set(
      attemptKey("test", "20123456789", "legacy"),
      JSON.stringify(legacyWsmtxcaRecord())
    );
    await store.set(
      sequenceKey("test", "20123456789", 1, 1),
      JSON.stringify({
        v: 1,
        key: "legacy",
        number: 9,
        claimedAt: "2026-09-06T12:00:00Z",
      })
    );
    // The same sale under another key waits for the old one.
    expect(
      await client.issue(detailed, {
        service: "wsmtxca",
        idempotencyKey: "same",
      })
    ).toMatchObject({
      kind: "indeterminate",
      lookup: { kind: "blocked", by: "legacy" },
    });
    expect(calls.splice(0)).toEqual(["consultarComprobante"]);
    const another: IssueInput = {
      ...invoice,
      items: [{ ...line, description: "Otro", net: 10_000, vat: 21 }],
    };
    expect(
      await client.issue(another, {
        service: "wsmtxca",
        idempotencyKey: "next",
      })
    ).toMatchObject({
      kind: "authorized",
      voucher: { number: 9 },
    });
    expect(calls).toEqual([
      "consultarComprobante",
      "consultarUltimoComprobanteAutorizado",
      "autorizarComprobante",
    ]);
  });
  it("reports a stranger on a freshly reserved WSMTXCA number as a conflict", async () => {
    const { client, soap, vouchers, calls } = transportFixture();
    soap.execute.mockImplementationOnce(async ({ body }) => {
      await Promise.resolve();
      // Somebody else took the number this call reserved: identical fiscal
      // data proves consistency, never authorship.
      vouchers.set(1, structuredClone(body.comprobanteCAERequest));
      return {
        result: {
          resultado: "R",
          arrayErrores: {
            codigoDescripcion: { codigo: 999, descripcion: "Rejected request" },
          },
        },
      };
    });
    expect(
      await client.issue(detailed, {
        service: "wsmtxca",
        idempotencyKey: "race",
        number: 9,
      })
    ).toMatchObject({ kind: "conflict", found: { number: 9 } });
    expect(soap.execute).toHaveBeenCalledTimes(2);
    expect(calls).toEqual(["consultarComprobante"]);
  });
  it("keeps missing nested WSMTXCA evidence uncertain and rejects unexpected fiscal extensions", async () => {
    const { client, calls, vouchers } = transportFixture();
    await client.issue(detailed, {
      service: "wsmtxca",
      idempotencyKey: "nested",
    });
    const raw = vouchers.get(1) as Record<string, unknown>;
    const item = (raw.arrayItems as { item: Record<string, unknown>[] })
      .item[0] as Record<string, unknown>;
    item.precioUnitario = undefined;
    expect(await client.recover("nested")).toMatchObject({
      kind: "indeterminate",
    });
    item.precioUnitario = line.unitPrice;
    raw.arrayDatosAdicionales = {
      datoAdicional: [{ t: 23, c1: "unexpected" }],
    };
    expect(await client.recover("nested")).toMatchObject({ kind: "conflict" });
    expect(calls.filter((c) => c === "autorizarComprobante")).toHaveLength(1);
  });
  it("issues full and partial notes and debit notes using WSMTXCA", async () => {
    const { client, calls } = transportFixture();
    const options = { service: "wsmtxca" as const };
    await client.issue({ ...detailed, taxes: [tax] }, options);
    const target = { salesPoint: 1, voucherType: 1, number: 9 };
    expect(
      await client.previewCreditNote(
        { for: target, all: true, date: "20260906" },
        options
      )
    ).toMatchObject({
      service: "wsmtxca",
      originals: [
        {
          number: 9,
          salesPoint: 1,
          voucherType: 1,
          totalAmount: 12_400,
          cae: "12345678901234",
        },
      ],
    });
    expect(
      await client.issueCreditNote(
        { for: target, all: true, date: "20260906" },
        options
      )
    ).toMatchObject({ kind: "authorized", voucher: { voucherType: 3 } });
    expect(
      await client.issueDebitNote(
        {
          for: target,
          items: [{ ...line, net: 10_000, vat: 21 }],
          date: "20260906",
        },
        options
      )
    ).toMatchObject({ kind: "authorized", voucher: { voucherType: 2 } });
    expect(calls.filter((c) => c === "autorizarComprobante")).toHaveLength(3);
  });
  it("mirrors an authorized WSMTXCA total within its historical line tolerance", async () => {
    const { client, calls, store, vouchers } = transportFixture();
    const options = { service: "wsmtxca" as const };
    await client.issue(detailed, options);
    const original = vouchers.get(1);
    if (!original) {
      throw new Error("fixture has no authorized WSMTXCA invoice");
    }
    original.importeTotal = 121.01;
    const note = {
      for: { salesPoint: 1, voucherType: 1, number: 9 },
      all: true as const,
      date: "20260907" as const,
    };
    expect(await client.previewCreditNote(note, options)).toMatchObject({
      request: {
        comprobanteCAERequest: {
          importeTotal: 121.01,
          arrayItems: { item: [{ importeItem: 121 }] },
        },
      },
    });
    expect(
      await client.issueCreditNote(note, {
        ...options,
        idempotencyKey: "historical-line-tolerance",
      })
    ).toMatchObject({ kind: "authorized", voucher: { voucherType: 3 } });
    const reservation = JSON.parse(
      (await store.get(
        attemptKey("test", "20123456789", "historical-line-tolerance")
      )) ?? "{}"
    ) as { sent?: Record<string, unknown> };
    expect(reservation.sent).toMatchObject({
      authorizedLines: [{ amount: 12_100, vatAmount: 2100 }],
    });
    expect(reservation.sent).not.toHaveProperty("lines");
    expect(await client.recover("historical-line-tolerance")).toMatchObject({
      kind: "authorized",
      recoveredByMatch: true,
    });
    expect(
      calls.filter((call) => call === "autorizarComprobante")
    ).toHaveLength(2);
  });
  it("encodes FCE bank details and note annulment correctly for WSMTXCA", async () => {
    const { client, vouchers } = transportFixture();
    const options = {
      service: "wsmtxca" as const,
      idempotencyKey: "fce-invoice",
    };
    const input = {
      ...detailed,
      family: "fce" as const,
      dueDate: "20260930" as const,
      fce: {
        cbu: "1234567890123456789012",
        alias: "EMISOR.ALIAS",
        transfer: "SCA" as const,
      },
    };
    const preview = client.preview(input, { service: "wsmtxca" });
    expect(preview.request.comprobanteCAERequest.arrayDatosAdicionales).toEqual(
      {
        datoAdicional: [
          { t: 21, c1: "1234567890123456789012", c2: "EMISOR.ALIAS" },
          { t: 27, c1: "SCA" },
        ],
      }
    );
    await client.issue(input, options);
    expect(await client.recover("fce-invoice")).toMatchObject({
      kind: "authorized",
      recoveredByMatch: true,
    });
    const note = {
      for: { salesPoint: 1, voucherType: 201, number: 9 },
      all: true as const,
      date: "20260906" as const,
      fce: { annulment: false },
    };
    expect(
      await client.issueCreditNote(note, {
        service: "wsmtxca",
        idempotencyKey: "fce-note",
      })
    ).toMatchObject({ kind: "authorized", voucher: { voucherType: 203 } });
    expect(vouchers.get(203)?.arrayDatosAdicionales).toEqual({
      datoAdicional: [{ t: 22, c1: "N" }],
    });
    expect(await client.recover("fce-note")).toMatchObject({
      kind: "authorized",
      recoveredByMatch: true,
    });
  });
  it.each(["services", "products_and_services"] as const)(
    "omits the due date on WSMTXCA FCE %s notes and replays them safely",
    async (concept) => {
      const { client, vouchers, calls } = transportFixture();
      await client.issue(
        {
          ...detailed,
          family: "fce",
          concept,
          service: {
            from: "20260901",
            to: "20260904",
            dueDate: "20260930",
          },
          fce: { cbu: "1234567890123456789012" },
        },
        { service: "wsmtxca", idempotencyKey: "service-fce-invoice" }
      );
      const note = {
        for: { salesPoint: 1, voucherType: 201 as const, number: 9 },
        date: "20260906" as const,
        fce: { annulment: false },
      };
      const credit = { ...note, all: true as const };
      const debit = { ...note, items: detailed.items };
      const preview = await client.previewCreditNote(credit, {
        service: "wsmtxca",
      });
      expect(preview.originals?.[0]).toMatchObject({
        paymentDueDate: "2026-09-30",
      });
      expect(preview.header).not.toHaveProperty("paymentDueDate");
      expect(preview.request.comprobanteCAERequest).toMatchObject({
        fechaServicioDesde: "2026-09-01",
        fechaServicioHasta: "2026-09-04",
        fechaVencimientoPago: undefined,
      });
      expect(
        JSON.stringify(preview.request.comprobanteCAERequest)
      ).not.toContain("fechaVencimientoPago");
      for (const kind of ["credit", "debit"] as const) {
        const options = {
          service: "wsmtxca" as const,
          idempotencyKey: `service-fce-${kind}`,
        };
        const issue = () =>
          kind === "credit"
            ? client.issueCreditNote(credit, options)
            : client.issueDebitNote(debit, options);
        expect(await issue()).toMatchObject({ kind: "authorized" });
        expect(vouchers.get(kind === "credit" ? 203 : 202)).toMatchObject({
          fechaServicioDesde: "2026-09-01",
          fechaServicioHasta: "2026-09-04",
          fechaVencimientoPago: undefined,
          arrayDatosAdicionales: { datoAdicional: [{ t: 22, c1: "N" }] },
        });
        const authorizations = calls.filter(
          (call) => call === "autorizarComprobante"
        ).length;
        expect(await client.recover(options.idempotencyKey)).toMatchObject({
          kind: "authorized",
          recoveredByMatch: true,
        });
        expect(await issue()).toMatchObject({ kind: "authorized" });
        expect(
          calls.filter((call) => call === "autorizarComprobante")
        ).toHaveLength(authorizations);
      }
    }
  );
  it("supports period-associated WSMTXCA notes and single-object SOAP arrays", async () => {
    const { client, vouchers } = transportFixture();
    const input = {
      ...detailed,
      associatedPeriod: { from: "20260801" as const, to: "20260831" as const },
    };
    expect(
      await client.issueCreditNote(input, {
        service: "wsmtxca",
        idempotencyKey: "period",
      })
    ).toMatchObject({ kind: "authorized", voucher: { voucherType: 3 } });
    const raw = vouchers.get(3) as Record<string, unknown>;
    expect(raw.periodoComprobantesAsociados).toEqual({
      fechaDesde: "2026-08-01",
      fechaHasta: "2026-08-31",
    });
    const array = raw.arrayItems as { item: unknown[] };
    raw.arrayItems = { item: array.item[0] };
    expect(await client.recover("period")).toMatchObject({
      kind: "authorized",
      recoveredByMatch: true,
    });
  });
  it("omits an unidentified receiver's document and recovers either echo", async () => {
    const { client, soap, vouchers, calls } = transportFixture();
    const input: IssueInput = {
      ...invoice,
      to: { condition: "consumidor_final" },
      items: [{ ...line, gross: 12_100, vat: 21 }],
    };
    const options = { service: "wsmtxca" as const, idempotencyKey: "cf" };
    const preview = client.preview(input, { service: "wsmtxca" });
    expect(preview.header).toMatchObject({
      documentType: 99,
      documentNumber: "0",
    });
    const request = preview.request.comprobanteCAERequest;
    expect(request.codigoTipoDocumento).toBeUndefined();
    expect(request.numeroDocumento).toBeUndefined();
    expect(await client.issue(input, options)).toMatchObject({
      kind: "authorized",
      voucher: { voucherType: 6, header: preview.header },
    });
    const sent = soap.execute.mock.calls.find(
      ([arg]) => arg.operation === "autorizarComprobante"
    )?.[0].body.comprobanteCAERequest;
    expect(sent.codigoTipoDocumento).toBeUndefined();
    expect(sent.numeroDocumento).toBeUndefined();
    expect(await client.recover("cf")).toMatchObject({
      kind: "authorized",
      recoveredByMatch: true,
      voucher: { header: preview.header },
    });
    const raw = vouchers.get(6) as Record<string, unknown>;
    raw.codigoTipoDocumento = 99;
    raw.numeroDocumento = "0";
    expect(await client.recover("cf")).toMatchObject({ kind: "authorized" });
    raw.codigoTipoDocumento = 96;
    raw.numeroDocumento = "11111111";
    expect(await client.recover("cf")).toMatchObject({ kind: "conflict" });
    expect(calls.filter((c) => c === "autorizarComprobante")).toHaveLength(1);
  });
  it("credits and debits a WSMTXCA original that carries no receiver document", async () => {
    const { client, soap } = transportFixture();
    const options = { service: "wsmtxca" as const };
    await client.issue(
      {
        ...invoice,
        to: { condition: "consumidor_final" },
        items: [{ ...line, gross: 12_100, vat: 21 }],
      },
      options
    );
    const note = await client.issueCreditNote(
      { for: { salesPoint: 1, voucherType: 6, number: 9 }, all: true },
      options
    );
    expect(note).toMatchObject({
      kind: "authorized",
      voucher: {
        voucherType: 8,
        header: { documentType: 99, documentNumber: "0" },
      },
    });
    const sent = soap.execute.mock.calls
      .filter(([arg]) => arg.operation === "autorizarComprobante")
      .at(-1)?.[0].body.comprobanteCAERequest;
    expect(sent.codigoTipoComprobante).toBe(8);
    expect(sent.codigoTipoDocumento).toBeUndefined();
    expect(
      await client.issueDebitNote(
        {
          for: { salesPoint: 1, voucherType: 6, number: 9 },
          items: [{ ...line, gross: 1210, vat: 21 }],
        },
        options
      )
    ).toMatchObject({
      kind: "authorized",
      voucher: {
        voucherType: 7,
        header: { documentType: 99, documentNumber: "0" },
      },
    });
    const debit = soap.execute.mock.calls
      .filter(([arg]) => arg.operation === "autorizarComprobante")
      .at(-1)?.[0].body.comprobanteCAERequest;
    expect(debit.codigoTipoComprobante).toBe(7);
    expect(debit.codigoTipoDocumento).toBeUndefined();
  });
  it("recovers a v2 record whose unidentified receiver was sent as 99/0", async () => {
    const { client, store, vouchers, calls } = transportFixture();
    const input: IssueInput = {
      ...invoice,
      to: { condition: "consumidor_final" },
      items: [{ ...line, gross: 12_100, vat: 21 }],
    };
    const derived = deriveWsfeInvoice(input).data;
    const key = attemptKey("test", "20123456789", "legacy-cf");
    const json = JSON.stringify({
      ...legacyWsmtxcaRecord(),
      voucherType: 6,
      sent: {
        ...derived,
        details: [{ ...line, amount: 12_100, vatCondition: 5 }],
      },
    });
    await store.set(key, json);
    const found = structuredClone(
      client.preview(input, { service: "wsmtxca" }).request
        .comprobanteCAERequest
    ) as Record<string, unknown>;
    found.numeroComprobante = 9;
    found.codigoTipoDocumento = 99;
    found.numeroDocumento = 0;
    vouchers.set(6, found);
    expect(
      await client.recover("legacy-cf", { include: { request: true } })
    ).toMatchObject({
      kind: "authorized",
      recoveredByMatch: true,
      voucher: { header: { documentType: 99, documentNumber: "0" } },
    });
    expect(calls).toEqual(["consultarComprobante"]);
    expect(await store.get(key)).toBe(json);
  });
  it("refuses class C through WSMTXCA before any call", async () => {
    const { client, calls } = transportFixture();
    const input: IssueInput = {
      ...invoice,
      issuer: "monotributo",
      items: [{ ...line, amount: 10_000 }],
    };
    expect(() => client.preview(input, { service: "wsmtxca" })).toThrowError(
      expect.objectContaining({ name: "ArcaInputError", field: "voucherType" })
    );
    await expect(
      client.issue(input, { service: "wsmtxca" })
    ).rejects.toMatchObject({ name: "ArcaInputError", field: "voucherType" });
    expect(calls).toEqual([]);
  });
  it("refuses class C before validating WSMTXCA line detail", () => {
    const { client } = transportFixture();
    const { matrixCode: _code, matrixUnits: _units, ...bare } = line;
    const input: IssueInput = {
      ...invoice,
      issuer: 6,
      items: [{ ...bare, amount: 10_000 }],
    };
    expect(() => client.preview(input, { service: "wsmtxca" })).toThrowError(
      expect.objectContaining({ field: "voucherType" })
    );
  });
  it.each([
    ["credit", "issueCreditNote", { all: true }],
    ["debit", "issueDebitNote", { items: [{ ...line, amount: 100 }] }],
  ] as const)(
    "refuses a class C %s note through WSMTXCA before looking up the original",
    async (_kind, method, rest) => {
      const { client, calls } = transportFixture();
      const note = { for: { salesPoint: 1, voucherType: 11, number: 9 } };
      const issueNote = client[method] as (
        input: unknown,
        options: { service: "wsmtxca" }
      ) => Promise<unknown>;
      await expect(
        issueNote({ ...note, ...rest }, { service: "wsmtxca" })
      ).rejects.toMatchObject({ name: "ArcaInputError", field: "voucherType" });
      expect(calls).toEqual([]);
    }
  );
  it.each([[{ codigoTipoDocumento: 99 }], [{ numeroDocumento: "0" }]])(
    "credits a WSMTXCA original that echoes part of 99/0: %j",
    async (echo) => {
      const { client, vouchers } = transportFixture();
      const options = { service: "wsmtxca" as const };
      await client.issue(
        {
          ...invoice,
          to: { condition: "consumidor_final" },
          items: [{ ...line, gross: 12_100, vat: 21 }],
        },
        options
      );
      Object.assign(vouchers.get(6) as Record<string, unknown>, echo);
      expect(
        await client.issueCreditNote(
          { for: { salesPoint: 1, voucherType: 6, number: 9 }, all: true },
          options
        )
      ).toMatchObject({
        kind: "authorized",
        voucher: { header: { documentType: 99, documentNumber: "0" } },
      });
    }
  );
  it("replays a keyed issue whether the issuer is named or given its id", async () => {
    const { client, calls } = transportFixture();
    const options = { service: "wsmtxca" as const, idempotencyKey: "same" };
    const named = await client.issue(detailed, options);
    expect(named.kind).toBe("authorized");
    expect(
      await client.issue({ ...detailed, issuer: 1 }, options)
    ).toMatchObject({
      kind: "authorized",
      voucher: { number: 9, cae: "12345678901234" },
    });
    expect(calls.filter((c) => c === "autorizarComprobante")).toHaveLength(1);
  });
  it("returns uncertainty for incomplete consultation and never reissues", async () => {
    const { client, vouchers, calls } = transportFixture();
    const options = { service: "wsmtxca" as const, idempotencyKey: "invoice" };
    await client.issue(detailed, options);
    (vouchers.get(1) as Record<string, unknown>).arrayItems = undefined;
    expect(await client.issue(detailed, options)).toMatchObject({
      kind: "indeterminate",
    });
    expect(calls.filter((c) => c === "autorizarComprobante")).toHaveLength(1);
  });
  it.each([
    ["items[0].description", { description: "  " }],
    ["items[0].quantity", { quantity: 0 }],
    ["items[0].unit", { unit: 1.5 }],
    ["items[0].unitPrice", { unitPrice: "100.0000001" }],
    ["items[0].unitPrice", { unitPrice: undefined }],
    ["items[0].code", { code: "x".repeat(51) }],
    ["items[0].matrixCode", { matrixCode: undefined, matrixUnits: undefined }],
    ["items[0].matrixCode", { matrixCode: undefined }],
    ["items[0].matrixCode", { matrixCode: " " }],
    ["items[0].matrixUnits", { matrixUnits: undefined }],
    ["items[0].matrixUnits", { matrixUnits: 0 }],
    ["items[0].matrixUnits", { matrixUnits: 1.5 }],
    ["items[0].matrixUnits", { matrixUnits: 1_000_000 }],
  ])(
    "names %s when WSMTXCA line detail is missing or invalid",
    async (field, change) => {
      const { client, calls } = transportFixture();
      await expect(
        client.issue(
          { ...invoice, items: [{ ...line, ...change, net: 10_000, vat: 21 }] },
          { service: "wsmtxca" }
        )
      ).rejects.toMatchObject({ name: "ArcaInputError", field });
      expect(calls).toEqual([]);
    }
  );
  it("refuses a reviewed amounts breakdown for WSMTXCA", async () => {
    const { client, calls } = transportFixture();
    const { items: _items, ...header } = invoice as IssueInput & {
      items?: unknown;
    };
    await expect(
      client.issue(
        {
          ...header,
          amounts: {
            net: 10_000,
            vat: 2100,
            vatRates: [{ id: 5, base: 10_000, amount: 2100 }],
          },
        } as IssueInput,
        { service: "wsmtxca" }
      )
    ).rejects.toMatchObject({ name: "ArcaInputError", field: "amounts" });
    expect(calls).toEqual([]);
  });
  it("writes v2 records for WSMTXCA and refuses an unknown version", async () => {
    const { client, store } = transportFixture();
    const read = async (key: string) =>
      JSON.parse(
        (await store.get(attemptKey("test", "20123456789", key))) ?? "{}"
      ) as { v: number; service?: string };
    await client.issue(detailed, {
      service: "wsmtxca",
      idempotencyKey: "detailed",
    });
    await client.issue(invoice, { idempotencyKey: "plain" });
    expect(await read("detailed")).toMatchObject({ v: 2, service: "wsmtxca" });
    // A plain WSFE reservation stays v1 so a rollback to 0.10 keeps replaying it.
    const plain = await read("plain");
    expect(plain.v).toBe(1);
    expect(plain.service).toBeUndefined();
    await store.set(
      attemptKey("test", "20123456789", "plain"),
      JSON.stringify({ ...plain, v: 3 })
    );
    await expect(
      client.issue(invoice, { idempotencyKey: "plain" })
    ).rejects.toMatchObject({ name: "ArcaConfigurationError" });
  });
  it("decodes WSFE extension identity from SOAP consultation", async () => {
    const { config, auth } = transportFixture();
    const soap = {
      execute: vi.fn().mockResolvedValue({
        result: {
          ResultGet: {
            CbteDesde: 9,
            PtoVta: 1,
            CbteTipo: 201,
            CbteFch: "20260906",
            Resultado: "A",
            CodAutorizacion: "123",
            FchVto: "20260916",
            CanMisMonExt: "S",
            Opcionales: { Opcional: { Id: 27, Valor: "SCA" } },
            Actividades: { Actividad: { Id: 123 } },
            PeriodoAsoc: { FchDesde: "20260801", FchHasta: "20260831" },
            CbtesAsoc: {
              CbteAsoc: { Tipo: 201, PtoVta: 1, Nro: 8, Cuit: "20123456789" },
            },
          },
        },
      }),
    };
    expect(
      await createWsfeService({ config, auth, soap }).lookupVoucher({
        salesPoint: 1,
        voucherType: 201,
        number: 9,
      })
    ).toMatchObject({
      kind: "found",
      voucher: {
        sameCurrencyForeignCancellation: "S",
        optionalFields: [{ id: "27", value: "SCA" }],
        activities: [{ id: 123 }],
        associatedPeriod: { startDate: "20260801", endDate: "20260831" },
        associatedVouchers: [{ taxId: "20123456789" }],
      },
    });
  });
});

describe("WSMTXCA foreign-currency cancellation lookup parsing", () => {
  it.each([
    ["PES", "N", undefined],
    ["PES", "S", undefined],
    ["DOL", "N", "N"],
    ["DOL", "S", "S"],
    ["DOL", "invalid", undefined],
    ["DOL", undefined, undefined],
  ] as const)(
    "parses %s with flag %s as %s",
    async (currencyId, flag, expected) => {
      const { config, auth, soap, vouchers } = transportFixture();
      vouchers.set(1, {
        numeroComprobante: 9,
        codigoMoneda: currencyId,
        cancelaEnMismaMonedaExtranjera: flag,
      });
      const lookup = await createWsmtxcaService({
        config,
        auth,
        soap,
      }).lookupVoucher({
        salesPoint: 1,
        voucherType: 1,
        voucherNumber: 9,
      });
      expect(lookup.kind).toBe("found");
      if (lookup.kind !== "found") {
        throw new Error("fixture");
      }
      const header = wsmtxcaHeader(lookup.voucher);
      expect(header.sameCurrencyForeignCancellation).toBe(expected);
      expect(header.raw.cancelaEnMismaMonedaExtranjera).toBe(flag);
    }
  );
});
