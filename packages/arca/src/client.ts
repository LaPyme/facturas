import {
  assertArcaClientConfig,
  discoverArcaClientConfig,
  normalizeArcaClientConfig,
} from "./config";
import { createArcaLogger } from "./internal/logger";
import type {
  ArcaClientConfig,
  ArcaClientOptions,
  ArcaEnvironment,
} from "./internal/types";
import { createPadronService, type PadronService } from "./services/padron";
import {
  createVouchersService,
  type VouchersService,
} from "./services/vouchers";
import { createWsfeService, type WsfeService } from "./services/wsfe";
import { createWsfexService, type WsfexService } from "./services/wsfex";
import { createWsmtxcaService, type WsmtxcaService } from "./services/wsmtxca";
import { createSoapTransport } from "./soap";
import { createWsaaAuthModule } from "./wsaa";
import { createWsaaStoreAdapter } from "./wsaa/store-adapter";

/** Immutable, credential-free operational view of an ARCA client configuration. */
export type ArcaClientConfigView = Readonly<{
  taxId: string;
  environment: ArcaEnvironment;
  timeout?: number;
  retries?: number;
  retryDelay?: number;
}>;

/** Fully wired ARCA client with access to all service modules. */
export type ArcaClient = {
  readonly config: ArcaClientConfigView;
  /** Issues an invoice from business input. Idempotent with a store and key. */
  issue: VouchersService["issue"];
  /** Derives what issue() would send for the same input, with no I/O. */
  preview: VouchersService["preview"];
  /** Issues a credit note against an authorized original or a period. */
  issueCreditNote: VouchersService["issueCreditNote"];
  /** Consults a durable reservation. Never allocates or authorizes a voucher. */
  recover: VouchersService["recover"];
  /** Issues a debit note against an authorized original or a period. */
  issueDebitNote: VouchersService["issueDebitNote"];
  /** Derives a credit note; reads the original but reserves no number. */
  previewCreditNote: VouchersService["previewCreditNote"];
  /** Derives a debit note; reads the original but reserves no number. */
  previewDebitNote: VouchersService["previewDebitNote"];
  /** Consults one authorized voucher; `null` when ARCA has no such voucher. */
  lookup: VouchersService["lookup"];
  /** The last number ARCA authorized for a sales point and type; `0` when none. */
  lastAuthorized: VouchersService["lastAuthorized"];
  wsfe: WsfeService;
  /** WSFEX, ARCA's export service: its reference tables and exchange rates. */
  wsfex: WsfexService;
  wsmtxca: WsmtxcaService;
  padron: PadronService;
};

/**
 * Creates an ARCA client from the given configuration.
 * Validates the config, wires WSAA authentication and SOAP transport,
 * and returns an object with `issue()`, `preview()`, `issueCreditNote()`,
 * `issueDebitNote()`, `previewCreditNote()`, `previewDebitNote()`, `recover()`,
 * `lookup()`, `lastAuthorized()` and the `.wsfe`, `.wsfex`, `.wsmtxca`, and
 * `.padron` service modules.
 *
 * @throws {ArcaConfigurationError} When the config is missing or invalid.
 */
export function createArcaClient(config: ArcaClientOptions = {}): ArcaClient {
  const discovered = discoverArcaClientConfig(config);
  assertArcaClientConfig(discovered);
  const normalizedConfig = normalizeArcaClientConfig(discovered);
  if (normalizedConfig.store && !normalizedConfig.wsaaSessionStore) {
    normalizedConfig.wsaaSessionStore = createWsaaStoreAdapter(
      normalizedConfig.store,
      normalizedConfig
    );
  }
  const logger = createArcaLogger(normalizedConfig.logger);

  const auth = createWsaaAuthModule({ config: normalizedConfig, logger });
  const soap = createSoapTransport({ config: normalizedConfig, logger });
  const options = { config: normalizedConfig, auth, soap };
  return assembleArcaClient(normalizedConfig, {
    wsfe: createWsfeService(options),
    wsfex: createWsfexService(options),
    wsmtxca: createWsmtxcaService(options),
    padron: createPadronService(options),
  });
}

/**
 * Puts the facade on top of the service modules. Internal: `createArcaClient()`
 * passes the ones that reach ARCA and `createFakeArca()` its own.
 */
export function assembleArcaClient(
  config: ArcaClientConfig,
  services: Pick<ArcaClient, "wsfe" | "wsfex" | "wsmtxca" | "padron">
): ArcaClient {
  const vouchers = createVouchersService(
    services.wsfe,
    config,
    services.wsmtxca,
    services.wsfex
  );
  return {
    config: Object.freeze({
      taxId: config.taxId,
      environment: config.environment,
      timeout: config.timeout,
      retries: config.retries,
      retryDelay: config.retryDelay,
    }),
    issue: vouchers.issue,
    preview: vouchers.preview,
    issueCreditNote: vouchers.issueCreditNote,
    recover: vouchers.recover,
    issueDebitNote: vouchers.issueDebitNote,
    previewCreditNote: vouchers.previewCreditNote,
    previewDebitNote: vouchers.previewDebitNote,
    lookup: vouchers.lookup,
    lastAuthorized: vouchers.lastAuthorized,
    wsfe: services.wsfe,
    wsfex: services.wsfex,
    wsmtxca: services.wsmtxca,
    padron: services.padron,
  };
}
