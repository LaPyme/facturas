import {
  ArcaInputError,
  ArcaInvalidSoapResponseError,
  ArcaServiceError,
  ArcaSoapFaultError,
  ArcaTransportError,
} from "../errors";
import {
  classifyArcaAuthenticationError,
  classifyArcaAuthenticationIssues,
  createArcaAuthenticationEvidence,
  executeWithAuthenticationRecovery,
} from "../internal/authentication";
import { toBuenosAiresTimestamp, toIsoDate } from "../internal/dates";
import {
  isWithinArcaTolerance,
  normalizeArcaAmountToMinorUnits,
  serializeArcaAmount,
  serializeArcaExchangeRate,
  serializeArcaPercentage,
} from "../internal/decimal";
import {
  parseOptionalResponseInteger,
  parseResponseInteger,
} from "../internal/response-integer";
import type { ArcaClientConfig, ArcaRepresentedTaxId } from "../internal/types";
import { parseLastAuthorizedNumber } from "../internal/voucher-number";
import type { SoapTransport } from "../soap";
import type { WsaaAuthModule } from "../wsaa";
import type {
  ArcaAuthorizationIndeterminateReason,
  ArcaAuthorizationOutcome,
  ArcaFiscalIssue,
  ArcaFiscalResultLevel,
  ArcaVoucherLookupResult,
} from "./fiscal-evidence";

/** Accepted public date inputs for WSFE request fields. */
export type WsfeDateInput =
  | `${number}${number}${number}${number}-${number}${number}-${number}${number}`
  | `${number}${number}${number}${number}${number}${number}${number}${number}`;

/** An associated voucher referenced by a WSFE invoice request. */
export type WsfeAssociatedVoucher = {
  type: number;
  salesPoint: number;
  number: number;
  taxId?: string;
  voucherDate?: WsfeDateInput;
};

/** An associated period used by WSFE credit/debit notes without associated vouchers. */
export type WsfeAssociatedPeriod = {
  startDate: WsfeDateInput;
  endDate: WsfeDateInput;
};

/** A tax (tributo) item in a WSFE invoice request. */
export type WsfeTax = {
  id: number;
  description?: string;
  baseAmount: number;
  rate: number;
  amount: number;
};

/** A VAT rate (alícuota IVA) item in a WSFE invoice request. */
export type WsfeVatRate = {
  id: number;
  baseAmount: number;
  amount: number;
};

/** An optional field (campo opcional) in a WSFE invoice request. */
export type WsfeOptionalField = {
  id: string;
  value: string;
};

/** A buyer (comprador) in a WSFE invoice request. */
export type WsfeBuyer = {
  documentType: number;
  documentNumber: number;
  percentage: number;
};

/** An activity associated with a WSFE invoice request. */
export type WsfeActivity = {
  id: number;
};

/** Input data for authorizing a WSFE voucher. */
export type WsfeVoucherInput = {
  salesPoint: number;
  voucherType: number;
  concept: number;
  documentType: number;
  documentNumber: number;
  receiverVatConditionId: number;
  voucherDate: WsfeDateInput;
  totalAmount: number;
  nonTaxableAmount: number;
  netAmount: number;
  exemptAmount: number;
  taxAmount: number;
  vatAmount: number;
  currencyId: string;
  exchangeRate?: number | string;
  sameCurrencyForeignCancellation?: "S" | "N";
  serviceStartDate?: WsfeDateInput;
  serviceEndDate?: WsfeDateInput;
  paymentDueDate?: WsfeDateInput;
  associatedVouchers?: WsfeAssociatedVoucher[];
  associatedPeriod?: WsfeAssociatedPeriod;
  taxes?: WsfeTax[];
  vatRates?: WsfeVatRate[];
  optionalFields?: WsfeOptionalField[];
  buyers?: WsfeBuyer[];
  activities?: WsfeActivity[];
};

/** Input for {@link WsfeService.issue}: one voucher with an explicit number. */
export type WsfeIssueInput = {
  representedTaxId?: number | string;
  data: WsfeVoucherInput;
  voucherNumber: number;
  forceRefresh?: boolean;
  /** Aborts login, submission and consultation with the caller's deadline. */
  abortSignal?: AbortSignal;
};

/** Structured evidence from one exact WSFE authorization attempt. */
export type WsfeAuthorizationOutcome = ArcaAuthorizationOutcome<"wsfe">;

/**
 * A point-of-sale entry returned by {@link WsfeService.getSalesPoints}, in the
 * same shape as a WSMTXCA one. `deletedAt` is `YYYY-MM-DD` and absent while the
 * point is active.
 */
export type WsfeSalesPoint = {
  number: number;
  emissionType?: string;
  blocked: boolean;
  deletedAt?: string;
};

/** Voucher details returned by {@link WsfeService.lookupVoucher}. */
export type WsfeVoucherInfo = {
  voucherNumber: number;
  voucherDate?: string;
  salesPoint?: number;
  voucherType?: number;
  concept?: number;
  documentType?: number;
  documentNumber?: string;
  receiverVatConditionId?: number;
  totalAmount?: number;
  nonTaxableAmount?: number;
  netAmount?: number;
  exemptAmount?: number;
  taxAmount?: number;
  vatAmount?: number;
  currencyId?: string;
  exchangeRate?: number;
  result?: string;
  cae?: string;
  caeExpiry?: string;
  vatRates?: WsfeVatRate[];
  serviceStartDate?: string;
  serviceEndDate?: string;
  paymentDueDate?: string;
  taxes?: WsfeTax[];
  associatedVouchers?: WsfeAssociatedVoucher[];
  associatedPeriod?: WsfeAssociatedPeriod;
  optionalFields?: WsfeOptionalField[];
  buyers?: WsfeBuyer[];
  activities?: WsfeActivity[];
  sameCurrencyForeignCancellation?: "S" | "N";
  raw: Record<string, unknown>;
};

/** Typed exact-voucher consultation result for WSFE. */
export type WsfeVoucherLookupResult = ArcaVoucherLookupResult<
  WsfeVoucherInfo,
  "wsfe"
>;

export type WsfeCatalogEntry = {
  id: number;
  description: string;
};

export type WsfeActivityType = WsfeCatalogEntry & {
  order: number;
};

export type WsfeReceiverVatCondition = WsfeCatalogEntry & {
  voucherClass: string;
};

export type WsfeCurrencyType = {
  id: string;
  description: string;
  validFrom: string;
  validTo: string;
};

export type WsfeServerStatus = {
  appServer: string;
  dbServer: string;
  authServer: string;
};

export type WsfeQuotation = {
  currencyId: string;
  rate: number;
  date: string;
};

/** The month and half-month one CAEA covers. */
export type WsfeCaeaPeriod = {
  /** `YYYY-MM`. */
  period: string;
  /** `1` runs from the 1st to the 15th and `2` from the 16th to month end. */
  fortnight: 1 | 2;
};

/** A CAEA granted by ARCA. Every date is `YYYY-MM-DD`. */
export type WsfeCaea = WsfeCaeaPeriod & {
  caea: string;
  validFrom: string;
  validTo: string;
  /** Last day to report the vouchers issued with it. */
  reportBy: string;
  processedAt?: string;
  /** Warnings ARCA attaches to a granted CAEA, such as overdue reports. */
  observations: ArcaFiscalIssue[];
  raw: Record<string, unknown>;
};

/** Input for {@link WsfeService.reportCaeaVoucher}: one voucher already issued. */
export type WsfeCaeaReportInput = WsfeIssueInput & {
  caea: string;
  /** The moment the voucher was issued, not the moment it is reported. */
  generatedAt: Date;
};

/** Structured evidence from one attempt to report a voucher issued with CAEA. */
export type WsfeCaeaReportOutcome =
  | (Omit<
      Extract<WsfeAuthorizationOutcome, { kind: "authorized" }>,
      "kind" | "result" | "cae" | "caeExpiry"
    > & { kind: "reported"; result: "A"; caea: string })
  | Exclude<WsfeAuthorizationOutcome, { kind: "authorized" }>;

/** A CAEA and one of the sales points that could have used it. */
export type WsfeCaeaSalesPoint = {
  caea: string;
  salesPoint: number;
};

/** A CAEA reported as unused by one sales point. */
export type WsfeCaeaUnused = WsfeCaeaSalesPoint & {
  /** `YYYY-MM-DD`. */
  processedAt?: string;
};

