export type { ArcaClient, ArcaClientConfigView } from "./client";
// biome-ignore lint/performance/noBarrelFile: package entrypoint re-exports runtime client factory
export { createArcaClient } from "./client";
export type { CreateArcaClientConfigFromEnvOptions } from "./config";
export {
  ARCA_ENV_VARIABLES,
  ARCA_ENVIRONMENTS,
  assertArcaClientConfig,
  createArcaClientConfigFromEnv,
} from "./config";
export type {
  IssuerCondition,
  IssuerConditionId,
  ReceiverCondition,
  VoucherClass,
} from "./constants";
export {
  ARCA_FINAL_CONSUMER_IDENTIFICATION_THRESHOLD_MINOR_UNITS,
  ARCA_INVOICE_CLASS_BY_ISSUER,
  ARCA_ISSUER_CONDITION_IDS,
  ARCA_RECEIVER_CONDITION_IDS,
  ARCA_WSMTXCA_GENERIC_CODES,
} from "./constants";
export type {
  ArcaAuthenticationErrorOptions,
  ArcaAuthenticationReason,
  ArcaInputErrorCode,
  ArcaInputErrorOptions,
  ArcaLockTimeoutReason,
  ArcaSafeErrorMetadata,
  VoucherDateWindow,
} from "./errors";
export {
  ArcaAuthenticationError,
  ArcaConfigurationError,
  ArcaError,
  ArcaInputError,
  ArcaInvalidSoapResponseError,
  ArcaLockTimeoutError,
  ArcaServiceError,
  ArcaSoapFaultError,
  ArcaTransportError,
  isArcaAuthenticationError,
  toArcaSafeErrorMetadata,
} from "./errors";
export type {
  ArcaAuthenticationEvidence,
  ArcaAuthorizationIndeterminateReason,
  ArcaAuthorizationOutcome,
  ArcaFiscalIssue,
  ArcaFiscalResultLevel,
  ArcaFiscalResults,
  ArcaVoucherLookupResult,
  IssuanceService,
} from "./services/fiscal-evidence";
export type {
  FceOptions,
  InvoiceFamily,
  IssuanceFields,
  Tribute,
  VoucherAmounts,
  VoucherTypeInfo,
} from "./services/issuance-fields";
export { describeVoucherType } from "./services/issuance-fields";
export type {
  ExportCreditNoteInput,
  ExportDebitNoteInput,
  ExportHeader,
  ExportIssuedVoucher,
  ExportIssueInput,
  ExportIssueOutcome,
  ExportIssueRequest,
  ExportItem,
  ExportOfGoods,
  ExportOfServices,
  ExportPreview,
  ExportReceiver,
  ExportVoucherSummary,
  ExportVoucherType,
} from "./services/issuance-wsfex";
export type {
  WsmtxcaIssueRequest,
  WsmtxcaLine,
} from "./services/issuance-wsmtxca";
export type {
  CreatePadronServiceOptions,
  PadronActivity,
  PadronAddress,
  PadronService,
  PadronTax,
  PadronTaxIdLookupResult,
  PadronTaxpayerResult,
} from "./services/padron";
export { createPadronService } from "./services/padron";
export type { ArcaQrInput, ArcaQrPayload } from "./services/qr";
export { ARCA_QR_URL, arcaQrPayload, arcaQrUrl } from "./services/qr";
export type {
  PrintedIssuerCondition,
  VoucherDocument,
  VoucherDocumentAdjustment,
  VoucherDocumentInput,
  VoucherDocumentLine,
} from "./services/voucher-document";
export {
  buildVoucherDocument,
  MONOTRIBUTO_CREDIT_LEGEND,
  PRINTED_CAE_DUE_DATE_MIN_FONT_SIZE_PT,
  PRINTED_VOUCHER_TEXT,
} from "./services/voucher-document";
export type {
  DebitNoteInput,
  NotePreview,
  PeriodNoteInput,
  PreviewOptions,
  RecoveryOptions,
  VouchersService,
} from "./services/vouchers";
export type {
  FiscalHeader,
  IssuedVoucher,
  IssueOptions,
  IssueOutcome,
  IssuePreview,
  IssueRequest,
  VoucherTotals,
} from "./services/vouchers-types";
export type {
  CreateWsfeServiceOptions,
  WsfeActivity,
  WsfeActivityType,
  WsfeAssociatedPeriod,
  WsfeAssociatedVoucher,
  WsfeAuthorizationOutcome,
  WsfeBuyer,
  WsfeCaea,
  WsfeCaeaPeriod,
  WsfeCaeaReportInput,
  WsfeCaeaReportOutcome,
  WsfeCaeaSalesPoint,
  WsfeCaeaUnused,
  WsfeCatalogEntry,
  WsfeCurrencyType,
  WsfeDateInput,
  WsfeIssueInput,
  WsfeOptionalField,
  WsfeQuotation,
  WsfeReceiverVatCondition,
  WsfeSalesPoint,
  WsfeServerStatus,
  WsfeService,
  WsfeTax,
  WsfeVatRate,
  WsfeVoucherInfo,
  WsfeVoucherInput,
  WsfeVoucherLookupResult,
} from "./services/wsfe";
export { createWsfeService } from "./services/wsfe";
export type {
  AmountItem,
  IssueAmounts,
  ItemLine,
  VatItem,
  VatRate,
} from "./services/wsfe-amounts";
export type { CreditNoteInput } from "./services/wsfe-credit-note";
export type {
  IssueCommon,
  IssueInput,
  Receiver,
  VoucherDateWindowInput,
} from "./services/wsfe-derive";
export { voucherDateWindow } from "./services/wsfe-derive";
export type {
  VoucherCoordinates,
  VoucherSummary,
  WsfeIdentityMatch,
} from "./services/wsfe-identity";
export { matchWsfeVoucherIdentity } from "./services/wsfe-identity";
export type {
  CreateWsfexServiceOptions,
  WsfexAssociatedVoucher,
  WsfexAuthorizationOutcome,
  WsfexCatalogEntry,
  WsfexCountryTaxId,
  WsfexExchangeRate,
  WsfexExportType,
  WsfexIssueInput,
  WsfexItem,
  WsfexLanguage,
  WsfexPermit,
  WsfexSalesPoint,
  WsfexService,
  WsfexVoucherInfo,
  WsfexVoucherInput,
  WsfexVoucherLookupResult,
  WsfexVoucherType,
} from "./services/wsfex";
export { createWsfexService } from "./services/wsfex";
export type {
  CreateWsmtxcaServiceOptions,
  WsmtxcaAuthorizationOutcome,
  WsmtxcaIssueInput,
  WsmtxcaLastAuthorizedVoucherResult,
  WsmtxcaSalesPoint,
  WsmtxcaSalesPointsResult,
  WsmtxcaService,
  WsmtxcaVoucherInfo,
  WsmtxcaVoucherLookupOutcome,
} from "./services/wsmtxca";
export { createWsmtxcaService } from "./services/wsmtxca";
export { createFileStore } from "./store/file";
export { createMemoryStore } from "./store/memory";
export { createPostgresStore } from "./store/postgres";
export { createRedisStore } from "./store/redis";
export type { ArcaLockOptions, ArcaStore } from "./store/types";
export type {
  ArcaAuthCredentials,
  ArcaAuthOptions,
  ArcaClientConfig,
  ArcaEnvironment,
  ArcaLoggerConfig,
  ArcaLogLevel,
  ArcaPadronServiceName,
  ArcaRepresentedTaxId,
  ArcaServiceName,
  ArcaServiceTarget,
  ArcaWsaaServiceId,
  ArcaWsaaSessionKey,
  ArcaWsaaSessionStore,
} from "./types";
export { createMemoryWsaaSessionStore } from "./wsaa/session-store";
