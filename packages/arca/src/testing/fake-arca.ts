import { type ArcaClient, assembleArcaClient } from "../client";
import { normalizeArcaClientConfig } from "../config";
import { ArcaConfigurationError, ArcaTransportError } from "../errors";
import { abortable } from "../internal/abort";
import type { PostXmlResponse, postXmlWithMetadata } from "../internal/http";
import { parseSoapBody } from "../internal/xml";
import { createPadronService } from "../services/padron";
import { createWsfeService } from "../services/wsfe";
import type { VoucherSummary } from "../services/wsfe-identity";
import { createWsfexService } from "../services/wsfex";
import { createWsmtxcaService } from "../services/wsmtxca";
import { createSoapTransport } from "../soap";
import type { ArcaStore } from "../store/types";
import type { WsaaAuthModule } from "../wsaa";
import {
  createWsfeBackend,
  type FakeArcaIssue,
  type FakeAuthorization,
  failure,
} from "./wsfe-backend";

export type { FakeArcaIssue } from "./wsfe-backend";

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
 * next request of its kind, in the order it was set up. None of them chooses
 * what `issue()` returns: the SDK works that out, as it does with the real one.
 */
export type FakeArca = {
  /** A client of this ARCA. All of them see the same vouchers. */
  createClient(options?: FakeArcaClientOptions): ArcaClient;
  /** Everything ARCA authorized, oldest first, other systems' included. */
  readonly vouchers: readonly VoucherSummary[];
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
type FakeEvent<T> = { name: string; run: (request: T) => Answer };
type Submission = FakeAuthorization & {
  signal?: AbortSignal;
  timeout?: number;
};

const DEFAULT_TAX_ID = "20123456786";
const TICKET_REFUSED: FakeArcaIssue = {
  code: "600",
  message: "ValidacionDeToken: token vencido",
};

/**
 * Creates an in-memory ARCA for tests. It covers WSFE: `issue()`, credit and
 * debit notes, `recover()`, `lookup()` and `lastAuthorized()`. It opens no
 * connection and reads no credentials. It checks numbering and nothing else,
 * so a voucher it authorizes may still be one ARCA rejects.
 */
export function createFakeArca(): FakeArca {
  const wsfe = createWsfeBackend();
  const authorizations: FakeEvent<Submission>[] = [];
  const lookups: { name: string; incomplete: boolean }[] = [];
  const numberReads: { name: string }[] = [];

  function authorize(submission: Submission): Answer {
    const event = authorizations.shift();
    return event ? event.run(submission) : wsfe.authorize(submission);
  }

  function lookup(body: WsfeRequest): PostXmlResponse {
    const { CbteNro, ...coordinates } = body.FeCompConsReq;
    const target = { taxId: body.Auth.Cuit, ...coordinates };
    const number = Number(CbteNro);
    const [event] = lookups;
    if (!event || (event.incomplete && !wsfe.has(target, number))) {
      return wsfe.lookup(target, number);
    }
    lookups.shift();
    if (!event.incomplete) {
      throw connectionLost();
    }
    return wsfe.lookup(target, number, { incomplete: true });
  }

  // Async, so a lost connection rejects like the real request does.
  async function post(options: PostOptions): Promise<PostXmlResponse> {
    const { operation = "", signal, timeout } = options;
    if (signal?.aborted) {
      throw aborted(signal);
    }
    const body = parseSoapBody(options.body)[operation] as WsfeRequest;
    switch (operation) {
      case "FECompUltimoAutorizado":
        if (numberReads.shift()) {
          throw connectionLost();
        }
        return wsfe.lastNumber({
          taxId: body.Auth.Cuit,
          PtoVta: body.PtoVta,
          CbteTipo: body.CbteTipo,
        });
      case "FECompConsultar":
        return lookup(body);
      case "FECAESolicitar":
        return await authorize({
          taxId: body.Auth.Cuit,
          header: body.FeCAEReq.FeCabReq,
          detail: body.FeCAEReq.FeDetReq.FECAEDetRequest,
          signal,
          timeout,
        });
      default:
        throw notCovered(`WSFE ${operation}`);
    }
  }

  const once = (name: string, run: FakeEvent<Submission>["run"]) => {
    authorizations.push({ name, run });
  };

  return {
    createClient: (options) => createFakeClient(post, options),
    get vouchers() {
      return wsfe.vouchers();
    },
    get pending() {
      return [...authorizations, ...lookups, ...numberReads].map(
        ({ name }) => name
      );
    },
    rejectNext(issue) {
      once("rejectNext", (request) => wsfe.reject(request, issue));
    },
    loseNextRequest() {
      let lost: Submission | undefined;
      once("loseNextRequest", (request) => {
        lost = request;
        throw connectionLost();
      });
      return {
        arriveLate() {
          if (!lost) {
            throw new Error(
              "arriveLate() needs the lost request: no authorization was sent after loseNextRequest()."
            );
          }
          wsfe.authorize(lost);
        },
      };
    },
    loseNextResponse() {
      once("loseNextResponse", (request) => {
        wsfe.authorize(request);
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
      once("takeNextNumber", (request) => {
        wsfe.writeForeign(request);
        return wsfe.authorize(request);
      });
    },
    rejectNextTicket() {
      once("rejectNextTicket", () => failure("FECAESolicitar", TICKET_REFUSED));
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
    wsfex: uncovered("WSFEX", createWsfexService(options)),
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
    `createFakeArca() does not cover ${what}. It covers issuing and looking up vouchers through WSFE.`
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