/** WSFE electronic invoicing service. */
export type WsfeService = {
  /**
   * Issues one exact voucher: a single FECAESolicitar for the caller-owned
   * `voucherNumber`, without transport retries, returning structured evidence
   * (`authorized`, `rejected` or `indeterminate`) instead of throwing.
   */
  issue(input: WsfeIssueInput): Promise<WsfeAuthorizationOutcome>;
  /** Returns the next available voucher number for the given sales point and type. */
  getNextVoucherNumber(input: {
    representedTaxId?: number | string;
    salesPoint: number;
    voucherType: number;
    forceRefresh?: boolean;
    abortSignal?: AbortSignal;
  }): Promise<number>;
  /** Lists all configured points of sale for the taxpayer. */
  getSalesPoints(input?: {
    representedTaxId?: number | string;
    forceRefresh?: boolean;
  }): Promise<WsfeSalesPoint[]>;
  /** Lists voucher types accepted by WSFE. */
  getVoucherTypes(input?: {
    representedTaxId?: number | string;
    forceRefresh?: boolean;
  }): Promise<WsfeCatalogEntry[]>;
  /** Lists document types accepted by WSFE. */
  getDocumentTypes(input?: {
    representedTaxId?: number | string;
    forceRefresh?: boolean;
  }): Promise<WsfeCatalogEntry[]>;
  /** Lists concept types accepted by WSFE. */
  getConceptTypes(input?: {
    representedTaxId?: number | string;
    forceRefresh?: boolean;
  }): Promise<WsfeCatalogEntry[]>;
  /** Lists live ARCA currency identifiers such as PES and DOL, not ISO codes. */
  getCurrencyTypes(input?: {
    representedTaxId?: number | string;
    forceRefresh?: boolean;
  }): Promise<WsfeCurrencyType[]>;
  /** Lists VAT rates accepted by WSFE. */
  getVatRates(input?: {
    representedTaxId?: number | string;
    forceRefresh?: boolean;
  }): Promise<WsfeCatalogEntry[]>;
  /** Lists tax types accepted by WSFE. */
  getTaxTypes(input?: {
    representedTaxId?: number | string;
    forceRefresh?: boolean;
  }): Promise<WsfeCatalogEntry[]>;
  /** Lists optional field types accepted by WSFE. */
  getOptionalTypes(input?: {
    representedTaxId?: number | string;
    forceRefresh?: boolean;
  }): Promise<WsfeCatalogEntry[]>;
  /** Lists activities enabled for the taxpayer. */
  getActivities(input?: {
    representedTaxId?: number | string;
    forceRefresh?: boolean;
  }): Promise<WsfeActivityType[]>;
  /** Lists receiver VAT condition values accepted by WSFE. */
  getReceiverVatConditions(input?: {
    representedTaxId?: number | string;
    voucherClass?: string;
    forceRefresh?: boolean;
  }): Promise<WsfeReceiverVatCondition[]>;
  /** Reports WSFE backend status without requiring taxpayer authorization. */
  getServerStatus(): Promise<WsfeServerStatus>;
  /** Returns the exchange rate for a given currency. */
  getQuotation(input: {
    currencyId: string;
    representedTaxId?: number | string;
    forceRefresh?: boolean;
  }): Promise<WsfeQuotation>;
  /** Consults one exact voucher and normalizes WSFE error 602 to `not_found`. */
  lookupVoucher(input: {
    representedTaxId?: number | string;
    number: number;
    salesPoint: number;
    voucherType: number;
    forceRefresh?: boolean;
    abortSignal?: AbortSignal;
  }): Promise<WsfeVoucherLookupResult>;
  /**
   * Requests the CAEA of one fortnight, from five days before it starts. ARCA
   * grants a single one, so asking again returns the CAEA already granted.
   */
  requestCaea(
    input: WsfeCaeaPeriod & {
      representedTaxId?: number | string;
      forceRefresh?: boolean;
      abortSignal?: AbortSignal;
    }
  ): Promise<WsfeCaea>;
  /** Consults the CAEA of one fortnight, or `null` when none was granted. */
  lookupCaea(
    input: WsfeCaeaPeriod & {
      representedTaxId?: number | string;
      forceRefresh?: boolean;
      abortSignal?: AbortSignal;
    }
  ): Promise<WsfeCaea | null>;
  /**
   * Reports one voucher already issued with CAEA: a single
   * FECAEARegInformativo, without transport retries, returning structured
   * evidence (`reported`, `rejected` or `indeterminate`) instead of throwing.
   */
  reportCaeaVoucher(input: WsfeCaeaReportInput): Promise<WsfeCaeaReportOutcome>;
  /**
   * Reports that a sales point issued nothing with a CAEA. `alreadyReported`
   * is true when ARCA answers that it had been notified before.
   */
  reportCaeaUnused(
    input: WsfeCaeaSalesPoint & {
      representedTaxId?: number | string;
      forceRefresh?: boolean;
      abortSignal?: AbortSignal;
    }
  ): Promise<WsfeCaeaUnused & { alreadyReported: boolean }>;
  /** Consults that report, or `null` when ARCA has none. */
  lookupCaeaUnused(
    input: WsfeCaeaSalesPoint & {
      representedTaxId?: number | string;
      forceRefresh?: boolean;
      abortSignal?: AbortSignal;
    }
  ): Promise<WsfeCaeaUnused | null>;
};

export type CreateWsfeServiceOptions = {
  config: ArcaClientConfig;
  auth: WsaaAuthModule;
  soap: SoapTransport;
};

type NormalizedWsfeAssociatedVoucher = Omit<
  WsfeAssociatedVoucher,
  "voucherDate"
> & {
  voucherDate?: string;
};

type NormalizedWsfeAssociatedPeriod = {
  startDate: string;
  endDate: string;
};

type NormalizedWsfeTax = Omit<WsfeTax, "baseAmount" | "rate" | "amount"> & {
  baseAmount: string;
  rate: string;
  amount: string;
};

type NormalizedWsfeVatRate = Omit<WsfeVatRate, "baseAmount" | "amount"> & {
  baseAmount: string;
  amount: string;
};

type NormalizedWsfeVoucherInput = Omit<
  WsfeVoucherInput,
  | "voucherDate"
  | "serviceStartDate"
  | "serviceEndDate"
  | "paymentDueDate"
  | "associatedVouchers"
  | "associatedPeriod"
  | "totalAmount"
  | "nonTaxableAmount"
  | "netAmount"
  | "exemptAmount"
  | "taxAmount"
  | "vatAmount"
  | "exchangeRate"
  | "taxes"
  | "vatRates"
> & {
  voucherDate: string;
  totalAmount: string;
  nonTaxableAmount: string;
  netAmount: string;
  exemptAmount: string;
  taxAmount: string;
  vatAmount: string;
  exchangeRate?: string;
  serviceStartDate?: string;
  serviceEndDate?: string;
  paymentDueDate?: string;
  associatedVouchers?: NormalizedWsfeAssociatedVoucher[];
  associatedPeriod?: NormalizedWsfeAssociatedPeriod;
  taxes?: NormalizedWsfeTax[];
  vatRates?: NormalizedWsfeVatRate[];
};

