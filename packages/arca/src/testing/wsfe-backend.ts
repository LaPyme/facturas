import { getArcaServiceConfig } from "../config";
import type { PostXmlResponse } from "../internal/http";
import { buildSoapEnvelope } from "../internal/xml";
import { mapWsfeVoucherInfo } from "../services/wsfe";
import {
  toVoucherSummary,
  type VoucherSummary,
} from "../services/wsfe-identity";

/** A rejection as ARCA words it: its rule number and its text. */
export type FakeArcaIssue = { code: string; message: string };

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

export type FakeSequence = { taxId: string; PtoVta: string; CbteTipo: string };

type StoredVoucher = FakeAuthorization["detail"] & { CodAutorizacion: string };

const OUT_OF_SEQUENCE: FakeArcaIssue = {
  code: "10016",
  message:
    "El numero o fecha del comprobante no se corresponde con el proximo a autorizar. Consultar metodo FECompUltimoAutorizado.",
};
const CAE_VALID_DAYS = 10;
const DAY_MS = 86_400_000;

/**
 * The part of WSFE that numbering and recovery rest on: each sequence takes
 * only its next number, dated no earlier than its last voucher, and keeps what
 * it authorized. It checks no other ARCA rule.
 */
export function createWsfeBackend() {
  const sequences = new Map<string, StoredVoucher[]>();
  const authorized: StoredVoucher[] = [];

  function sequence({ taxId, PtoVta, CbteTipo }: FakeSequence) {
    const key = [taxId, Number(PtoVta), Number(CbteTipo)].join(":");
    const known = sequences.get(key);
    if (known) {
      return known;
    }
    const created: StoredVoucher[] = [];
    sequences.set(key, created);
    return created;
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
    const voucher: StoredVoucher = {
      // ARCA gives these back empty when the voucher isn't for services.
      FchServDesde: "",
      FchServHasta: "",
      FchVtoPago: "",
      ...detail,
      Resultado: "A",
      // A real CAE never starts like this, so a fake one is easy to spot.
      CodAutorizacion: `9999${String(authorized.length + 1).padStart(10, "0")}`,
      EmisionTipo: "CAE",
      FchVto: addDays(detail.CbteFch, CAE_VALID_DAYS),
      FchProceso: processedAt(),
      PtoVta: header.PtoVta,
      CbteTipo: header.CbteTipo,
    };
    vouchers.push(voucher);
    authorized.push(voucher);
    return voucher;
  }

  function answerAuthorization(
    { detail, header, taxId }: FakeAuthorization,
    outcome: { voucher: StoredVoucher } | { issue: FakeArcaIssue }
  ): PostXmlResponse {
    const voucher = "voucher" in outcome ? outcome.voucher : undefined;
    const result = voucher ? "A" : "R";
    const issue = "issue" in outcome ? outcome.issue : undefined;
    // ARCA reports a sequence error for the whole request and any other rule
    // on the voucher that broke it.
    const forRequest = issue?.code === OUT_OF_SEQUENCE.code;
    return answer("FECAESolicitar", {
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
        FECAEDetResponse: {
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
          CAE: voucher?.CodAutorizacion ?? "",
          CAEFchVto: voucher?.FchVto ?? "",
        },
      },
      ...(issue && forRequest
        ? { Errors: { Err: { Code: issue.code, Msg: issue.message } } }
        : {}),
    });
  }

  return {
    /** What ARCA holds, oldest first, as `lookup()` reports it. */
    vouchers: (): VoucherSummary[] =>
      authorized.map((voucher) =>
        toVoucherSummary(mapWsfeVoucherInfo(voucher))
      ),
    authorize(request: FakeAuthorization): PostXmlResponse {
      const voucher = write(request);
      return answerAuthorization(
        request,
        voucher ? { voucher } : { issue: OUT_OF_SEQUENCE }
      );
    },
    reject: (request: FakeAuthorization, issue: FakeArcaIssue) =>
      answerAuthorization(request, { issue }),
    /** Another system's voucher, for a peso more, on the next number. */
    writeForeign(request: FakeAuthorization): void {
      const { detail, header, taxId } = request;
      const number = String(sequence({ taxId, ...header }).length + 1);
      write({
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
      });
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
        return failure("FECompConsultar", {
          code: "602",
          message:
            "No existen datos en nuestros registros para los parametros ingresados.",
        });
      }
      return answer("FECompConsultar", {
        ResultGet: incomplete ? { ...voucher, CodAutorizacion: "" } : voucher,
      });
    },
  };
}

/** An answer that carries only `Errors`, such as a refused ticket. */
export function failure(
  operation: string,
  { code, message }: FakeArcaIssue
): PostXmlResponse {
  return answer(operation, { Errors: { Err: { Code: code, Msg: message } } });
}

/** ARCA's answer as XML, so the SDK reads it with the parser it always uses. */
function answer(
  operation: string,
  result: Record<string, unknown>
): PostXmlResponse {
  const { namespace, soapVersion } = getArcaServiceConfig("wsfe");
  return {
    statusCode: 200,
    contentType: "application/soap+xml; charset=utf-8",
    body: buildSoapEnvelope(soapVersion, `${operation}Response`, namespace, {
      [`${operation}Result`]: result,
    }),
  };
}

function onePesoMore(amount: string): string {
  return (Number(amount) + 1).toFixed(2);
}

/** `YYYYMMDD` plus whole days. */
function addDays(date: string, days: number): string {
  const start = Date.UTC(
    Number(date.slice(0, 4)),
    Number(date.slice(4, 6)) - 1,
    Number(date.slice(6, 8))
  );
  return compactDate(new Date(start + days * DAY_MS));
}

function processedAt(): string {
  const now = new Date();
  return `${compactDate(now)}${now.toISOString().slice(11, 19).replaceAll(":", "")}`;
}

function compactDate(date: Date): string {
  return date.toISOString().slice(0, 10).replaceAll("-", "");
}
