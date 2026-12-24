import { describe, expect, it, vi } from "vitest";
import { normalizeArcaClientConfig } from "../config";
import {
  ArcaInputError,
  ArcaInvalidSoapResponseError,
  ArcaServiceError,
  ArcaTransportError,
} from "../errors";
import type { postXmlWithMetadata } from "../internal/http";
import { createSoapTransport } from "../soap";
import { soapAnswer } from "../testing/ledger";
import { createWsfeService, type WsfeVoucherInput } from "./wsfe";

const CAEA = "99992026122000";
const fortnight = { period: "2026-12", fortnight: 2 } as const;
const data: WsfeVoucherInput = {
  salesPoint: 62,
  voucherType: 6,
  concept: 1,
  documentType: 99,
  documentNumber: 0,
  receiverVatConditionId: 5,
  voucherDate: "2026-12-24",
  totalAmount: 121,
  nonTaxableAmount: 0,
  netAmount: 100,
  exemptAmount: 0,
  taxAmount: 0,
  vatAmount: 21,
  currencyId: "PES",
  vatRates: [{ id: 5, baseAmount: 100, amount: 21 }],
};
const report = {
  data,
  voucherNumber: 7,
  caea: CAEA,
  generatedAt: new Date("2026-12-24T20:30:22Z"),
};
const granted = {
  CAEA,
  Periodo: 202_612,
  Orden: 2,
  FchVigDesde: "20261216",
  FchVigHasta: "20261231",
  FchTopeInf: "20270105",
  FchProceso: "20261224101402",
};
const error = (Code: number, Msg = "Motivo") => ({
  Errors: { Err: { Code, Msg } },
});

/** Answers each request in turn, through the real transport and its XML. */
function setup(...answers: (Record<string, unknown> | Error)[]) {
  const post = vi.fn<typeof postXmlWithMetadata>(({ operation = "" }) => {
    const next = answers.shift();
    return next === undefined || next instanceof Error
      ? Promise.reject(next ?? new Error(`Unexpected ${operation}`))
      : Promise.resolve(soapAnswer("wsfe", operation, next));
  });
  const login = vi.fn().mockResolvedValue({
    token: "token",
    sign: "sign",
    expiresAt: "2099-01-01T00:00:00Z",
  });
  const config = normalizeArcaClientConfig({
    taxId: "20123456786",
    environment: "test",
    certificatePem: "",
    privateKeyPem: "",
    retries: 2,
    retryDelay: 0,
  });
  return {
    wsfe: createWsfeService({
      config,
      auth: { login },
      soap: createSoapTransport({ config, post }),
    }),
    login,
    post,
    operations: () => post.mock.calls.map(([{ operation }]) => operation),
    body: (call = 0) => post.mock.calls[call]?.[0].body ?? "",
  };
}

function answered(
  header: string | undefined,
  detail: Record<string, unknown> | undefined,
  rest: Record<string, unknown> = {}
) {
  return {
    ...(header === undefined ? {} : { FeCabResp: { Resultado: header } }),
    ...(detail === undefined
      ? {}
      : { FeDetResp: { FECAEADetResponse: detail } }),
    ...rest,
  };
}