/** Creates a WSFE service instance wired with authentication and SOAP transport. */
export function createWsfeService(
  options: CreateWsfeServiceOptions
): WsfeService {
  async function executeWsfeAuthenticatedRawOperation(
    operation: string,
    input: {
      representedTaxId?: ArcaRepresentedTaxId;
      forceRefresh?: boolean;
      abortSignal?: AbortSignal;
    },
    body: Record<string, unknown> = {},
    retries?: number
  ) {
    const auth = await options.auth.login("wsfe", {
      representedTaxId: input.representedTaxId,
      forceRefresh: input.forceRefresh,
      abortSignal: input.abortSignal,
    });
    const response = await options.soap.execute<
      Record<string, unknown>,
      Record<string, unknown>
    >({
      service: "wsfe",
      operation,
      ...(retries === undefined ? {} : { retries }),
      signal: input.abortSignal,
      body: {
        Auth: createWsfeAuth(
          input.representedTaxId ?? options.config.taxId,
          auth.token,
          auth.sign
        ),
        ...body,
      },
    });

    return unwrapWsfeOperationEnvelope(operation, response.result);
  }

  function executeWsfeAuthenticatedOperation(
    operation: string,
    input: {
      representedTaxId?: ArcaRepresentedTaxId;
      forceRefresh?: boolean;
      abortSignal?: AbortSignal;
    },
    body: Record<string, unknown> = {}
  ) {
    return executeWithAuthenticationRecovery({
      service: "wsfe",
      operation,
      forceRefresh: input.forceRefresh,
      async execute(forceRefresh) {
        const result = await executeWsfeAuthenticatedRawOperation(
          operation,
          {
            representedTaxId: input.representedTaxId,
            forceRefresh,
            abortSignal: input.abortSignal,
          },
          body
        );
        throwForWsfeOperationErrors(operation, result);
        return result;
      },
    });
  }

  async function executeWsfeOperation(
    operation: string,
    body: Record<string, unknown> = {}
  ) {
    const response = await options.soap.execute<
      Record<string, unknown>,
      Record<string, unknown>
    >({
      service: "wsfe",
      operation,
      body,
    });

    const result = unwrapWsfeOperationEnvelope(operation, response.result);
    throwForWsfeOperationErrors(operation, result);
    return result;
  }

  async function getNextVoucherNumber({
    representedTaxId,
    salesPoint,
    voucherType,
    forceRefresh,
    abortSignal,
  }: {
    representedTaxId?: number | string;
    salesPoint: number;
    voucherType: number;
    forceRefresh?: boolean;
    abortSignal?: AbortSignal;
  }) {
    const result = await executeWsfeAuthenticatedOperation(
      "FECompUltimoAutorizado",
      {
        representedTaxId,
        forceRefresh,
        abortSignal,
      },
      {
        PtoVta: salesPoint,
        CbteTipo: voucherType,
      }
    );
    return (
      parseLastAuthorizedNumber(result.CbteNro, {
        service: "wsfe",
        operation: "FECompUltimoAutorizado",
      }) + 1
    );
  }

  async function getWsfeCatalog(
    operation: string,
    resultKey: string,
    input: {
      representedTaxId?: ArcaRepresentedTaxId;
      forceRefresh?: boolean;
    }
  ): Promise<WsfeCatalogEntry[]> {
    const result = await executeWsfeAuthenticatedOperation(operation, {
      representedTaxId: input.representedTaxId,
      forceRefresh: input.forceRefresh,
    });
    return getWsfeNumericResultEntries(result, resultKey).map((entry) =>
      mapWsfeCatalogEntry(entry, operation)
    );
  }

  function issue({
    representedTaxId,
    data,
    voucherNumber,
    forceRefresh,
    abortSignal,
  }: WsfeIssueInput): Promise<WsfeAuthorizationOutcome> {
    const normalizedInput = normalizeWsfeVoucherInput(data);
    return executeWsfeAuthorization({
      representedTaxId,
      data: normalizedInput,
      voucherNumber,
      forceRefresh,
      abortSignal,
    }).then(({ outcome }) => outcome);
  }

  async function executeWsfeAuthorization({
    representedTaxId,
    data: normalizedInput,
    voucherNumber,
    forceRefresh,
    abortSignal,
  }: {
    representedTaxId?: number | string;
    data: NormalizedWsfeVoucherInput;
    voucherNumber: number;
    forceRefresh?: boolean;
    abortSignal?: AbortSignal;
  }): Promise<{
    outcome: WsfeAuthorizationOutcome;
    error?: unknown;
  }> {
    const requestData = mapWsfeVoucherInput(normalizedInput, voucherNumber);

    try {
      const result = await executeWsfeAuthenticatedRawOperation(
        "FECAESolicitar",
        { representedTaxId, forceRefresh, abortSignal },
        {
          FeCAEReq: {
            FeCabReq: {
              CantReg: 1,
              PtoVta: normalizedInput.salesPoint,
              CbteTipo: normalizedInput.voucherType,
            },
            FeDetReq: {
              FECAEDetRequest: requestData,
            },
          },
        },
        0
      );

      return {
        outcome: classifyWsfeAuthorization(result, voucherNumber),
      };
    } catch (error) {
      return {
        outcome: createWsfeIndeterminateOutcome(error, "FECAESolicitar"),
        error,
      };
    }
  }

  function lookupVoucher({
    representedTaxId,
    number,
    salesPoint,
    voucherType,
    forceRefresh,
    abortSignal,
  }: {
    representedTaxId?: number | string;
    number: number;
    salesPoint: number;
    voucherType: number;
    forceRefresh?: boolean;
    abortSignal?: AbortSignal;
  }): Promise<WsfeVoucherLookupResult> {
    return executeWithAuthenticationRecovery({
      service: "wsfe",
      operation: "FECompConsultar",
      forceRefresh,
      execute: (attemptForceRefresh) =>
        lookupVoucherOnce({
          representedTaxId,
          number,
          salesPoint,
          voucherType,
          forceRefresh: attemptForceRefresh,
          abortSignal,
        }),
    });
  }

  async function lookupVoucherOnce({
    representedTaxId,
    number,
    salesPoint,
    voucherType,
    forceRefresh,
    abortSignal,
  }: {
    representedTaxId?: number | string;
    number: number;
    salesPoint: number;
    voucherType: number;
    forceRefresh?: boolean;
    abortSignal?: AbortSignal;
  }): Promise<WsfeVoucherLookupResult> {
    const operation = "FECompConsultar";
    const result = await executeWsfeAuthenticatedRawOperation(
      operation,
      { representedTaxId, forceRefresh, abortSignal },
      {
        FeCompConsReq: {
          CbteNro: number,
          PtoVta: salesPoint,
          CbteTipo: voucherType,
        },
      }
    );
    const errors = extractWsfeGlobalIssues(result, operation);

    if (errors.length > 0 && errors.every((issue) => issue.code === "602")) {
      return {
        kind: "not_found",
        service: "wsfe",
        operation,
        errors,
        observations: [],
        raw: result,
      };
    }

    if (errors.length > 0) {
      throw createWsfeServiceError(operation, errors);
    }

    const raw = toWsfeRecord(result.ResultGet);
    if (!raw) {
      throw new ArcaServiceError("WSFE did not return the consulted voucher", {
        service: "wsfe",
        operation,
      });
    }

    return {
      kind: "found",
      service: "wsfe",
      operation,
      voucher: mapWsfeVoucherInfo(raw),
      observations: [],
      raw: result,
    };
  }

  async function requestCaea({
    period,
    fortnight,
    ...call
  }: Parameters<WsfeService["requestCaea"]>[0]): Promise<WsfeCaea> {
    const operation = "FECAEASolicitar";
    const target = { period, fortnight };
    const body = mapWsfeCaeaPeriod(target);
    try {
      return mapWsfeCaea(
        operation,
        target,
        body,
        await executeWsfeAuthenticatedOperation(operation, call, body)
      );
    } catch (error) {
      if (!hasWsfeServiceCode(error, WSFE_CAEA_ALREADY_GRANTED)) {
        throw error;
      }
      // The request above already renewed the ticket if the caller asked to.
      const granted = await lookupCaea({
        ...target,
        ...call,
        forceRefresh: false,
      });
      if (granted === null) {
        throw error;
      }
      return granted;
    }
  }

  async function lookupCaea({
    period,
    fortnight,
    ...call
  }: Parameters<WsfeService["lookupCaea"]>[0]): Promise<WsfeCaea | null> {
    const operation = "FECAEAConsultar";
    const target = { period, fortnight };
    const body = mapWsfeCaeaPeriod(target);
    try {
      return mapWsfeCaea(
        operation,
        target,
        body,
        await executeWsfeAuthenticatedOperation(operation, call, body)
      );
    } catch (error) {
      if (hasWsfeServiceCode(error, WSFE_NO_RESULTS)) {
        return null;
      }
      throw error;
    }
  }

  async function reportCaeaVoucher({
    data,
    voucherNumber,
    caea,
    generatedAt,
    ...call
  }: WsfeCaeaReportInput): Promise<WsfeCaeaReportOutcome> {
    const operation = "FECAEARegInformativo";
    const normalizedInput = normalizeWsfeVoucherInput(data);
    const requestData = {
      ...mapWsfeVoucherInput(normalizedInput, voucherNumber),
      CAEA: caea,
      CbteFchHsGen: normalizeWsfeGeneratedAt(generatedAt),
    };
    assertWsfeCaea(caea);

    try {
      const result = await executeWsfeAuthenticatedRawOperation(
        operation,
        call,
        {
          FeCAEARegInfReq: {
            FeCabReq: {
              CantReg: 1,
              PtoVta: normalizedInput.salesPoint,
              CbteTipo: normalizedInput.voucherType,
            },
            FeDetReq: {
              FECAEADetRequest: requestData,
            },
          },
        },
        0
      );
      return classifyWsfeCaeaReport(result, voucherNumber, caea);
    } catch (error) {
      return createWsfeIndeterminateOutcome(error, operation);
    }
  }

  async function reportCaeaUnused({
    caea,
    salesPoint,
    ...call
  }: Parameters<WsfeService["reportCaeaUnused"]>[0]) {
    const operation = "FECAEASinMovimientoInformar";
    assertWsfeCaea(caea);
    try {
      const result = await executeWsfeAuthenticatedOperation(operation, call, {
        PtoVta: salesPoint,
        CAEA: caea,
      });
      if (normalizeWsfeResult(result.Resultado) !== "A") {
        throw new ArcaInvalidSoapResponseError(
          "WSFE did not confirm the CAEA as unused",
          { service: "wsfe", operation }
        );
      }
      return {
        ...mapWsfeCaeaUnused(operation, { caea, salesPoint }, result),
        alreadyReported: false,
      };
    } catch (error) {
      if (hasWsfeServiceCode(error, WSFE_CAEA_UNUSED_ALREADY_REPORTED)) {
        return { caea, salesPoint, alreadyReported: true };
      }
      throw error;
    }
  }

  async function lookupCaeaUnused({
    caea,
    salesPoint,
    ...call
  }: Parameters<
    WsfeService["lookupCaeaUnused"]
  >[0]): Promise<WsfeCaeaUnused | null> {
    const operation = "FECAEASinMovimientoConsultar";
    assertWsfeCaea(caea);
    try {
      const result = await executeWsfeAuthenticatedOperation(operation, call, {
        CAEA: caea,
        PtoVta: salesPoint,
      });
      const [entry] = getWsfeResultEntries(result, "FECAEASinMov");
      return mapWsfeCaeaUnused(operation, { caea, salesPoint }, entry ?? {});
    } catch (error) {
      if (hasWsfeServiceCode(error, WSFE_CAEA_UNUSED_NOT_FOUND)) {
        return null;
      }
      throw error;
    }
  }

  return {
    issue,
    getNextVoucherNumber,
    requestCaea,
    lookupCaea,
    reportCaeaVoucher,
    reportCaeaUnused,
    lookupCaeaUnused,
    async getSalesPoints({ representedTaxId, forceRefresh } = {}) {
      const operation = "FEParamGetPtosVenta";
      const result = await executeWithAuthenticationRecovery({
        service: "wsfe",
        operation,
        forceRefresh,
        async execute(attemptForceRefresh) {
          const raw = await executeWsfeAuthenticatedRawOperation(
            operation,
            { representedTaxId, forceRefresh: attemptForceRefresh },
            {}
          );
          // A taxpayer with no sales point for web services gets WSFE error
          // 602 (Sin Resultados) instead of an empty list. That is an answer,
          // not a failure, so it becomes the empty list it means.
          const errors = extractWsfeGlobalIssues(raw, operation);
          if (
            errors.length > 0 &&
            errors.every((issue) => issue.code === "602")
          ) {
            return {};
          }
          throwForWsfeOperationErrors(operation, raw);
          return raw;
        },
      });
      const rawPoints = (
        result.ResultGet as Record<string, unknown> | undefined
      )?.PtoVenta;
      if (rawPoints === undefined) {
        return [];
      }
      const entries = Array.isArray(rawPoints) ? rawPoints : [rawPoints];
      return entries.map(mapWsfeSalesPoint);
    },
    getVoucherTypes(input = {}) {
      return getWsfeCatalog("FEParamGetTiposCbte", "CbteTipo", input);
    },
    getDocumentTypes(input = {}) {
      return getWsfeCatalog("FEParamGetTiposDoc", "DocTipo", input);
    },
    getConceptTypes(input = {}) {
      return getWsfeCatalog("FEParamGetTiposConcepto", "ConceptoTipo", input);
    },
    async getCurrencyTypes({ representedTaxId, forceRefresh } = {}) {
      const result = await executeWsfeAuthenticatedOperation(
        "FEParamGetTiposMonedas",
        {
          representedTaxId,
          forceRefresh,
        }
      );
      return getWsfeResultEntries(result, "Moneda").map(mapWsfeCurrencyType);
    },
    getVatRates(input = {}) {
      return getWsfeCatalog("FEParamGetTiposIva", "IvaTipo", input);
    },
    getTaxTypes(input = {}) {
      return getWsfeCatalog("FEParamGetTiposTributos", "TributoTipo", input);
    },
    getOptionalTypes(input = {}) {
      return getWsfeCatalog("FEParamGetTiposOpcional", "OpcionalTipo", input);
    },
    async getActivities({ representedTaxId, forceRefresh } = {}) {
      const result = await executeWsfeAuthenticatedOperation(
        "FEParamGetActividades",
        {
          representedTaxId,
          forceRefresh,
        }
      );
      return getWsfeNumericResultEntries(result, "ActividadesTipo").map(
        mapWsfeActivityType
      );
    },
    async getReceiverVatConditions({
      representedTaxId,
      voucherClass,
      forceRefresh,
    } = {}) {
      const result = await executeWsfeAuthenticatedOperation(
        "FEParamGetCondicionIvaReceptor",
        {
          representedTaxId,
          forceRefresh,
        },
        {
          ...(voucherClass === undefined ? {} : { ClaseCmp: voucherClass }),
        }
      );
      return getWsfeNumericResultEntries(result, "CondicionIvaReceptor").map(
        mapWsfeReceiverVatCondition
      );
    },
    async getServerStatus() {
      const result = await executeWsfeOperation("FEDummy");
      return mapWsfeServerStatus(result);
    },
    async getQuotation({ currencyId, representedTaxId, forceRefresh }) {
      const result = await executeWsfeAuthenticatedOperation(
        "FEParamGetCotizacion",
        {
          representedTaxId,
          forceRefresh,
        },
        {
          MonId: currencyId,
        }
      );
      const raw =
        (result.ResultGet as Record<string, unknown> | undefined) ?? {};
      return mapWsfeQuotation(raw);
    },
    lookupVoucher,
  };
}

