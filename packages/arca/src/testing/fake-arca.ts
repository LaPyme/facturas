import { type ArcaClient, assembleArcaClient } from "../client";
import { normalizeArcaClientConfig } from "../config";
import { ArcaConfigurationError, ArcaTransportError } from "../errors";
import { abortable } from "../internal/abort";
import type { PostXmlResponse, postXmlWithMetadata } from "../internal/http";
import { parseSoapBody } from "../internal/xml";
import type { ExportVoucherSummary } from "../services/issuance-wsfex";
import { createPadronService } from "../services/padron";
import { createWsfeService } from "../services/wsfe";
import type { VoucherSummary } from "../services/wsfe-identity";
import { createWsfexService } from "../services/wsfex";
import { createWsmtxcaService } from "../services/wsmtxca";
import { createSoapTransport } from "../soap";
import type { ArcaStore } from "../store/types";
import type { WsaaAuthModule } from "../wsaa";
import { createLedger, type FakeArcaIssue } from "./ledger";
import {
  createWsfeBackend,
  type FakeAuthorization,
  type FakeCaeaReport,
  wsfeFailure,
} from "./wsfe-backend";
import {
  createWsfexBackend,
  type FakeExport,
  wsfexFailure,
} from "./wsfex-backend";

export type { FakeArcaIssue } from "./ledger";

export type FakeArcaClientOptions = {
  /** The issuer's CUIT. `20123456786` when omitted. */
  taxId?: string;
  /** Share one between clients to simulate a restart or a second process. */
  store?: ArcaStore;
};

/** A request that never reached ARCA, or has not reached it yet. */
export type LostRequest = {
  /** ARCA receives it now. Its answer still goes nowhere. */
  arriveLate(): void;
};

/**
 * An ARCA in memory. Every method that sets something up applies once, to the
 * next request of its kind, in the order it was set up. Reporting a voucher
 * issued with CAEA counts as an authorization. None of them chooses what
 * `issue()` returns: the SDK works that out, as it does with the real one.
 */
export type FakeArca = {
  /** A client of this ARCA. All of them see the same vouchers. */
  createClient(options?: FakeArcaClientOptions): ArcaClient;
  /** Everything ARCA authorized, oldest first, other systems' included. */
  readonly vouchers: readonly (VoucherSummary | ExportVoucherSummary)[];
  /** What was set up and has not happened yet, by method name. */
  readonly pending: readonly string[];
  /** ARCA rejects the next authorization with this rule. */
  rejectNext(issue: FakeArcaIssue): void;
  /** The connection drops before the next authorization reaches ARCA. */
  loseNextRequest(): LostRequest;
  /** ARCA processes the next authorization, and its answer is lost. */
  loseNextResponse(): void;
  /**
   * The next authorization gets no answer until the caller's `abortSignal`
   * fires. Without a signal it times out at once. It never reaches ARCA.
   */
  hangNextRequest(): void;
  /** Another system takes the number right before the next authorization. */
  takeNextNumber(): void;
  /** ARCA refuses the ticket of the next authorization. */
  rejectNextTicket(): void;
  /**
   * The next lookup of a voucher fails. With `incomplete`, the next one that
   * finds a voucher answers without its CAE instead.
   */
  failNextLookup(options?: { incomplete?: boolean }): void;
  /** The next read of a sequence's last number fails. */
  failNextNumberRead(): void;
};

type PostOptions = Parameters<typeof postXmlWithMetadata>[0];
type Answer = PostXmlResponse | Promise<PostXmlResponse>;
/** One authorization, or one CAEA report, on its way to its service. */
type Submission = {
  signal?: AbortSignal;
  timeout?: number;
  authorize(): Answer;
  reject(issue: FakeArcaIssue): Answer;
  refuseTicket(): Answer;
  takeNumber(): void;
};
type FakeEvent = { name: string; run: (submission: Submission) => Answer };
/** One consultation of a voucher ARCA may or may not have. */
type Consultation = {
  found: boolean;
  answer(options?: { incomplete?: boolean }): PostXmlResponse;
};

const DEFAULT_TAX_ID = "20123456786";
const REFUSED_TICKET: FakeArcaIssue = {
  code: "600",
  message: "ValidacionDeToken: No valido token",
};

/**
 * Creates an in-memory ARCA for tests. It covers `issue()`, credit and debit
 * notes, `recover()`, `lookup()` and `lastAuthorized()`, for domestic vouchers
 * through WSFE and exports through WSFEX, plus the CAEA methods of
 * `client.wsfe`. It opens no connection and reads no
 * credentials. It checks numbering and nothing else, so a voucher it
 * authorizes may still be one ARCA rejects.
 */