describe("requestCaea()", () => {
  it("requests a fortnight and returns its dates", async () => {
    const { wsfe, body } = setup({ ResultGet: granted });
    expect(await wsfe.requestCaea(fortnight)).toMatchObject({
      caea: CAEA,
      period: "2026-12",
      fortnight: 2,
      validFrom: "2026-12-16",
      validTo: "2026-12-31",
      reportBy: "2027-01-05",
      processedAt: "2026-12-24",
      observations: [],
    });
    expect(body()).toContain("<Periodo>202612</Periodo><Orden>2</Orden>");
  });

  it("returns the CAEA already granted instead of failing", async () => {
    const { wsfe, operations } = setup(error(15_008), { ResultGet: granted });
    expect(await wsfe.requestCaea(fortnight)).toMatchObject({ caea: CAEA });
    expect(operations()).toEqual(["FECAEASolicitar", "FECAEAConsultar"]);
  });

  it("asks for one fresh ticket, not one per request", async () => {
    const { wsfe, login } = setup(error(15_008), { ResultGet: granted });
    await wsfe.requestCaea({ ...fortnight, forceRefresh: true });
    expect(login.mock.calls.map(([, options]) => options)).toMatchObject([
      { forceRefresh: true },
      { forceRefresh: false },
    ]);
  });

  it("keeps ARCA's refusal when the CAEA it mentions is not there", async () => {
    const { wsfe } = setup(error(15_008), error(602));
    await expect(wsfe.requestCaea(fortnight)).rejects.toMatchObject({
      serviceCode: "15008",
    });
  });

  it("throws any other refusal without consulting", async () => {
    const { wsfe, operations } = setup(error(15_006));
    const failure = await wsfe.requestCaea(fortnight).catch((e) => e);
    expect(failure).toBeInstanceOf(ArcaServiceError);
    expect(failure).toMatchObject({ serviceCode: "15006" });
    expect(operations()).toEqual(["FECAEASolicitar"]);
  });

  it("keeps the warnings that come with a granted CAEA", async () => {
    const { wsfe } = setup({
      ResultGet: {
        ...granted,
        Observaciones: { Obs: { Code: 15_014, Msg: "202611;2;62" } },
      },
    });
    const { observations } = await wsfe.requestCaea(fortnight);
    expect(observations).toMatchObject([
      {
        operation: "FECAEASolicitar",
        category: "observation",
        code: "15014",
        message: "202611;2;62",
      },
    ]);
  });

  it.each([
    ["another fortnight", { ...granted, Orden: 1 }],
    ["another month", { ...granted, Periodo: 202_611 }],
    ["no CAEA", { ...granted, CAEA: "" }],
    ["no deadline", { ...granted, FchTopeInf: "" }],
  ])("refuses an answer with %s", async (_, ResultGet) => {
    const { wsfe } = setup({ ResultGet });
    await expect(wsfe.requestCaea(fortnight)).rejects.toBeInstanceOf(
      ArcaInvalidSoapResponseError
    );
  });

  it.each(["202612", "2026-13", "2026-1", ""])(
    "refuses the period %j before calling ARCA",
    async (period) => {
      const { wsfe, login } = setup();
      const failure = await wsfe
        .requestCaea({ period, fortnight: 1 })
        .catch((e) => e);
      expect(failure).toBeInstanceOf(ArcaInputError);
      expect(failure).toMatchObject({
        code: "ARCA_INPUT_INVALID_DATE",
        field: "period",
      });
      expect(login).not.toHaveBeenCalled();
    }
  );

  it.each([0, 3, "2"])(
    "refuses the fortnight %j before calling ARCA",
    async (value) => {
      const { wsfe, login } = setup();
      await expect(
        wsfe.requestCaea({ period: "2026-12", fortnight: value as 1 })
      ).rejects.toMatchObject({
        code: "ARCA_INPUT_INVALID_VALUE",
        field: "fortnight",
      });
      expect(login).not.toHaveBeenCalled();
    }
  );
});

describe("lookupCaea()", () => {
  it("returns the CAEA, or null when none was granted", async () => {
    const { wsfe, operations } = setup(
      { ResultGet: granted },
      { ResultGet: { Periodo: 202_612, Orden: 2 }, ...error(602) }
    );
    expect(await wsfe.lookupCaea(fortnight)).toMatchObject({ caea: CAEA });
    expect(await wsfe.lookupCaea(fortnight)).toBeNull();
    expect(operations()).toEqual(["FECAEAConsultar", "FECAEAConsultar"]);
  });

  it("never reads another failure as absence", async () => {
    const both = {
      Errors: {
        Err: [
          { Code: 602, Msg: "Sin resultados" },
          { Code: 501, Msg: "Error interno de base de datos" },
        ],
      },
    };
    const { wsfe } = setup(error(501), both);
    await expect(wsfe.lookupCaea(fortnight)).rejects.toMatchObject({
      serviceCode: "501",
    });
    await expect(wsfe.lookupCaea(fortnight)).rejects.toBeInstanceOf(
      ArcaServiceError
    );
  });
});