function mapWsfeVoucherInput(
  input: NormalizedWsfeVoucherInput,
  voucherNumber: number
): Record<string, unknown> {
  const data: Record<string, unknown> = {
    Concepto: input.concept,
    DocTipo: input.documentType,
    DocNro: input.documentNumber,
    CbteDesde: voucherNumber,
    CbteHasta: voucherNumber,
    CbteFch: input.voucherDate,
    ImpTotal: input.totalAmount,
    ImpTotConc: input.nonTaxableAmount,
    ImpNeto: input.netAmount,
    ImpOpEx: input.exemptAmount,
    ImpTrib: input.taxAmount,
    ImpIVA: input.vatAmount,
    MonId: input.currencyId,
    CondicionIVAReceptorId: input.receiverVatConditionId,
    PtoVta: input.salesPoint,
    CbteTipo: input.voucherType,
  };

  if (input.exchangeRate !== undefined) {
    data.MonCotiz = input.exchangeRate;
  }

  if (
    input.currencyId !== "PES" &&
    input.sameCurrencyForeignCancellation !== undefined
  ) {
    data.CanMisMonExt = input.sameCurrencyForeignCancellation;
  }

  if (input.serviceStartDate !== undefined) {
    data.FchServDesde = input.serviceStartDate;
  }
  if (input.serviceEndDate !== undefined) {
    data.FchServHasta = input.serviceEndDate;
  }
  if (input.paymentDueDate !== undefined) {
    data.FchVtoPago = input.paymentDueDate;
  }

  if (input.associatedVouchers) {
    data.CbtesAsoc = {
      CbteAsoc: input.associatedVouchers.map((v) => ({
        Tipo: v.type,
        PtoVta: v.salesPoint,
        Nro: v.number,
        ...(v.taxId === undefined ? {} : { Cuit: v.taxId }),
        ...(v.voucherDate === undefined ? {} : { CbteFch: v.voucherDate }),
      })),
    };
  }

  if (input.associatedPeriod) {
    data.PeriodoAsoc = {
      FchDesde: input.associatedPeriod.startDate,
      FchHasta: input.associatedPeriod.endDate,
    };
  }

  if (input.taxes && input.taxes.length > 0) {
    data.Tributos = {
      Tributo: input.taxes.map((t) => ({
        Id: t.id,
        ...(t.description === undefined ? {} : { Desc: t.description }),
        BaseImp: t.baseAmount,
        Alic: t.rate,
        Importe: t.amount,
      })),
    };
  }

  if (input.vatRates && input.vatRates.length > 0) {
    data.Iva = {
      AlicIva: input.vatRates.map((v) => ({
        Id: v.id,
        BaseImp: v.baseAmount,
        Importe: v.amount,
      })),
    };
  }

  if (input.optionalFields) {
    data.Opcionales = {
      Opcional: input.optionalFields.map((o) => ({
        Id: o.id,
        Valor: o.value,
      })),
    };
  }

  if (input.buyers) {
    data.Compradores = {
      Comprador: input.buyers.map((b) => ({
        DocTipo: b.documentType,
        DocNro: b.documentNumber,
        Porcentaje: b.percentage,
      })),
    };
  }

  if (input.activities) {
    data.Actividades = {
      Actividad: input.activities.map((a) => ({
        Id: a.id,
      })),
    };
  }

  return data;
}

export function normalizeWsfeVoucherInput(
  input: WsfeVoucherInput
): NormalizedWsfeVoucherInput {
  if (input.receiverVatConditionId === undefined) {
    throw new ArcaInputError("receiverVatConditionId is required.", {
      code: "ARCA_INPUT_MISSING_FIELD",
      field: "receiverVatConditionId",
      expected: "a receiver VAT condition accepted for the voucher class",
    });
  }

  const {
    voucherDate,
    exchangeRate,
    serviceStartDate,
    serviceEndDate,
    paymentDueDate,
    associatedVouchers,
    associatedPeriod,
    taxes,
    vatRates,
    ...rest
  } = input;
  const normalizedExchangeRate = normalizeWsfeExchangeRate(input, exchangeRate);
  const normalizedAmounts = normalizeAndValidateWsfeAmounts(input);

  return {
    ...rest,
    ...normalizedAmounts,
    voucherDate: normalizeWsfeDateInput(voucherDate, "voucherDate"),
    ...(normalizedExchangeRate === undefined
      ? {}
      : { exchangeRate: normalizedExchangeRate }),
    ...(serviceStartDate === undefined
      ? {}
      : {
          serviceStartDate: normalizeWsfeDateInput(
            serviceStartDate,
            "serviceStartDate"
          ),
        }),
    ...(serviceEndDate === undefined
      ? {}
      : {
          serviceEndDate: normalizeWsfeDateInput(
            serviceEndDate,
            "serviceEndDate"
          ),
        }),
    ...(paymentDueDate === undefined
      ? {}
      : {
          paymentDueDate: normalizeWsfeDateInput(
            paymentDueDate,
            "paymentDueDate"
          ),
        }),
    ...(associatedVouchers === undefined
      ? {}
      : {
          associatedVouchers: associatedVouchers.map((voucher, index) => {
            const { voucherDate: associatedVoucherDate, ...associatedRest } =
              voucher;

            return {
              ...associatedRest,
              ...(associatedVoucherDate === undefined
                ? {}
                : {
                    voucherDate: normalizeWsfeDateInput(
                      associatedVoucherDate,
                      `associatedVouchers[${index}].voucherDate`
                    ),
                  }),
            };
          }),
        }),
    ...(associatedPeriod === undefined
      ? {}
      : {
          associatedPeriod: {
            startDate: normalizeWsfeDateInput(
              associatedPeriod.startDate,
              "associatedPeriod.startDate"
            ),
            endDate: normalizeWsfeDateInput(
              associatedPeriod.endDate,
              "associatedPeriod.endDate"
            ),
          },
        }),
    ...(taxes === undefined
      ? {}
      : {
          taxes: taxes.map((tax, index) => ({
            ...tax,
            baseAmount: serializeArcaAmount(
              tax.baseAmount,
              `taxes[${index}].baseAmount`
            ),
            rate: serializeArcaPercentage(tax.rate, `taxes[${index}].rate`),
            amount: serializeArcaAmount(tax.amount, `taxes[${index}].amount`),
          })),
        }),
    ...(vatRates === undefined
      ? {}
      : {
          vatRates: vatRates.map((vatRate, index) => ({
            ...vatRate,
            baseAmount: serializeArcaAmount(
              vatRate.baseAmount,
              `vatRates[${index}].baseAmount`
            ),
            amount: serializeArcaAmount(
              vatRate.amount,
              `vatRates[${index}].amount`
            ),
          })),
        }),
  };
}

