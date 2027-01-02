import type { PostXmlResponse } from "../internal/http";
import { mapWsfeVoucherInfo } from "../services/wsfe";
import { toVoucherSummary } from "../services/wsfe-identity";
import {
  addDays,
  compactDate,
  entry,
  type FakeArcaIssue,
  type Ledger,
  onePesoMore,
  soapAnswer,
} from "./ledger";

/** One parsed `FECAESolicitar`. The parser leaves every value as text. */
export type FakeAuthorization = {
  taxId: string;
  header: { PtoVta: string; CbteTipo: string };
  detail: Record<string, unknown> & {
    CbteDesde: string;
    CbteFch: string;
    ImpTotal: string;
    ImpNeto: string;
    ImpTotConc: string;
  };
};

/** One parsed `FECAEARegInformativo`. */
export type FakeCaeaReport = FakeAuthorization & { detail: { CAEA: string } };

/** What a CAEA request or consultation asks about. */
export type FakeCaeaPeriod = { taxId: string; Periodo: string; Orden: string };

/** What a report of an unused CAEA, or its consultation, asks about. */
export type FakeCaeaUnused = { taxId: string; PtoVta: string; CAEA: string };

export type FakeSequence = { taxId: string; PtoVta: string; CbteTipo: string };

type StoredVoucher = FakeAuthorization["detail"] & {
  CodAutorizacion: string;
  FchVto: string;
};
type StoredCaea = ReturnType<typeof fakeCaea>;

const OUT_OF_SEQUENCE: FakeArcaIssue = {
  code: "10016",
  message:
    "El numero o fecha del comprobante no se corresponde con el proximo a autorizar. Consultar metodo FECompUltimoAutorizado.",
};
const CAEA_OUT_OF_SEQUENCE: FakeArcaIssue = {
  code: "703",
  message:
    "El numero de comprobante informado debe ser mayor en 1 al ultimo informado para igual punto de venta y tipo de comprobante. Consultar metodo FECompUltimoAutorizado.",
};
const CAEA_DATED_EARLIER: FakeArcaIssue = {
  code: "704",
  message:
    "La fecha del comprobante (CbteFch) debe ser mayor o igual a la fecha del último comprobante informado para igual tipo de comprobante y punto de venta.",
};
const CAEA_UNKNOWN: FakeArcaIssue = {
  code: "780",
  message:
    "Deberá corresponder a un CAEA registrado en las bases de la Administración",
};
/** ARCA reports these for the whole request, any other rule on its voucher. */
const REQUEST_CODES = new Set(
  [OUT_OF_SEQUENCE, CAEA_OUT_OF_SEQUENCE, CAEA_DATED_EARLIER].map(
    ({ code }) => code
  )
);
const NO_RESULTS: FakeArcaIssue = {
  code: "602",
  message:
    "No existen datos en nuestros registros para los parametros ingresados.",
};
const CAEA_USED: FakeArcaIssue = {
  code: "1202",
  message: "El CAEA ya fue informado como utilizado en algún comprobante.",
};
const NOT_A_CAEA: FakeArcaIssue = {
  code: "1200",
  message: "El codigo de autorizacion debe ser del tipo CAEA",
};
const CAEA_UNUSED_REPEATED: FakeArcaIssue = {
  code: "1209",
  message: "El punto de venta informado como sin movimiento ya fue notificado.",
};
const CAE_VALID_DAYS = 10;
const CAEA_REPORT_DAYS = 5;

/**
 * The part of WSFE that numbering and recovery rest on: each sequence takes
 * only its next number, dated no earlier than its last voucher, and keeps what
 * it authorized. With CAEA it also keeps which ones it granted and which sales
 * points declared them unused. It checks no other ARCA rule.
 */