describe("reportCaeaVoucher()", () => {
  it("sends the voucher with its CAEA and the time it was issued", async () => {
    const { wsfe, body } = setup(answered("A", { Resultado: "A", CAEA }));
    expect(await wsfe.reportCaeaVoucher(report)).toMatchObject({
      kind: "reported",
      service: "wsfe",
      operation: "FECAEARegInformativo",
      result: "A",
      resultLevel: "detail",
      caea: CAEA,
      voucherNumber: 7,
      errors: [],
    });
    const xml = body();
    expect(xml).toContain(
      "<FeCabReq><CantReg>1</CantReg><PtoVta>62</PtoVta><CbteTipo>6</CbteTipo></FeCabReq>"
    );
    expect(xml).toContain("<CbteDesde>7</CbteDesde><CbteHasta>7</CbteHasta>");
    // The WSDL puts both after every other field of the detail.
    expect(xml).toContain(
      `<CAEA>${CAEA}</CAEA><CbteFchHsGen>20261224173022</CbteFchHsGen></FECAEADetRequest>`
    );
  });

  it.each([
    ["2026-12-24T03:00:00Z", "20261224000000"],
    ["2026-12-24T02:59:59Z", "20261223235959"],
    ["2027-01-01T02:59:59.999Z", "20261231235959"],
  ])("writes %s in Argentina's time", async (instant, written) => {
    const { wsfe, body } = setup(answered("A", { Resultado: "A", CAEA }));
    await wsfe.reportCaeaVoucher({ ...report, generatedAt: new Date(instant) });
    expect(body()).toContain(`<CbteFchHsGen>${written}</CbteFchHsGen>`);
  });

  it("keeps the observations of a reported voucher", async () => {
    const { wsfe } = setup(
      answered("A", {
        Resultado: "A",
        CAEA,
        Observaciones: { Obs: { Code: 1445, Msg: "Fuera de rango" } },
      })
    );
    expect(await wsfe.reportCaeaVoucher(report)).toMatchObject({
      kind: "reported",
      observations: [
        {
          operation: "FECAEARegInformativo",
          category: "observation",
          code: "1445",
        },
      ],
    });
  });

  it("rejects by detail even though ARCA repeats the CAEA", async () => {
    const { wsfe } = setup(
      answered("R", {
        Resultado: "R",
        CAEA,
        Observaciones: { Obs: { Code: 1440, Msg: "Falta CbteFchHsGen" } },
      })
    );
    const outcome = await wsfe.reportCaeaVoucher(report);
    expect(outcome).toMatchObject({
      kind: "rejected",
      resultLevel: "detail",
      observations: [{ category: "business", code: "1440" }],
    });
    expect(outcome).not.toHaveProperty("cae");
  });

  it("rejects a number out of sequence with the request's error", async () => {
    const { wsfe } = setup(
      answered("R", { Resultado: "R", CAEA }, error(703)),
      answered("R", undefined, error(701))
    );
    expect(await wsfe.reportCaeaVoucher(report)).toMatchObject({
      kind: "rejected",
      resultLevel: "detail",
      errors: [{ category: "business", code: "703" }],
    });
    expect(await wsfe.reportCaeaVoucher(report)).toMatchObject({
      kind: "rejected",
      resultLevel: "header",
      errors: [{ code: "701" }],
    });
  });

  it.each([
    [
      "header and detail disagree",
      answered("R", { Resultado: "A", CAEA }),
      "contradictory_response",
    ],
    [
      "the CAEA is another one",
      answered("A", { Resultado: "A", CAEA: "11111111111111" }),
      "contradictory_response",
    ],
    [
      "the CAEA is missing",
      answered("A", { Resultado: "A" }),
      "incomplete_response",
    ],
    [
      "an approval carries errors",
      answered("A", { Resultado: "A", CAEA }, error(703)),
      "incomplete_response",
    ],
    [
      "ARCA has an internal failure",
      answered("R", { Resultado: "R", CAEA }, error(501)),
      "incomplete_response",
    ],
    ["there is no detail", answered("A", undefined), "incomplete_response"],
    ["the answer is empty", {}, "incomplete_response"],
  ])("stays indeterminate when %s", async (_, answer, reason) => {
    const { wsfe } = setup(answer);
    expect(await wsfe.reportCaeaVoucher(report)).toMatchObject({
      kind: "indeterminate",
      reason,
    });
  });

  it("sends once when the connection drops, whatever the retries", async () => {
    const { wsfe, post } = setup(new ArcaTransportError("Se cortó"));
    expect(await wsfe.reportCaeaVoucher(report)).toMatchObject({
      kind: "indeterminate",
      operation: "FECAEARegInformativo",
      reason: "transport_error",
    });
    expect(post).toHaveBeenCalledOnce();
    expect(post).toHaveBeenCalledWith(expect.objectContaining({ retries: 0 }));
  });

  it("tells a refused ticket apart without sending again", async () => {
    const { wsfe, post } = setup(error(600, "ValidacionDeToken: No valido"));
    expect(await wsfe.reportCaeaVoucher(report)).toMatchObject({
      kind: "indeterminate",
      reason: "authentication_rejected",
      authentication: { code: "ARCA_AUTHENTICATION_ERROR" },
    });
    expect(post).toHaveBeenCalledOnce();
  });

  it.each([new Date("nada"), "2026-12-24T17:30:22Z", undefined])(
    "refuses %j as the time it was issued",
    async (generatedAt) => {
      const { wsfe, login } = setup();
      const failure = await wsfe
        .reportCaeaVoucher({ ...report, generatedAt: generatedAt as Date })
        .catch((e) => e);
      expect(failure).toBeInstanceOf(ArcaInputError);
      expect(failure).toMatchObject({ field: "generatedAt" });
      expect(login).not.toHaveBeenCalled();
    }
  );

  it("checks the amounts before calling ARCA", async () => {
    const { wsfe, login } = setup();
    await expect(
      wsfe.reportCaeaVoucher({ ...report, data: { ...data, totalAmount: 1 } })
    ).rejects.toMatchObject({ code: "ARCA_INPUT_AMOUNT_MISMATCH" });
    expect(login).not.toHaveBeenCalled();
  });
});