function normalizeAndValidateWsfeAmounts(
  input: WsfeVoucherInput
): Pick<
  NormalizedWsfeVoucherInput,
  | "totalAmount"
  | "nonTaxableAmount"
  | "netAmount"
  | "exemptAmount"
  | "taxAmount"
  | "vatAmount"
> {
  const totalAmount = normalizeArcaAmountToMinorUnits(
    input.totalAmount,
    "totalAmount"
  );
  const nonTaxableAmount = normalizeArcaAmountToMinorUnits(
    input.nonTaxableAmount,
    "nonTaxableAmount"
  );
  const netAmount = normalizeArcaAmountToMinorUnits(
    input.netAmount,
    "netAmount"
  );
  const exemptAmount = normalizeArcaAmountToMinorUnits(
    input.exemptAmount,
    "exemptAmount"
  );
  const taxAmount = normalizeArcaAmountToMinorUnits(
    input.taxAmount,
    "taxAmount"
  );
  const vatAmount = normalizeArcaAmountToMinorUnits(
    input.vatAmount,
    "vatAmount"
  );

  const decomposedTotal =
    nonTaxableAmount + netAmount + exemptAmount + taxAmount + vatAmount;
  assertWsfeAmountMatch(
    totalAmount,
    decomposedTotal,
    "totalAmount",
    "the sum of nonTaxableAmount, netAmount, exemptAmount, taxAmount, and vatAmount"
  );

  const vatRates = input.vatRates ?? [];
  if (vatAmount > 0n && vatRates.length === 0) {
    throw new ArcaInputError(
      "vatRates is required when vatAmount is greater than zero.",
      {
        code: "ARCA_INPUT_MISSING_FIELD",
        field: "vatRates",
        expected: "VAT detail whose amounts reconcile with vatAmount",
      }
    );
  }

  if (vatRates.length > 0) {
    const normalizedVatRates = vatRates.map((vatRate, index) => ({
      baseAmount: normalizeArcaAmountToMinorUnits(
        vatRate.baseAmount,
        `vatRates[${index}].baseAmount`
      ),
      amount: normalizeArcaAmountToMinorUnits(
        vatRate.amount,
        `vatRates[${index}].amount`
      ),
    }));
    const vatRateAmountSum = normalizedVatRates.reduce(
      (sum, vatRate) => sum + vatRate.amount,
      0n
    );
    const vatRateBaseSum = normalizedVatRates.reduce(
      (sum, vatRate) => sum + vatRate.baseAmount,
      0n
    );

    assertWsfeAmountMatch(
      vatAmount,
      vatRateAmountSum,
      "vatAmount",
      "the sum of vatRates[].amount",
      vatRates.length
    );
    if (requiresWsfeVatBaseReconciliation(input.voucherType)) {
      assertWsfeAmountMatch(
        netAmount,
        vatRateBaseSum,
        "netAmount",
        "the sum of vatRates[].baseAmount",
        vatRates.length
      );
    }
  }

  const taxes = input.taxes ?? [];
  if (taxAmount > 0n && taxes.length === 0) {
    throw new ArcaInputError(
      "taxes is required when taxAmount is greater than zero.",
      {
        code: "ARCA_INPUT_MISSING_FIELD",
        field: "taxes",
        expected: "tax detail whose amounts reconcile with taxAmount",
      }
    );
  }

  if (taxes.length > 0) {
    const taxAmountSum = taxes.reduce((sum, tax, index) => {
      normalizeArcaAmountToMinorUnits(
        tax.baseAmount,
        `taxes[${index}].baseAmount`
      );
      serializeArcaPercentage(tax.rate, `taxes[${index}].rate`);
      return (
        sum +
        normalizeArcaAmountToMinorUnits(tax.amount, `taxes[${index}].amount`)
      );
    }, 0n);

    assertWsfeAmountMatch(
      taxAmount,
      taxAmountSum,
      "taxAmount",
      "the sum of taxes[].amount",
      taxes.length
    );
  }

  return {
    totalAmount: serializeArcaAmount(input.totalAmount, "totalAmount"),
    nonTaxableAmount: serializeArcaAmount(
      input.nonTaxableAmount,
      "nonTaxableAmount"
    ),
    netAmount: serializeArcaAmount(input.netAmount, "netAmount"),
    exemptAmount: serializeArcaAmount(input.exemptAmount, "exemptAmount"),
    taxAmount: serializeArcaAmount(input.taxAmount, "taxAmount"),
    vatAmount: serializeArcaAmount(input.vatAmount, "vatAmount"),
  };
}

function requiresWsfeVatBaseReconciliation(voucherType: number): boolean {
  // WSFE validation 10061 exempts debit/credit notes, class C vouchers,
  // and class A vouchers with the retention legend. The manual enumerates the
  // ordinary and M types only; the FCE (MiPyME) family mirrors them one to one,
  // so its notes and its class C invoice are exempt on the same grounds.
  return ![
    2, 3, 7, 8, 11, 12, 13, 15, 52, 53, 202, 203, 207, 208, 211, 212, 213,
  ].includes(voucherType);
}

function assertWsfeAmountMatch(
  actual: bigint,
  expectedAmount: bigint,
  field: string,
  expectedDescription: string,
  absoluteCentAllowance = 1
) {
  if (!isWithinArcaTolerance(actual, expectedAmount, absoluteCentAllowance)) {
    throw new ArcaInputError(
      `${field} does not reconcile within ARCA's documented tolerance.`,
      {
        code: "ARCA_INPUT_AMOUNT_MISMATCH",
        field,
        expected: `within ARCA tolerance of ${expectedDescription}`,
      }
    );
  }
}

function normalizeWsfeExchangeRate(
  input: Pick<
    WsfeVoucherInput,
    "currencyId" | "sameCurrencyForeignCancellation"
  >,
  exchangeRate: number | string | undefined
): string | undefined {
  if (input.currencyId === "PES") {
    if (
      exchangeRate !== undefined &&
      serializeArcaExchangeRate(exchangeRate, "exchangeRate") !== "1"
    ) {
      throw new ArcaInputError(
        "exchangeRate must be 1 when currencyId is PES.",
        {
          code: "ARCA_INPUT_INVALID_EXCHANGE_RATE",
          field: "exchangeRate",
          expected: "1 when currencyId is PES",
        }
      );
    }
    return "1";
  }

  if (exchangeRate === undefined) {
    if (input.sameCurrencyForeignCancellation === "S") {
      return undefined;
    }
    throw new ArcaInputError(
      "exchangeRate is required unless sameCurrencyForeignCancellation is S for a foreign-currency voucher.",
      {
        code: "ARCA_INPUT_MISSING_FIELD",
        field: "exchangeRate",
        expected:
          "a positive exchange rate unless sameCurrencyForeignCancellation is S",
      }
    );
  }

  return serializeArcaExchangeRate(exchangeRate, "exchangeRate");
}

export function normalizeWsfeDateInput(
  value: WsfeDateInput,
  fieldName: string
): string {
  if (typeof value !== "string") {
    throw new ArcaInputError(
      `Invalid WSFE ${fieldName}: expected a YYYY-MM-DD or YYYYMMDD string`,
      {
        code: "ARCA_INPUT_INVALID_DATE",
        field: fieldName,
        expected: "a YYYY-MM-DD or YYYYMMDD calendar date string",
      }
    );
  }

  const normalizedValue = value.trim();
  const afipMatch = normalizedValue.match(/^(\d{4})(\d{2})(\d{2})$/);
  if (afipMatch) {
    const [, year, month, day] = afipMatch;
    assertValidCalendarDate(year, month, day, fieldName);
    return normalizedValue;
  }

  const isoMatch = normalizedValue.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (isoMatch) {
    const [, year, month, day] = isoMatch;
    assertValidCalendarDate(year, month, day, fieldName);
    return `${year}${month}${day}`;
  }

  throw new ArcaInputError(
    `Invalid WSFE ${fieldName}: expected a YYYY-MM-DD or YYYYMMDD string`,
    {
      code: "ARCA_INPUT_INVALID_DATE",
      field: fieldName,
      expected: "a YYYY-MM-DD or YYYYMMDD calendar date string",
    }
  );
}

function assertValidCalendarDate(
  yearInput: string,
  monthInput: string,
  dayInput: string,
  fieldName: string
) {
  const year = Number(yearInput);
  const month = Number(monthInput);
  const day = Number(dayInput);
  const candidate = new Date(Date.UTC(year, month - 1, day));

  if (
    candidate.getUTCFullYear() !== year ||
    candidate.getUTCMonth() !== month - 1 ||
    candidate.getUTCDate() !== day
  ) {
    throw new ArcaInputError(
      `Invalid WSFE ${fieldName}: received a non-existent calendar date`,
      {
        code: "ARCA_INPUT_INVALID_DATE",
        field: fieldName,
        expected: "an existing calendar date",
      }
    );
  }
}

/** ARCA answers `Bloqueado` as `S`/`N` and an active point's `FchBaja` as `NULL`. */
function mapWsfeSalesPoint(raw: unknown): WsfeSalesPoint {
  const record = toWsfeRecord(raw) ?? {};
  const deletedAt = toIsoDate(record.FchBaja);
  return {
    number: parseResponseInteger(record.Nro, {
      service: "wsfe",
      operation: "FEParamGetPtosVenta",
      field: "Nro",
      min: 1,
      max: 99_999,
    }),
    ...(record.EmisionTipo === undefined
      ? {}
      : { emissionType: String(record.EmisionTipo) }),
    blocked:
      String(record.Bloqueado ?? "N")
        .trim()
        .toUpperCase() === "S",
    ...(deletedAt === undefined ? {} : { deletedAt }),
  };
}