export function createWsfeBackend(ledger: Ledger) {
  const sequences = new Map<string, StoredVoucher[]>();
  const caeas = new Map<string, StoredCaea>();
  const unusedCaeas = new Map<string, string>();

  function sequence({ taxId, PtoVta, CbteTipo }: FakeSequence) {
    const key = [taxId, Number(PtoVta), Number(CbteTipo)].join(":");
    return entry(sequences, key, () => []);
  }

  function write(request: FakeAuthorization): StoredVoucher | undefined {
    const { detail, header, taxId } = request;
    const vouchers = sequence({ taxId, ...header });
    const last = vouchers.at(-1);
    if (
      Number(detail.CbteDesde) !== vouchers.length + 1 ||
      (last !== undefined && detail.CbteFch < last.CbteFch)
    ) {
      return undefined;
    }
    return store(request, {
      CodAutorizacion: ledger.nextCae(),
      EmisionTipo: "CAE",
      FchVto: addDays(detail.CbteFch, CAE_VALID_DAYS),
    });
  }

  function writeCaea(request: FakeCaeaReport): FakeArcaIssue | undefined {
    const { detail, header, taxId } = request;
    const caea = caeas.get(caeaKey(taxId, detail.CAEA));
    if (!caea) {
      return CAEA_UNKNOWN;
    }
    const vouchers = sequence({ taxId, ...header });
    const last = vouchers.at(-1);
    if (Number(detail.CbteDesde) !== vouchers.length + 1) {
      return CAEA_OUT_OF_SEQUENCE;
    }
    if (last !== undefined && detail.CbteFch < last.CbteFch) {
      return CAEA_DATED_EARLIER;
    }
    store(request, {
      CodAutorizacion: caea.CAEA,
      EmisionTipo: "CAEA",
      FchVto: caea.FchVigHasta,
    });
    return undefined;
  }

  function store(
    { detail, header, taxId }: FakeAuthorization,
    authorization: {
      CodAutorizacion: string;
      EmisionTipo: "CAE" | "CAEA";
      FchVto: string;
    }
  ): StoredVoucher {
    // The consultation answers with `CodAutorizacion` and leaves these two out.
    const { CAEA: _caea, CbteFchHsGen: _generatedAt, ...consulted } = detail;
    const voucher: StoredVoucher = {
      // ARCA gives these back empty when the voucher isn't for services.
      FchServDesde: "",
      FchServHasta: "",
      FchVtoPago: "",
      ...consulted,
      Resultado: "A",
      ...authorization,
      FchProceso: processedAt(),
      PtoVta: header.PtoVta,
      CbteTipo: header.CbteTipo,
    };
    sequence({ taxId, ...header }).push(voucher);
    ledger.record(toVoucherSummary(mapWsfeVoucherInfo(voucher)));
    return voucher;
  }

  function answerAuthorization(
    request: FakeAuthorization,
    outcome: { voucher: StoredVoucher } | { issue: FakeArcaIssue }
  ): PostXmlResponse {
    const voucher = "voucher" in outcome ? outcome.voucher : undefined;
    return answerSubmission(
      { operation: "FECAESolicitar", detail: "FECAEDetResponse" },
      request,
      "issue" in outcome ? outcome.issue : undefined,
      {
        CAE: voucher?.CodAutorizacion ?? "",
        CAEFchVto: voucher?.FchVto ?? "",
      }
    );
  }

  /** ARCA repeats the CAEA in every answer, a rejection included. */
  function answerCaeaReport(
    request: FakeCaeaReport,
    issue: FakeArcaIssue | undefined
  ): PostXmlResponse {
    return answerSubmission(
      { operation: "FECAEARegInformativo", detail: "FECAEADetResponse" },
      request,
      issue,
      { CAEA: request.detail.CAEA }
    );
  }

  /** Another system's voucher, for a peso more, on the next number. */
  function foreign<T extends FakeAuthorization>(request: T): T {
    const { detail, header, taxId } = request;
    const number = String(sequence({ taxId, ...header }).length + 1);
    return {
      ...request,
      detail: {
        ...detail,
        CbteDesde: number,
        CbteHasta: number,
        ImpTotal: onePesoMore(detail.ImpTotal),
        ...(detail.Iva === undefined
          ? { ImpNeto: onePesoMore(detail.ImpNeto) }
          : { ImpTotConc: onePesoMore(detail.ImpTotConc) }),
      },
    };
  }

  /** Whether any voucher of the sales point was reported with this CAEA. */
  function isCaeaUsed({ taxId, PtoVta, CAEA }: FakeCaeaUnused): boolean {
    const salesPoint = `${taxId}:${Number(PtoVta)}:`;
    return [...sequences].some(
      ([key, vouchers]) =>
        key.startsWith(salesPoint) &&
        vouchers.some(({ CodAutorizacion }) => CodAutorizacion === CAEA)
    );
  }

  function whyNotUnused(target: FakeCaeaUnused): FakeArcaIssue | undefined {
    if (!caeas.has(caeaKey(target.taxId, target.CAEA))) {
      return NOT_A_CAEA;
    }
    if (isCaeaUsed(target)) {
      return CAEA_USED;
    }
    return unusedCaeas.has(unusedCaeaKey(target))
      ? CAEA_UNUSED_REPEATED
      : undefined;
  }

  return {
    authorize(request: FakeAuthorization): PostXmlResponse {
      const voucher = write(request);
      return answerAuthorization(
        request,
        voucher ? { voucher } : { issue: OUT_OF_SEQUENCE }
      );
    },
    reject: (request: FakeAuthorization, issue: FakeArcaIssue) =>
      answerAuthorization(request, { issue }),
    writeForeign(request: FakeAuthorization): void {
      write(foreign(request));
    },
    reportCaea: (request: FakeCaeaReport): PostXmlResponse =>
      answerCaeaReport(request, writeCaea(request)),
    rejectCaea: (request: FakeCaeaReport, issue: FakeArcaIssue) =>
      answerCaeaReport(request, issue),
    writeForeignCaea(request: FakeCaeaReport): void {
      writeCaea(foreign(request));
    },
    grantCaea({ taxId, Periodo, Orden }: FakeCaeaPeriod): PostXmlResponse {
      const operation = "FECAEASolicitar";
      const granted = fakeCaea(Periodo, Orden);
      const key = caeaKey(taxId, granted.CAEA);
      if (caeas.has(key)) {
        return answer(operation, {
          ResultGet: { Periodo: 0, Orden: 0 },
          ...errors({
            code: "15008",
            message:
              "Existe un CAEA otorgado para la CUIT solicitante con el periodo y orden informado. Consultar el metodo FECAEAConsultar.",
          }),
        });
      }
      caeas.set(key, granted);
      return answer(operation, { ResultGet: granted });
    },
    lookupCaea({ taxId, Periodo, Orden }: FakeCaeaPeriod): PostXmlResponse {
      const { CAEA } = fakeCaea(Periodo, Orden);
      const granted = caeas.get(caeaKey(taxId, CAEA));
      return answer(
        "FECAEAConsultar",
        granted
          ? { ResultGet: granted }
          : { ResultGet: { Periodo, Orden }, ...errors(NO_RESULTS) }
      );
    },
    reportCaeaUnused(target: FakeCaeaUnused): PostXmlResponse {
      const { PtoVta, CAEA } = target;
      const issue = whyNotUnused(target);
      const FchProceso = compactDate(new Date());
      if (!issue) {
        unusedCaeas.set(unusedCaeaKey(target), FchProceso);
      }
      return answer("FECAEASinMovimientoInformar", {
        CAEA,
        FchProceso,
        PtoVta,
        Resultado: issue ? "R" : "A",
        ...(issue ? errors(issue) : {}),
      });
    },
    lookupCaeaUnused(target: FakeCaeaUnused): PostXmlResponse {
      const { PtoVta, CAEA } = target;
      const FchProceso = unusedCaeas.get(unusedCaeaKey(target));
      return answer(
        "FECAEASinMovimientoConsultar",
        FchProceso === undefined
          ? errors({
              code: "10102",
              message:
                "El CAEA informado no se encuentra registrado en las bases de la Administracion como sin movimientos.",
            })
          : { ResultGet: { FECAEASinMov: { CAEA, FchProceso, PtoVta } } }
      );
    },
    lastNumber: (target: FakeSequence) =>
      answer("FECompUltimoAutorizado", {
        PtoVta: target.PtoVta,
        CbteTipo: target.CbteTipo,
        CbteNro: sequence(target).length,
      }),
    has: (target: FakeSequence, number: number) =>
      sequence(target)[number - 1] !== undefined,
    lookup(
      target: FakeSequence,
      number: number,
      { incomplete = false } = {}
    ): PostXmlResponse {
      const voucher = sequence(target)[number - 1];
      if (!voucher) {
        return wsfeFailure("FECompConsultar", NO_RESULTS);
      }
      return answer("FECompConsultar", {
        ResultGet: incomplete ? { ...voucher, CodAutorizacion: "" } : voucher,
      });
    },
  };
}

