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

export type FakeSequence = { taxId: string; PtoVta: string; CbteTipo: string };

type StoredVoucher = FakeAuthorization["detail"] & { CodAutorizacion: string };

const OUT_OF_SEQUENCE: FakeArcaIssue = {
  code: "10016",
  message:
    "El numero o fecha del comprobante no se corresponde con el proximo a autorizar. Consultar metodo FECompUltimoAutorizado.",
};
const CAE_VALID_DAYS = 10;

/**
 * The part of WSFE that numbering and recovery rest on: each sequence takes
 * only its next number, dated no earlier than its last voucher, and keeps what
 * it authorized. It checks no other ARCA rule.
 */
export function createWsfeBackend(ledger: Ledger) {
  const sequences = new Map<string, StoredVoucher[]>();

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
    const voucher: StoredVoucher = {
      // ARCA gives these back empty when the voucher isn't for services.
      FchServDesde: "",
      FchServHasta: "",
      FchVtoPago: "",
      ...detail,
      Resultado: "A",
      CodAutorizacion: ledger.nextCae(),
      EmisionTipo: "CAE",
      FchVto: addDays(detail.CbteFch, CAE_VALID_DAYS),
      FchProceso: processedAt(),
      PtoVta: header.PtoVta,
      CbteTipo: header.CbteTipo,
    };
    vouchers.push(voucher);
    ledger.record(toVoucherSummary(mapWsfeVoucherInfo(voucher)));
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
        return wsfeFailure("FECompConsultar", {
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
export function wsfeFailure(
  operation: string,
  { code, message }: FakeArcaIssue
): PostXmlResponse {
  return answer(operation, { Errors: { Err: { Code: code, Msg: message } } });
}

function answer(operation: string, result: Record<string, unknown>) {
  return soapAnswer("wsfe", operation, result);
}

function processedAt(): string {
  const now = new Date();
  return `${compactDate(now)}${now.toISOString().slice(11, 19).replaceAll(":", "")}`;
}