function mapWsfeCaeaPeriod({ period, fortnight }: WsfeCaeaPeriod) {
  if (typeof period !== "string" || !/^\d{4}-(0[1-9]|1[0-2])$/.test(period)) {
    throw new ArcaInputError("Invalid WSFE period: expected YYYY-MM", {
      code: "ARCA_INPUT_INVALID_DATE",
      field: "period",
      expected: "a YYYY-MM month",
    });
  }
  if (fortnight !== 1 && fortnight !== 2) {
    throw new ArcaInputError("Invalid WSFE fortnight: expected 1 or 2", {
      code: "ARCA_INPUT_INVALID_VALUE",
      field: "fortnight",
      expected: "1 or 2",
    });
  }
  return { Periodo: Number(period.replace("-", "")), Orden: fortnight };
}

function assertWsfeCaea(caea: string) {
  if (typeof caea !== "string" || !/^\d{14}$/.test(caea)) {
    throw new ArcaInputError("Invalid WSFE caea: expected 14 digits", {
      code: "ARCA_INPUT_INVALID_VALUE",
      field: "caea",
      expected: "14 digits",
    });
  }
}

/** Refuses an answer about another fortnight: its CAEA would not be valid. */
function mapWsfeCaea(
  operation: string,
  target: WsfeCaeaPeriod,
  { Periodo, Orden }: ReturnType<typeof mapWsfeCaeaPeriod>,
  result: Record<string, unknown>
): WsfeCaea {
  const raw = toWsfeRecord(result.ResultGet) ?? {};
  const caea = normalizeWsfeString(raw.CAEA);
  const validFrom = toIsoDate(raw.FchVigDesde);
  const validTo = toIsoDate(raw.FchVigHasta);
  const reportBy = toIsoDate(raw.FchTopeInf);
  if (
    !(caea && validFrom && validTo && reportBy) ||
    Number(raw.Periodo) !== Periodo ||
    Number(raw.Orden) !== Orden
  ) {
    throw new ArcaInvalidSoapResponseError(
      "WSFE did not return the CAEA of the requested fortnight",
      { service: "wsfe", operation }
    );
  }
  const granted: WsfeCaea = {
    ...target,
    caea,
    validFrom,
    validTo,
    reportBy,
    observations: extractWsfeObservations(raw, "observation", operation),
    raw: result,
  };
  // The manual documents 8 digits in one operation and 14 in the other.
  const processedAt = normalizeWsfeString(raw.FchProceso)?.slice(0, 8);
  assignWsfeValue(granted, "processedAt", toIsoDate(processedAt));
  return granted;
}

function mapWsfeCaeaUnused(
  operation: string,
  target: WsfeCaeaSalesPoint,
  raw: Record<string, unknown>
): WsfeCaeaUnused {
  if (
    normalizeWsfeString(raw.CAEA) !== target.caea ||
    normalizeWsfeNumber(raw.PtoVta) !== target.salesPoint
  ) {
    throw new ArcaInvalidSoapResponseError(
      "WSFE did not return the requested CAEA and sales point",
      { service: "wsfe", operation }
    );
  }
  const unused: WsfeCaeaUnused = { ...target };
  assignWsfeValue(unused, "processedAt", toIsoDate(raw.FchProceso));
  return unused;
}

function normalizeWsfeGeneratedAt(generatedAt: Date): string {
  if (!(generatedAt instanceof Date) || Number.isNaN(generatedAt.getTime())) {
    throw new ArcaInputError("Invalid WSFE generatedAt: expected a Date", {
      code: "ARCA_INPUT_INVALID_DATE",
      field: "generatedAt",
      expected: "a valid Date",
    });
  }
  return toBuenosAiresTimestamp(generatedAt);
}

function hasWsfeServiceCode(error: unknown, code: string): boolean {
  return (
    error instanceof ArcaServiceError &&
    error.issues !== undefined &&
    error.issues.length > 0 &&
    error.issues.every((issue) => issue.code === code)
  );
}

function mapWsfeCatalogEntry(
  raw: unknown,
  operation: string
): WsfeCatalogEntry {
  const record = toWsfeRecord(raw) ?? {};
  return {
    id: parseResponseInteger(record.Id, {
      service: "wsfe",
      operation,
      field: "Id",
      min: 0,
      max: Number.MAX_SAFE_INTEGER,
    }),
    description: String(record.Desc ?? ""),
  };
}

function mapWsfeActivityType(raw: unknown): WsfeActivityType {
  const record = toWsfeRecord(raw) ?? {};
  return {
    ...mapWsfeCatalogEntry(record, "FEParamGetActividades"),
    order: Number(record.Orden ?? 0),
  };
}

function mapWsfeReceiverVatCondition(raw: unknown): WsfeReceiverVatCondition {
  const record = toWsfeRecord(raw) ?? {};
  return {
    ...mapWsfeCatalogEntry(record, "FEParamGetCondicionIvaReceptor"),
    voucherClass: String(record.Cmp_Clase ?? ""),
  };
}

function mapWsfeCurrencyType(raw: unknown): WsfeCurrencyType {
  const record = raw as Record<string, unknown>;
  return {
    id: String(record.Id ?? ""),
    description: String(record.Desc ?? ""),
    validFrom: String(record.FchDesde ?? ""),
    validTo: String(record.FchHasta ?? ""),
  };
}

function mapWsfeServerStatus(raw: Record<string, unknown>): WsfeServerStatus {
  return {
    appServer: String(raw.AppServer ?? ""),
    dbServer: String(raw.DbServer ?? ""),
    authServer: String(raw.AuthServer ?? ""),
  };
}

function mapWsfeQuotation(raw: Record<string, unknown>): WsfeQuotation {
  return {
    currencyId: String(raw.MonId ?? ""),
    rate: Number(raw.MonCotiz ?? 0),
    date: String(raw.FchCotiz ?? ""),
  };
}

function parseWsfeLookupVoucherNumber(raw: Record<string, unknown>): number {
  const options = {
    service: "wsfe" as const,
    operation: "FECompConsultar",
    min: 1,
    max: 99_999_999,
  };
  const from = parseOptionalResponseInteger(raw.CbteDesde, {
    ...options,
    field: "CbteDesde",
  });
  const to = parseOptionalResponseInteger(raw.CbteHasta, {
    ...options,
    field: "CbteHasta",
  });
  const number = from ?? to;
  if (number === undefined) {
    throw new ArcaInvalidSoapResponseError("Invalid WSFE voucher number", {
      service: options.service,
      operation: options.operation,
    });
  }
  return number;
}

