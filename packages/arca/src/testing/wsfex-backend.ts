import type { PostXmlResponse } from "../internal/http";
import { exportSummary } from "../services/issuance-wsfex";
import { buenosAiresDate } from "../services/wsfe-derive";
import { mapWsfexVoucherInfo } from "../services/wsfex";
import {
  entry,
  type FakeArcaIssue,
  type Ledger,
  onePesoMore,
  soapAnswer,
} from "./ledger";

type Item = Record<string, unknown>;

/** One parsed `FEXAuthorize` request. The parser leaves every value as text. */
export type FakeExport = {
  taxId: string;
  voucher: Record<string, unknown> & {
    Id: string;
    Fecha_cbte?: string;
    Cbte_Tipo: string;
    Punto_vta: string;
    Cbte_nro: string;
    Imp_total: string;
    Items: { Item: Item | Item[] };
    Cmps_asoc?: { Cmp_asoc: Item | Item[] };
  };
};

export type FakeExportSequence = {
  taxId: string;
  salesPoint: string;
  voucherType: string;
};

type StoredExport = Record<string, unknown> & {
  Id: string;
  Fecha_cbte: string;
  Cbte_tipo: string;
  Punto_vta: string;
  Cbte_nro: string;
  Cae: string;
  Fch_venc_Cae: string;
};

const NO_ERROR = { FEXErr: { ErrCode: 0, ErrMsg: "OK" } };
/** ARCA's rate changes daily. A round one makes a test's amounts readable. */
const EXCHANGE_RATE = "1000";

/**
 * The part of WSFEX that numbering and recovery rest on. A request id belongs
 * to the whole CUIT, and ARCA answers a repeated one with the voucher it stored
 * under it, whatever the request says. Only authorized vouchers use up an id,
 * and one lower than the last is as good as the next. The order of the checks
 * and the blanks in a lookup are the ones homologación gives.
 */