export function createFakeArca(): FakeArca {
  const ledger = createLedger();
  const wsfe = createWsfeBackend(ledger);
  const wsfex = createWsfexBackend(ledger);
  const authorizations: FakeEvent[] = [];
  const lookups: { name: string; incomplete: boolean }[] = [];
  const numberReads: { name: string }[] = [];

  function authorize(submission: Submission): Answer {
    const event = authorizations.shift();
    return event ? event.run(submission) : submission.authorize();
  }

  function consult({ found, answer }: Consultation): PostXmlResponse {
    const [event] = lookups;
    if (!event || (event.incomplete && !found)) {
      return answer();
    }
    lookups.shift();
    if (!event.incomplete) {
      throw connectionLost();
    }
    return answer({ incomplete: true });
  }

  function readNumber(answer: () => PostXmlResponse): PostXmlResponse {
    if (numberReads.shift()) {
      throw connectionLost();
    }
    return answer();
  }

  // Async, so a lost connection rejects like the real request does.
  async function post(options: PostOptions): Promise<PostXmlResponse> {
    const { operation = "", signal, timeout } = options;
    if (signal?.aborted) {
      throw aborted(signal);
    }
    const body = parseSoapBody(options.body)[operation];
    return await (operation.startsWith("FEX")
      ? postWsfex(operation, body as WsfexRequest, { signal, timeout })
      : postWsfe(operation, body as WsfeRequest, { signal, timeout }));
  }

  function postWsfe(
    operation: string,
    body: WsfeRequest,
    call: Pick<Submission, "signal" | "timeout">
  ): Answer {
    const taxId = body?.Auth?.Cuit;
    switch (operation) {
      case "FECompUltimoAutorizado":
        return readNumber(() =>
          wsfe.lastNumber({
            taxId,
            PtoVta: body.PtoVta,
            CbteTipo: body.CbteTipo,
          })
        );
      case "FECompConsultar": {
        const { CbteNro, ...coordinates } = body.FeCompConsReq;
        const target = { taxId, ...coordinates };
        const number = Number(CbteNro);
        return consult({
          found: wsfe.has(target, number),
          answer: (options) => wsfe.lookup(target, number, options),
        });
      }
      case "FECAESolicitar": {
        const request = {
          taxId,
          header: body.FeCAEReq.FeCabReq,
          detail: body.FeCAEReq.FeDetReq.FECAEDetRequest,
        };
        return authorize({
          ...call,
          authorize: () => wsfe.authorize(request),
          reject: (issue) => wsfe.reject(request, issue),
          refuseTicket: () => wsfeFailure(operation, REFUSED_TICKET),
          takeNumber: () => wsfe.writeForeign(request),
        });
      }
      case "FECAEASolicitar":
        return wsfe.grantCaea({ taxId, ...body });
      case "FECAEAConsultar":
        return wsfe.lookupCaea({ taxId, ...body });
      case "FECAEARegInformativo": {
        const request = {
          taxId,
          header: body.FeCAEARegInfReq.FeCabReq,
          detail: body.FeCAEARegInfReq.FeDetReq.FECAEADetRequest,
        };
        return authorize({
          ...call,
          authorize: () => wsfe.reportCaea(request),
          reject: (issue) => wsfe.rejectCaea(request, issue),
          refuseTicket: () => wsfeFailure(operation, REFUSED_TICKET),
          takeNumber: () => wsfe.writeForeignCaea(request),
        });
      }
      case "FECAEASinMovimientoInformar":
        return wsfe.reportCaeaUnused({ taxId, ...body });
      case "FECAEASinMovimientoConsultar":
        return wsfe.lookupCaeaUnused({ taxId, ...body });
      default:
        throw notCovered(`WSFE ${operation}`);
    }
  }

  function postWsfex(
    operation: string,
    body: WsfexRequest,
    call: Pick<Submission, "signal" | "timeout">
  ): Answer {
    const taxId = body?.Auth?.Cuit;
    switch (operation) {
      case "FEXGetLast_ID":
        return wsfex.lastId(taxId);
      case "FEXGetLast_CMP":
        return readNumber(() =>
          wsfex.lastNumber({
            taxId,
            salesPoint: body.Auth.Pto_venta,
            voucherType: body.Auth.Cbte_Tipo,
          })
        );
      case "FEXGetPARAM_Ctz":
        return wsfex.exchangeRate(body.FchCotiz);
      case "FEXGetCMP": {
        const target = {
          taxId,
          salesPoint: body.Cmp.Punto_vta,
          voucherType: body.Cmp.Cbte_tipo,
        };
        const number = Number(body.Cmp.Cbte_nro);
        return consult({
          found: wsfex.has(target, number),
          answer: (options) => wsfex.lookup(target, number, options),
        });
      }
      case "FEXAuthorize": {
        const request = { taxId, voucher: body.Cmp };
        return authorize({
          ...call,
          authorize: () => wsfex.authorize(request),
          reject: (issue) => wsfex.reject(request, issue),
          refuseTicket: () =>
            wsfexFailure(operation, {
              code: "1000",
              message:
                "Usuario no autorizado a realizar esta operacion. ValidacionDeToken: No valido token",
            }),
          takeNumber: () => wsfex.writeForeign(request),
        });
      }
      default:
        throw notCovered(`WSFEX ${operation}`);
    }
  }

  const once = (name: string, run: FakeEvent["run"]) => {
    authorizations.push({ name, run });
  };

  return {
    createClient: (options) => createFakeClient(post, options),
    get vouchers() {
      return [...ledger.vouchers];
    },
    get pending() {
      return [...authorizations, ...lookups, ...numberReads].map(
        ({ name }) => name
      );
    },
    rejectNext(issue) {
      once("rejectNext", (submission) => submission.reject(issue));
    },
    loseNextRequest() {
      let lost: Submission | undefined;
      once("loseNextRequest", (submission) => {
        lost = submission;
        throw connectionLost();
      });
      return {
        arriveLate() {
          if (!lost) {
            throw new Error(
              "arriveLate() needs the lost request: no authorization was sent after loseNextRequest()."
            );
          }
          lost.authorize();
        },
      };
    },
    loseNextResponse() {
      once("loseNextResponse", (submission) => {
        submission.authorize();
        throw connectionLost();
      });
    },
    hangNextRequest() {
      once("hangNextRequest", ({ signal, timeout }) => {
        if (!signal) {
          throw new ArcaTransportError(
            `ARCA HTTP request timed out after ${timeout}ms`
          );
        }
        return new Promise((_, reject) => {
          signal.addEventListener("abort", () => reject(aborted(signal)), {
            once: true,
          });
        });
      });
    },
    takeNextNumber() {
      once("takeNextNumber", (submission) => {
        submission.takeNumber();
        return submission.authorize();
      });
    },
    rejectNextTicket() {
      once("rejectNextTicket", (submission) => submission.refuseTicket());
    },
    failNextLookup({ incomplete = false } = {}) {
      lookups.push({ name: "failNextLookup", incomplete });
    },
    failNextNumberRead() {
      numberReads.push({ name: "failNextNumberRead" });
    },
  };
}