/** Maps one `FECompConsultar` voucher, as the XML parser returns it. */
export function mapWsfeVoucherInfo(
  raw: Record<string, unknown>
): WsfeVoucherInfo {
  const voucher: WsfeVoucherInfo = {
    voucherNumber: parseWsfeLookupVoucherNumber(raw),
    raw,
  };

  assignWsfeValue(voucher, "voucherDate", normalizeWsfeString(raw.CbteFch));
  assignWsfeValue(
    voucher,
    "salesPoint",
    parseOptionalResponseInteger(raw.PtoVta, {
      service: "wsfe",
      operation: "FECompConsultar",
      field: "PtoVta",
      min: 1,
      max: 99_999,
    })
  );
  assignWsfeValue(
    voucher,
    "voucherType",
    parseOptionalResponseInteger(raw.CbteTipo, {
      service: "wsfe",
      operation: "FECompConsultar",
      field: "CbteTipo",
      min: 1,
      max: 999,
    })
  );
  assignWsfeValue(voucher, "concept", normalizeWsfeNumber(raw.Concepto));
  assignWsfeValue(voucher, "documentType", normalizeWsfeNumber(raw.DocTipo));
  assignWsfeValue(voucher, "documentNumber", normalizeWsfeString(raw.DocNro));
  assignWsfeValue(
    voucher,
    "receiverVatConditionId",
    normalizeWsfeNumber(raw.CondicionIVAReceptorId)
  );
  assignWsfeValue(voucher, "totalAmount", normalizeWsfeNumber(raw.ImpTotal));
  assignWsfeValue(
    voucher,
    "nonTaxableAmount",
    normalizeWsfeNumber(raw.ImpTotConc)
  );
  assignWsfeValue(voucher, "netAmount", normalizeWsfeNumber(raw.ImpNeto));
  assignWsfeValue(voucher, "exemptAmount", normalizeWsfeNumber(raw.ImpOpEx));
  assignWsfeValue(voucher, "taxAmount", normalizeWsfeNumber(raw.ImpTrib));
  assignWsfeValue(voucher, "vatAmount", normalizeWsfeNumber(raw.ImpIVA));
  assignWsfeValue(voucher, "currencyId", normalizeWsfeString(raw.MonId));
  assignWsfeValue(voucher, "exchangeRate", normalizeWsfeNumber(raw.MonCotiz));
  assignWsfeValue(voucher, "result", normalizeWsfeString(raw.Resultado));
  assignWsfeValue(
    voucher,
    "cae",
    normalizeWsfeString(raw.CodAutorizacion ?? raw.CAE)
  );
  assignWsfeValue(
    voucher,
    "caeExpiry",
    normalizeWsfeString(raw.FchVto ?? raw.CAEFchVto)
  );

  assignWsfeValue(
    voucher,
    "serviceStartDate",
    normalizeWsfeString(raw.FchServDesde)
  );
  assignWsfeValue(
    voucher,
    "serviceEndDate",
    normalizeWsfeString(raw.FchServHasta)
  );
  assignWsfeValue(
    voucher,
    "paymentDueDate",
    normalizeWsfeString(raw.FchVtoPago)
  );
  assignWsfeValue(
    voucher,
    "vatRates",
    mapWsfeLookupDetails(raw.Iva, "AlicIva", mapWsfeLookupVat)
  );
  assignWsfeValue(
    voucher,
    "taxes",
    mapWsfeLookupDetails(raw.Tributos, "Tributo", mapWsfeLookupTax)
  );

  assignWsfeValue(
    voucher,
    "associatedVouchers",
    mapWsfeLookupDetails(raw.CbtesAsoc, "CbteAsoc", (item) => {
      const type = normalizeWsfeNumber(item.Tipo);
      const salesPoint = normalizeWsfeNumber(item.PtoVta);
      const number = normalizeWsfeNumber(item.Nro);
      if (
        type === undefined ||
        salesPoint === undefined ||
        number === undefined
      ) {
        return undefined;
      }
      return {
        type,
        salesPoint,
        number,
        ...(normalizeWsfeString(item.Cuit)
          ? { taxId: normalizeWsfeString(item.Cuit) }
          : {}),
        ...(normalizeWsfeString(item.CbteFch)
          ? { voucherDate: normalizeWsfeString(item.CbteFch) as WsfeDateInput }
          : {}),
      };
    })
  );
  const period = toWsfeRecord(raw.PeriodoAsoc);
  if (period?.FchDesde && period.FchHasta) {
    voucher.associatedPeriod = {
      startDate: String(period.FchDesde) as WsfeDateInput,
      endDate: String(period.FchHasta) as WsfeDateInput,
    };
  }
  // ARCA can echo this foreign-currency-only flag on peso vouchers.
  if (
    voucher.currencyId !== "PES" &&
    (raw.CanMisMonExt === "S" || raw.CanMisMonExt === "N")
  ) {
    voucher.sameCurrencyForeignCancellation = raw.CanMisMonExt;
  }
  voucher.optionalFields = mapWsfeLookupDetails(
    raw.Opcionales,
    "Opcional",
    (item) =>
      item.Id === undefined || item.Valor === undefined
        ? undefined
        : { id: String(item.Id), value: String(item.Valor) }
  );
  voucher.buyers = mapWsfeLookupDetails(
    raw.Compradores,
    "Comprador",
    (item) => {
      const documentType = normalizeWsfeNumber(item.DocTipo),
        documentNumber = normalizeWsfeNumber(item.DocNro),
        percentage = normalizeWsfeNumber(item.Porcentaje);
      return documentType === undefined ||
        documentNumber === undefined ||
        percentage === undefined
        ? undefined
        : { documentType, documentNumber, percentage };
    }
  );
  voucher.activities = mapWsfeLookupDetails(
    raw.Actividades,
    "Actividad",
    (item) => {
      const id = normalizeWsfeNumber(item.Id);
      return id === undefined ? undefined : { id };
    }
  );
  return voucher;
}

// A missing or malformed detail stays absent; never fabricate zero-valued identity evidence.
function mapWsfeLookupDetails<T>(
  container: unknown,
  key: string,
  map: (row: Record<string, unknown>) => T | undefined
): T[] | undefined {
  const record = toWsfeRecord(container);
  if (!record || record[key] === undefined) {
    return undefined;
  }
  const rows = Array.isArray(record[key]) ? record[key] : [record[key]];
  const result: T[] = [];
  for (const value of rows) {
    const row = toWsfeRecord(value);
    const mapped = row ? map(row) : undefined;
    if (mapped === undefined) {
      return undefined;
    }
    result.push(mapped);
  }
  return result;
}

function mapWsfeLookupVat(
  row: Record<string, unknown>
): WsfeVatRate | undefined {
  const id = normalizeWsfeNumber(row.Id);
  const baseAmount = normalizeWsfeNumber(row.BaseImp);
  const amount = normalizeWsfeNumber(row.Importe);
  if (id === undefined || baseAmount === undefined || amount === undefined) {
    return undefined;
  }
  return { id, baseAmount, amount };
}

function mapWsfeLookupTax(row: Record<string, unknown>): WsfeTax | undefined {
  const vat = mapWsfeLookupVat(row);
  const rate = normalizeWsfeNumber(row.Alic);
  if (!vat || rate === undefined) {
    return undefined;
  }
  const description = normalizeWsfeString(row.Desc);
  return {
    ...vat,
    rate,
    ...(description === undefined ? {} : { description }),
  };
}

function createWsfeAuth(
  representedTaxId: number | string,
  token: string,
  sign: string
) {
  return {
    Token: token,
    Sign: sign,
    Cuit: Number.parseInt(String(representedTaxId), 10),
  };
}

function unwrapWsfeOperationEnvelope(
  operation: string,
  response: Record<string, unknown>
) {
  const operationResponse = response[`${operation}Response`] as
    | Record<string, unknown>
    | undefined;
  const result = (operationResponse?.[`${operation}Result`] ??
    response[`${operation}Result`] ??
    response) as Record<string, unknown>;

  return result;
}

function throwForWsfeOperationErrors(
  operation: string,
  result: Record<string, unknown>
) {
  const errors = extractWsfeGlobalIssues(result, operation);
  if (errors.length > 0) {
    throw createWsfeServiceError(operation, errors);
  }
}

function normalizeWsfeDetailResponse(
  result: Record<string, unknown>,
  key: "FECAEDetResponse" | "FECAEADetResponse"
) {
  const detailResponse = result.FeDetResp as
    | Record<string, unknown>
    | undefined;
  const rawDetail = detailResponse?.[key];

  if (Array.isArray(rawDetail)) {
    return (rawDetail[0] as Record<string, unknown>) ?? {};
  }

  return (rawDetail as Record<string, unknown> | undefined) ?? {};
}

function classifyWsfeAuthorization(
  result: Record<string, unknown>,
  voucherNumber: number
): WsfeAuthorizationOutcome {
  const detail = normalizeWsfeDetailResponse(result, "FECAEDetResponse");
  const context: WsfeAuthorizationContext = {
    ...readWsfeAuthorizationContext("FECAESolicitar", result, detail),
    cae: normalizeWsfeString(detail.CAE),
    caeExpiry: normalizeWsfeString(detail.CAEFchVto),
  };

  const unproven = classifyWsfeUnprovenResponse(context);
  if (unproven) {
    return unproven;
  }

  if (isAuthorizedWsfeContext(context)) {
    return {
      ...context.base,
      kind: "authorized",
      result: "A",
      resultLevel: "detail",
      cae: context.cae,
      caeExpiry: context.caeExpiry,
      voucherNumber,
    };
  }

  return (
    classifyWsfeRejection(context) ??
    createWsfeStructuredIndeterminate(
      context,
      hasWsfeCaeContradiction(context)
        ? "contradictory_response"
        : "incomplete_response"
    )
  );
}

/**
 * ARCA repeats the CAEA it was sent in every detail, rejected ones included,
 * so it proves nothing by itself and never fills the outcome's `cae`.
 */
function classifyWsfeCaeaReport(
  result: Record<string, unknown>,
  voucherNumber: number,
  caea: string
): WsfeCaeaReportOutcome {
  const detail = normalizeWsfeDetailResponse(result, "FECAEADetResponse");
  const context = readWsfeAuthorizationContext(
    "FECAEARegInformativo",
    result,
    detail
  );

  const unproven = classifyWsfeUnprovenResponse(context);
  if (unproven) {
    return unproven;
  }

  if (context.detailResult === "A" && context.base.errors.length === 0) {
    const reportedCaea = normalizeWsfeString(detail.CAEA);
    if (reportedCaea === caea) {
      return {
        ...context.base,
        kind: "reported",
        result: "A",
        resultLevel: "detail",
        caea,
        voucherNumber,
      };
    }
    return createWsfeStructuredIndeterminate(
      context,
      reportedCaea ? "contradictory_response" : "incomplete_response"
    );
  }

  return (
    classifyWsfeRejection(context) ??
    createWsfeStructuredIndeterminate(context, "incomplete_response")
  );
}

function readWsfeAuthorizationContext(
  operation: WsfeAuthorizationOperation,
  result: Record<string, unknown>,
  detail: Record<string, unknown>
): WsfeAuthorizationContext {
  const header = toWsfeRecord(result.FeCabResp) ?? {};
  const headerResult = normalizeWsfeResult(header.Resultado);
  const detailResult = normalizeWsfeResult(detail.Resultado);
  return {
    base: {
      service: "wsfe",
      operation,
      results: createWsfeResults(headerResult, detailResult),
      errors: extractWsfeGlobalIssues(result, operation, "header"),
      observations: extractWsfeObservations(
        detail,
        detailResult === "R" ? "business" : "observation",
        operation
      ),
      raw: result,
    },
    headerResult,
    detailResult,
    resultCode: detailResult ?? headerResult,
    resultLevel: getWsfeResultLevel(headerResult, detailResult),
  };
}

/** Answers that prove nothing, whatever else they carry. */
function classifyWsfeUnprovenResponse(context: WsfeAuthorizationContext) {
  if (hasContradictoryWsfeResults(context)) {
    return createWsfeStructuredIndeterminate(context, "contradictory_response");
  }

  const { errors, operation } = context.base;
  const authenticationError = classifyArcaAuthenticationIssues(errors, {
    service: "wsfe",
    operation,
  });
  if (
    authenticationError &&
    context.detailResult === undefined &&
    context.headerResult !== "A" &&
    context.headerResult !== "O" &&
    !context.cae
  ) {
    return {
      ...createWsfeStructuredIndeterminate(context, "authentication_rejected"),
      authentication: createArcaAuthenticationEvidence(authenticationError),
    };
  }

  if (errors.some((issue) => issue.category === "infrastructure")) {
    return createWsfeStructuredIndeterminate(context, "incomplete_response");
  }
  return undefined;
}