/** An answer that carries only `Errors`, such as a refused ticket. */
export function wsfeFailure(
  operation: string,
  issue: FakeArcaIssue
): PostXmlResponse {
  return answer(operation, errors(issue));
}

function errors({ code, message }: FakeArcaIssue) {
  return { Errors: { Err: { Code: code, Msg: message } } };
}

function answerSubmission(
  names: { operation: string; detail: string },
  { detail, header, taxId }: FakeAuthorization,
  issue: FakeArcaIssue | undefined,
  authorization: Record<string, string>
): PostXmlResponse {
  const result = issue ? "R" : "A";
  const forRequest = issue !== undefined && REQUEST_CODES.has(issue.code);
  return answer(names.operation, {
    FeCabResp: {
      Cuit: taxId,
      PtoVta: header.PtoVta,
      CbteTipo: header.CbteTipo,
      FchProceso: processedAt(),
      CantReg: 1,
      Resultado: result,
      Reproceso: "N",
    },
    FeDetResp: {
      [names.detail]: {
        Concepto: detail.Concepto,
        DocTipo: detail.DocTipo,
        DocNro: detail.DocNro,
        CbteDesde: detail.CbteDesde,
        CbteHasta: detail.CbteHasta,
        CbteFch: detail.CbteFch,
        Resultado: result,
        ...(issue && !forRequest
          ? {
              Observaciones: {
                Obs: { Code: issue.code, Msg: issue.message },
              },
            }
          : {}),
        ...authorization,
      },
    },
    ...(issue && forRequest ? errors(issue) : {}),
  });
}