describe("a malformed CAEA", () => {
  it.each(["", ` ${CAEA}`, "9999202612200"])(
    "%j is refused before calling ARCA",
    async (caea) => {
      const { wsfe, login } = setup();
      const target = { caea, salesPoint: 63 };
      for (const call of [
        () => wsfe.reportCaeaVoucher({ ...report, caea }),
        () => wsfe.reportCaeaUnused(target),
        () => wsfe.lookupCaeaUnused(target),
      ]) {
        await expect(call()).rejects.toMatchObject({
          code: "ARCA_INPUT_INVALID_VALUE",
          field: "caea",
        });
      }
      expect(login).not.toHaveBeenCalled();
    }
  );
});

describe("unused CAEA", () => {
  const target = { caea: CAEA, salesPoint: 63 };
  const reported = { CAEA, FchProceso: "20261224", PtoVta: 63 };

  it("reports it in the order of the WSDL", async () => {
    const { wsfe, body } = setup({ ...reported, Resultado: "A" });
    expect(await wsfe.reportCaeaUnused(target)).toEqual({
      ...target,
      processedAt: "2026-12-24",
      alreadyReported: false,
    });
    expect(body()).toContain(`<PtoVta>63</PtoVta><CAEA>${CAEA}</CAEA>`);
  });

  it("says when it had been reported before", async () => {
    const { wsfe } = setup({ ...reported, Resultado: "R", ...error(1209) });
    expect(await wsfe.reportCaeaUnused(target)).toEqual({
      ...target,
      alreadyReported: true,
    });
  });

  it("throws when the CAEA was used, or ARCA does not confirm", async () => {
    const { wsfe } = setup(
      { ...reported, Resultado: "R", ...error(1202) },
      { ...reported, Resultado: "R" },
      { ...reported, PtoVta: 62, Resultado: "A" }
    );
    await expect(wsfe.reportCaeaUnused(target)).rejects.toMatchObject({
      serviceCode: "1202",
    });
    for (const _ of ["unconfirmed", "another sales point"]) {
      await expect(wsfe.reportCaeaUnused(target)).rejects.toBeInstanceOf(
        ArcaInvalidSoapResponseError
      );
    }
  });

  it("consults the report, or returns null", async () => {
    const { wsfe, body } = setup(
      { ResultGet: { FECAEASinMov: reported } },
      error(10_102),
      {}
    );
    expect(await wsfe.lookupCaeaUnused(target)).toEqual({
      ...target,
      processedAt: "2026-12-24",
    });
    expect(body()).toContain(`<CAEA>${CAEA}</CAEA><PtoVta>63</PtoVta>`);
    expect(await wsfe.lookupCaeaUnused(target)).toBeNull();
    await expect(wsfe.lookupCaeaUnused(target)).rejects.toBeInstanceOf(
      ArcaInvalidSoapResponseError
    );
  });
});