/** The fields the fake reads from a WSFE request. */
type WsfeRequest = {
  Auth: { Cuit: string };
  PtoVta: string;
  CbteTipo: string;
  FeCompConsReq: { CbteNro: string; PtoVta: string; CbteTipo: string };
  FeCAEReq: {
    FeCabReq: FakeAuthorization["header"];
    FeDetReq: { FECAEDetRequest: FakeAuthorization["detail"] };
  };
  Periodo: string;
  Orden: string;
  CAEA: string;
  FeCAEARegInfReq: {
    FeCabReq: FakeCaeaReport["header"];
    FeDetReq: { FECAEADetRequest: FakeCaeaReport["detail"] };
  };
};

/** The fields the fake reads from a WSFEX request. */
type WsfexRequest = {
  Auth: { Cuit: string; Pto_venta: string; Cbte_Tipo: string };
  FchCotiz?: string;
  Cmp: FakeExport["voucher"] & { Cbte_tipo: string };
};

function createFakeClient(
  post: typeof postXmlWithMetadata,
  { taxId = DEFAULT_TAX_ID, store }: FakeArcaClientOptions = {}
): ArcaClient {
  // Always `test`: its records can never meet production ones in a store.
  const config = normalizeArcaClientConfig({
    taxId,
    environment: "test",
    certificatePem: "",
    privateKeyPem: "",
    ...(store === undefined ? {} : { store }),
  });
  const auth: WsaaAuthModule = {
    login: (_, options) =>
      abortable(
        Promise.resolve({
          token: "fake-token",
          sign: "fake-sign",
          expiresAt: "9999-12-31T23:59:59.000Z",
        }),
        options?.abortSignal
      ),
  };
  const options = { config, auth, soap: createSoapTransport({ config, post }) };
  return assembleArcaClient(config, {
    wsfe: createWsfeService(options),
    wsfex: createWsfexService(options),
    wsmtxca: uncovered("WSMTXCA", createWsmtxcaService(options)),
    padron: uncovered("Padrón", createPadronService(options)),
  });
}

/**
 * The same methods, all refusing. The refusal has to come from the service and
 * not from the connection: an authorization reports what fails while sending
 * as `indeterminate`, and the test would never see why.
 */
function uncovered<T extends object>(name: string, service: T): T {
  return Object.fromEntries(
    Object.keys(service).map((method) => [
      method,
      () => Promise.reject(notCovered(`${name} ${method}()`)),
    ])
  ) as T;
}

function notCovered(what: string): ArcaConfigurationError {
  return new ArcaConfigurationError(
    `createFakeArca() does not cover ${what}. It covers issuing and looking up vouchers through WSFE and WSFEX, and CAEA.`
  );
}

function connectionLost(): ArcaTransportError {
  return new ArcaTransportError("ARCA HTTP request failed", {
    cause: new Error("createFakeArca() dropped the connection"),
  });
}

function aborted(signal: AbortSignal): ArcaTransportError {
  return new ArcaTransportError("ARCA HTTP request was aborted", {
    cause: signal.reason,
  });
}