export function createWsfexBackend(ledger: Ledger) {
  const sequences = new Map<string, StoredExport[]>();
  const requests = new Map<string, Map<number, StoredExport>>();

  function sequence({ taxId, salesPoint, voucherType }: FakeExportSequence) {
    return entry(
      sequences,
      [taxId, Number(salesPoint), Number(voucherType)].join(":"),
      () => []
    );
  }
  const requestsOf = (taxId: string) =>
    entry(requests, taxId, () => new Map<number, StoredExport>());
  const lastId = (taxId: string) => Math.max(0, ...requestsOf(taxId).keys());

  function outOfSequence(request: FakeExport): FakeArcaIssue | undefined {
    const vouchers = sequence(sequenceOf(request));
    const next = vouchers.length + 1;
    if (Number(request.voucher.Cbte_nro) !== next) {
      return {
        code: "1535",
        message: `El numero  de comprobante ingresado  no  coincide con el  proximo nro  a autorizar(${String(next).padStart(8, "0")})`,
      };
    }
    const last = vouchers.at(-1);
    return last && dateOf(request) < last.Fecha_cbte
      ? {
          code: "1535",
          message:
            "La fecha de comprobante ingresada  debe ser mayor o  igual  a la del ultimo  comprobante autorizado",
        }
      : undefined;
  }

  function store(request: FakeExport): StoredExport {
    const { Cbte_Tipo, Items, Cmps_asoc, ...sent } = request.voucher;
    const date = dateOf(request);
    const voucher: StoredExport = {
      Cuit_pais_cliente: 0,
      Id_impositivo: "",
      Obs_comerciales: "",
      Obs: "",
      Forma_pago: "",
      Incoterms: "",
      Incoterms_Ds: 0,
      ...sent,
      Fecha_cbte: date,
      Cbte_tipo: Cbte_Tipo,
      ...(Cmps_asoc === undefined
        ? {}
        : {
            Cmps_asoc: {
              Cmp_asoc: [Cmps_asoc.Cmp_asoc]
                .flat()
                .map((original) => ({ Cbte_cuit: 0, ...original })),
            },
          }),
      Items: {
        Item: [Items.Item].flat().map((item) => ({
          Pro_codigo: "",
          Pro_qty: 0,
          Pro_precio_uni: 0,
          Pro_bonificacion: 0,
          ...item,
        })),
      },
      // An export's CAE expires on the voucher's own date.
      Fch_venc_Cae: date,
      Cae: ledger.nextCae(),
      Resultado: "A",
      Motivos_Obs: "",
    };
    sequence(sequenceOf(request)).push(voucher);
    requestsOf(request.taxId).set(Number(voucher.Id), voucher);
    ledger.record(exportSummary(mapWsfexVoucherInfo(voucher)));
    return voucher;
  }

  /** ARCA looks the id up before it checks anything else. */
  function answerStored({ taxId, voucher }: FakeExport) {
    const stored = requestsOf(taxId).get(Number(voucher.Id));
    return stored && authorized(taxId, stored, "S");
  }

  return {
    authorize(request: FakeExport): PostXmlResponse {
      const stored = answerStored(request);
      if (stored) {
        return stored;
      }
      const issue = outOfSequence(request);
      return issue
        ? wsfexFailure("FEXAuthorize", issue)
        : authorized(request.taxId, store(request), "N");
    },
    reject: (request: FakeExport, issue: FakeArcaIssue): PostXmlResponse =>
      answerStored(request) ?? wsfexFailure("FEXAuthorize", issue),
    /**
     * Another system's voucher, for a peso more, on the next number. Its id is
     * never this request's: ARCA would answer that one as a repeated request.
     */
    writeForeign(request: FakeExport): void {
      const total = onePesoMore(request.voucher.Imp_total);
      store({
        ...request,
        voucher: {
          ...request.voucher,
          Id: String(
            Math.max(lastId(request.taxId), Number(request.voucher.Id)) + 1
          ),
          Cbte_nro: String(sequence(sequenceOf(request)).length + 1),
          Imp_total: total,
          Items: {
            Item: {
              Pro_ds: "Otro sistema",
              Pro_qty: 1,
              Pro_umed: 7,
              Pro_precio_uni: total,
              Pro_total_item: total,
            },
          },
        },
      });
    },
    lastId: (taxId: string) =>
      answer("FEXGetLast_ID", { FEXResultGet: { Id: lastId(taxId) } }),
    lastNumber(target: FakeExportSequence): PostXmlResponse {
      const vouchers = sequence(target);
      return answer("FEXGetLast_CMP", {
        FEXResult_LastCMP: {
          Cbte_fecha: vouchers.at(-1)?.Fecha_cbte ?? "",
          Cbte_nro: vouchers.length,
        },
      });
    },
    has: (target: FakeExportSequence, number: number) =>
      sequence(target)[number - 1] !== undefined,
    lookup(
      target: FakeExportSequence,
      number: number,
      { incomplete = false } = {}
    ): PostXmlResponse {
      const voucher = sequence(target)[number - 1];
      if (!voucher) {
        return answer("FEXGetCMP", {
          FEXResultGet: {
            Id: 0,
            Cbte_tipo: 0,
            Punto_vta: 0,
            Cbte_nro: 0,
            Tipo_expo: 0,
            Dst_cmp: 0,
            Cuit_pais_cliente: 0,
            Moneda_ctz: 0,
            Imp_total: 0,
            Idioma_cbte: 0,
          },
          FEXErr: { ErrCode: 1020, ErrMsg: "Comprobante inexistente" },
        });
      }
      return answer("FEXGetCMP", {
        FEXResultGet: incomplete ? { ...voucher, Cae: "" } : voucher,
      });
    },
    /** `date` comes as `YYYY-MM-DD`, only here. */
    exchangeRate: (date?: string) =>
      answer("FEXGetPARAM_Ctz", {
        FEXResultGet: {
          Mon_ctz: EXCHANGE_RATE,
          Mon_fecha: date?.replaceAll("-", "") ?? buenosAiresDate(new Date()),
        },
      }),
  };
}

/** An answer that carries only `FEXErr`: a refused ticket or a broken rule. */
export function wsfexFailure(
  operation: string,
  { code, message }: FakeArcaIssue
): PostXmlResponse {
  return answer(operation, { FEXErr: { ErrCode: code, ErrMsg: message } });
}

function authorized(
  taxId: string,
  voucher: StoredExport,
  reprocessed: "S" | "N"
): PostXmlResponse {
  return answer("FEXAuthorize", {
    FEXResultAuth: {
      Id: voucher.Id,
      Cuit: taxId,
      Cbte_tipo: voucher.Cbte_tipo,
      Punto_vta: voucher.Punto_vta,
      Cbte_nro: voucher.Cbte_nro,
      Cae: voucher.Cae,
      Fch_venc_Cae: voucher.Fch_venc_Cae,
      Fch_cbte: voucher.Fecha_cbte,
      Resultado: "A",
      Reproceso: reprocessed,
      Motivos_Obs: "",
    },
  });
}

function answer(operation: string, result: Record<string, unknown>) {
  return soapAnswer("wsfex", operation, { ...NO_ERROR, ...result });
}

function sequenceOf({ taxId, voucher }: FakeExport): FakeExportSequence {
  return {
    taxId,
    salesPoint: voucher.Punto_vta,
    voucherType: voucher.Cbte_Tipo,
  };
}

function dateOf({ voucher }: FakeExport): string {
  return voucher.Fecha_cbte ?? String(buenosAiresDate(new Date()));
}