function classifyWsfeRejection(
  context: WsfeAuthorizationContext
): Extract<WsfeAuthorizationOutcome, { kind: "rejected" }> | undefined {
  const resultLevel = isRejectedWsfeDetailContext(context)
    ? "detail"
    : isRejectedWsfeHeaderContext(context)
      ? "header"
      : undefined;
  return resultLevel === undefined
    ? undefined
    : { ...context.base, kind: "rejected", result: "R", resultLevel };
}

type WsfeAuthorizationOperation = "FECAESolicitar" | "FECAEARegInformativo";

type WsfeAuthorizationContext = {
  base: {
    service: "wsfe";
    operation: string;
    results: { header?: string; detail?: string };
    errors: ArcaFiscalIssue[];
    observations: ArcaFiscalIssue[];
    raw: Record<string, unknown>;
  };
  headerResult?: string;
  detailResult?: string;
  resultCode?: string;
  resultLevel?: ArcaFiscalResultLevel;
  cae?: string;
  caeExpiry?: string;
};

function getWsfeResultLevel(
  headerResult?: string,
  detailResult?: string
): ArcaFiscalResultLevel | undefined {
  if (detailResult) {
    return "detail";
  }
  return headerResult ? "header" : undefined;
}

function hasContradictoryWsfeResults(context: WsfeAuthorizationContext) {
  return Boolean(
    context.headerResult &&
      context.detailResult &&
      context.headerResult !== context.detailResult
  );
}

function isAuthorizedWsfeContext(
  context: WsfeAuthorizationContext
): context is WsfeAuthorizationContext & { cae: string; caeExpiry: string } {
  return Boolean(
    context.detailResult === "A" &&
      context.headerResult !== "R" &&
      context.base.errors.length === 0 &&
      context.cae &&
      context.caeExpiry
  );
}

function isRejectedWsfeDetailContext(context: WsfeAuthorizationContext) {
  return (
    context.detailResult === "R" && context.headerResult !== "A" && !context.cae
  );
}

function isRejectedWsfeHeaderContext(context: WsfeAuthorizationContext) {
  return (
    context.headerResult === "R" &&
    context.detailResult === undefined &&
    !context.cae &&
    context.base.errors.length > 0 &&
    context.base.errors.every((issue) => issue.category === "business")
  );
}

function hasWsfeCaeContradiction(context: WsfeAuthorizationContext) {
  return (
    (context.resultCode === "A" || context.resultCode === "R") &&
    Boolean(context.cae)
  );
}

function createWsfeStructuredIndeterminate(
  context: WsfeAuthorizationContext,
  reason: ArcaAuthorizationIndeterminateReason
): Extract<WsfeAuthorizationOutcome, { kind: "indeterminate" }> {
  const outcome: Extract<WsfeAuthorizationOutcome, { kind: "indeterminate" }> =
    {
      ...context.base,
      kind: "indeterminate",
      reason,
    };
  assignWsfeValue(outcome, "result", context.resultCode);
  assignWsfeValue(outcome, "resultLevel", context.resultLevel);
  assignWsfeValue(outcome, "cae", context.cae);
  assignWsfeValue(outcome, "caeExpiry", context.caeExpiry);
  return outcome;
}

function createWsfeResults(headerResult?: string, detailResult?: string) {
  const results: { header?: string; detail?: string } = {};
  assignWsfeValue(results, "header", headerResult);
  assignWsfeValue(results, "detail", detailResult);
  return results;
}

function createWsfeIndeterminateOutcome(
  error: unknown,
  operation: WsfeAuthorizationOperation
): Extract<WsfeAuthorizationOutcome, { kind: "indeterminate" }> {
  const authenticationError = classifyArcaAuthenticationError(error, {
    service: "wsfe",
    operation,
  });
  return {
    kind: "indeterminate",
    service: "wsfe",
    operation,
    results: {},
    reason: authenticationError
      ? "authentication_rejected"
      : getArcaIndeterminateReason(error),
    ...(authenticationError
      ? {
          authentication: createArcaAuthenticationEvidence(authenticationError),
        }
      : {}),
    errors: [],
    observations: [],
  };
}

function getArcaIndeterminateReason(
  error: unknown
): ArcaAuthorizationIndeterminateReason {
  if (error instanceof ArcaTransportError) {
    return "transport_error";
  }
  if (error instanceof ArcaSoapFaultError) {
    return "soap_fault";
  }
  if (error instanceof ArcaInvalidSoapResponseError) {
    return "invalid_response";
  }
  return "unexpected_error";
}

function createWsfeServiceError(operation: string, issues: ArcaFiscalIssue[]) {
  const authenticationError = classifyArcaAuthenticationIssues(issues, {
    service: "wsfe",
    operation,
  });
  if (authenticationError) {
    return authenticationError;
  }

  const firstIssue = issues[0];
  return new ArcaServiceError(
    firstIssue ? formatWsfeIssue(firstIssue) : "WSFE returned a service error",
    {
      service: "wsfe",
      operation,
      ...(firstIssue?.code === undefined
        ? {}
        : { serviceCode: firstIssue.code }),
      issues,
    }
  );
}

function extractWsfeGlobalIssues(
  result: Record<string, unknown>,
  operation: string,
  resultLevel?: ArcaFiscalResultLevel
): ArcaFiscalIssue[] {
  const errorsContainer = toWsfeRecord(result.Errors);
  const submitsVoucher =
    operation === "FECAESolicitar" || operation === "FECAEARegInformativo";
  return normalizeWsfeIssueEntries(errorsContainer?.Err).map((entry) => ({
    service: "wsfe",
    operation,
    source: "error",
    category:
      submitsVoucher &&
      WSFE_AUTHORIZATION_INFRASTRUCTURE_CODES.has(entry.code ?? "")
        ? "infrastructure"
        : submitsVoucher
          ? "business"
          : "unknown",
    ...(entry.code === undefined ? {} : { code: entry.code }),
    message: entry.message,
    ...(resultLevel === undefined ? {} : { resultLevel }),
  }));
}

function extractWsfeObservations(
  detail: Record<string, unknown>,
  category: ArcaFiscalIssue["category"],
  operation: string
): ArcaFiscalIssue[] {
  const observationsContainer = toWsfeRecord(detail.Observaciones);
  return normalizeWsfeIssueEntries(observationsContainer?.Obs).map((entry) => ({
    service: "wsfe",
    operation,
    source: "observation",
    category,
    ...(entry.code === undefined ? {} : { code: entry.code }),
    message: entry.message,
    resultLevel: "detail",
  }));
}

function normalizeWsfeIssueEntries(rawErrors: unknown) {
  const entries = Array.isArray(rawErrors)
    ? rawErrors
    : rawErrors
      ? [rawErrors]
      : [];

  return entries
    .map((entry) => entry as Record<string, unknown>)
    .map((entry) => {
      const code = entry.Code ?? entry.code;
      const message = entry.Msg ?? entry.msg ?? "Unknown WSFE error";
      return {
        ...(code === undefined ? {} : { code: String(code) }),
        message: String(message),
      };
    });
}

function formatWsfeIssue(issue: ArcaFiscalIssue) {
  return issue.code ? `(${issue.code}) ${issue.message}` : issue.message;
}

function normalizeWsfeResult(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const normalized = value.trim().toUpperCase();
  return normalized || undefined;
}

function normalizeWsfeString(value: unknown): string | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  const normalized = String(value).trim();
  return normalized || undefined;
}

function normalizeWsfeNumber(value: unknown): number | undefined {
  if (value === undefined || value === null || value === "") {
    return undefined;
  }
  const normalized = Number(value);
  return Number.isFinite(normalized) ? normalized : undefined;
}

function assignWsfeValue<TTarget, TKey extends keyof TTarget>(
  target: TTarget,
  key: TKey,
  value: TTarget[TKey] | undefined
) {
  if (value !== undefined) {
    target[key] = value;
  }
}

function toWsfeRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

const WSFE_NO_RESULTS = "602";
const WSFE_CAEA_ALREADY_GRANTED = "15008";
const WSFE_CAEA_UNUSED_ALREADY_REPORTED = "1209";
const WSFE_CAEA_UNUSED_NOT_FOUND = "10102";

const WSFE_AUTHORIZATION_INFRASTRUCTURE_CODES = new Set([
  "500",
  "501",
  "502",
  "600",
  "601",
]);

function getWsfeResultEntries(
  result: Record<string, unknown>,
  key: string
): Record<string, unknown>[] {
  const rawEntries = (
    result.ResultGet as Record<string, unknown> | undefined
  )?.[key];
  if (!rawEntries) {
    return [];
  }

  return (Array.isArray(rawEntries) ? rawEntries : [rawEntries]).map(
    (entry) => entry as Record<string, unknown>
  );
}

function getWsfeNumericResultEntries(
  result: Record<string, unknown>,
  key: string
): unknown[] {
  const rawEntries = toWsfeRecord(result.ResultGet)?.[key];
  if (rawEntries === undefined) {
    return [];
  }

  return Array.isArray(rawEntries) ? rawEntries : [rawEntries];
}