const caeaKey = (taxId: string, caea: string) => `${taxId}:${caea}`;
const unusedCaeaKey = ({ taxId, CAEA, PtoVta }: FakeCaeaUnused) =>
  `${caeaKey(taxId, CAEA)}:${Number(PtoVta)}`;

/** Like a fake CAE, it starts with `9999`, and it names its fortnight. */
function fakeCaea(Periodo: string, Orden: string) {
  const first = Orden === "1";
  const lastOfMonth = compactDate(
    new Date(Date.UTC(Number(Periodo.slice(0, 4)), Number(Periodo.slice(4)), 0))
  );
  const FchVigHasta = first ? `${Periodo}15` : lastOfMonth;
  return {
    CAEA: `9999${Periodo}${Orden}000`,
    Periodo,
    Orden,
    FchVigDesde: `${Periodo}${first ? "01" : "16"}`,
    FchVigHasta,
    FchTopeInf: addDays(FchVigHasta, CAEA_REPORT_DAYS),
    FchProceso: processedAt(),
  };
}

function answer(operation: string, result: Record<string, unknown>) {
  return soapAnswer("wsfe", operation, result);
}

function processedAt(): string {
  const now = new Date();
  return `${compactDate(now)}${now.toISOString().slice(11, 19).replaceAll(":", "")}`;
}
