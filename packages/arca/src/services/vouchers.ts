import type { VoucherClass } from "../constants";
import {
  ArcaConfigurationError,
  ArcaInputError,
  ArcaServiceError,
  toArcaSafeErrorMetadata,
} from "../errors";
import { toIsoDate } from "../internal/dates";
import {
  arcaMinorUnitsToNumber,
  normalizeArcaAmountToMinorUnits,
  serializeArcaExchangeRate,
} from "../internal/decimal";
import type { ArcaEnvironment } from "../internal/types";
import {
  type ArcaAttemptRecord,
  type ArcaSequenceRecord,
  type ArcaSettledRecord,
  type ArcaStore,
  attemptKey,
  canonicalHash,
  sequenceKey,
  sequenceLockKey,
  settledKey,
  storeCall,
} from "../store/types";
import type {
  ArcaAuthorizationOutcome,
  IssuanceService,
} from "./fiscal-evidence";
import {
  type FAMILIES,
  normalizedFceAnnulment,
  validateFiscalHeader,
  voucherFamily,
} from "./issuance-fields";
import {
  assertExportWindow,
  createExportIssuance,
  deriveExportInvoice,
  deriveExportNote,
  type ExportCreditNoteInput,
  type ExportDebitNoteInput,
  type ExportIssuance,
  type ExportIssueInput,
  type ExportIssueOutcome,
  type ExportPreview,
  type ExportVoucherSummary,
  type ExportVoucherType,
  exportPreview,
  exportSummary,
  isExportInput,
  isExportNoteInput,
  isExportVoucherType,
} from "./issuance-wsfex";
import {
  assertWsmtxcaVoucherType,
  createWsmtxcaIssuanceService,
  type FiscalHeader as IssuanceHeader,
  matchWsmtxcaDetails,
  wsmtxcaRequest,
} from "./issuance-wsmtxca";
import { arcaQrPayload, qrUrlForPayload } from "./qr";
import type {
  FiscalHeader,
  IssuedVoucher,
  IssueOptions,
  IssueOutcome,
  IssuePreview,
  IssueRequest,
  ServiceFor,
  VoucherTotals,
} from "./vouchers-types";
import {
  normalizeWsfeDateInput,
  normalizeWsfeVoucherInput,
  type WsfeService,
  type WsfeVoucherInfo,
  type WsfeVoucherInput,
} from "./wsfe";
import {
  deriveWsmtxcaSettlement,
  type IssueAmounts,
  vatRatePercent,
} from "./wsfe-amounts";
import {
  assertCreditNoteInput,
  type CreditNoteInput,
  creditNoteTargets,
  deriveWsfeFullCreditNote,
  deriveWsfePartialCreditNote,
} from "./wsfe-credit-note";
import {
  assertIssueKeys,
  assertIssueObject,
  assertVoucherDateWindow,
  buenosAiresDate,
  deriveWsfeInvoice,
  type IssueInput,
  issueDocumentNumber,
  issuerConditionName,
} from "./wsfe-derive";
import {
  matchWsfeVoucherIdentity,
  normalizeLegacySummary,
  toVoucherSummary,
  type VoucherCoordinates,
  type VoucherSummary,
} from "./wsfe-identity";
import type { WsfexService } from "./wsfex";
import type { WsmtxcaService } from "./wsmtxca";

export type PeriodNoteInput = IssueInput & {
  associatedPeriod: {
    from: import("./wsfe").WsfeDateInput;
    to: import("./wsfe").WsfeDateInput;
  };
  for?: never;
};
/** WSFE linked notes also accept authorized ordinary credit notes in `for`. */
export type DebitNoteInput =
  | (CreditNoteInput & { all?: never })
  | PeriodNoteInput;
export type NotePreview<S extends IssuanceService = "wsfe"> =
  IssuePreview<S> & {
    /** The originals consulted, in input order; absent for a period note. */
    originals?: readonly VoucherSummary[];
  };
/** Every voucher type the WSFE and WSMTXCA facade issues, as literals. */
type DomesticVoucherType = {
  [F in keyof typeof FAMILIES]: (typeof FAMILIES)[F][keyof (typeof FAMILIES)[F]];
}[keyof typeof FAMILIES][number];
type DomesticCoordinates = VoucherCoordinates & {
  voucherType: DomesticVoucherType;
};
/**
 * A note whose original is a literal domestic type, or a list of originals,
 * which are always domestic. Only a `voucherType` typed as plain `number` may
 * hold 19 to 21 at run time, so only that input gets the result union.
 */
type DomesticNote<T> = T & {
  for?: DomesticCoordinates | readonly VoucherCoordinates[];
};
export type RecoveryOptions = Pick<
  IssueOptions,
  "representedTaxId" | "forceRefresh" | "include" | "abortSignal"
>;
export type VouchersService = {
  /**
   * Consults one authorized voucher by its coordinates, the same shape a
   * credit note's `for` takes. Returns `null` when ARCA has no such voucher and
   * throws on any other provider error. Reads only: no store and no reserve.
   */
  lookup: {
    (
      voucher: VoucherCoordinates & { voucherType: ExportVoucherType },
      options?: PreviewOptions
    ): Promise<ExportVoucherSummary | null>;
    (
      voucher: DomesticCoordinates,
      options?: PreviewOptions
    ): Promise<VoucherSummary | null>;
    /**
     * A `voucherType` typed as plain `number` may hold 19 to 21 at run time,
     * so its answer may be an export summary: narrow on `voucherClass`.
     */
    (
      voucher: VoucherCoordinates,
      options?: PreviewOptions
    ): Promise<VoucherSummary | ExportVoucherSummary | null>;
  };
  /**
   * The number of the last voucher ARCA authorized for a sales point and
   * voucher type, on WSFE or WSMTXCA; `0` when none was ever authorized.
   */
  lastAuthorized(
    sequence: Omit<VoucherCoordinates, "number">,
    options?: PreviewOptions
  ): Promise<number>;
  /** Consults a durable reservation. Never allocates or authorizes a voucher. */
  recover<O extends RecoveryOptions = { include?: never }>(
    idempotencyKey: string,
    options?: O
  ): Promise<
    IssueOutcome<O & { service?: "wsfe" | "wsmtxca" }> | ExportIssueOutcome<O>
  >;
  /**
   * Issues a debit note against the same originals `issueCreditNote()` accepts,
   * or against a period with `associatedPeriod`. It has no `all: true` mode:
   * a debit note adds to the account, so its lines are always explicit.
   */
  issueDebitNote: {
    <O extends IssueOptions = { include?: never }>(
      input: ExportDebitNoteInput,
      options?: O
    ): Promise<ExportIssueOutcome<O>>;
    <O extends IssueOptions = { include?: never }>(
      input: DomesticNote<DebitNoteInput>,
      options?: O
    ): Promise<IssueOutcome<O>>;
    /**
     * A `for.voucherType` typed as plain `number` may hold 19 to 21 at run
     * time, so the result may be an export one: narrow with `"service" in outcome`.
     */
    <O extends IssueOptions = { include?: never }>(
      input: DebitNoteInput,
      options?: O
    ): Promise<IssueOutcome<O> | ExportIssueOutcome<O>>;
  };
  /**
   * Derives what issueCreditNote() would send. Unlike the zero-I/O preview(),
   * it consults each original once: reads only, no write and no number
   * reserved. A linked note returns those raw-free originals in `originals`. A
   * period note carries its own business input and needs no lookup at all.
   */
  previewCreditNote: {
    (
      input: ExportCreditNoteInput,
      options?: PreviewOptions
    ): Promise<ExportPreview>;
    <O extends PreviewOptions = { service?: never }>(
      input: DomesticNote<CreditNoteInput | PeriodNoteInput>,
      options?: O
    ): Promise<NotePreview<ServiceFor<O>>>;
    /**
     * A `for.voucherType` typed as plain `number` may hold 19 to 21 at run
     * time, so the preview may be an export one: narrow on `voucherClass`.
     */
    <O extends PreviewOptions = { service?: never }>(
      input: CreditNoteInput | PeriodNoteInput,
      options?: O
    ): Promise<NotePreview<ServiceFor<O>> | ExportPreview>;
  };
  /** Same contract as previewCreditNote(), for issueDebitNote() input. */
  previewDebitNote: {
    (
      input: ExportDebitNoteInput,
      options?: PreviewOptions
    ): Promise<ExportPreview>;
    <O extends PreviewOptions = { service?: never }>(
      input: DomesticNote<DebitNoteInput>,
      options?: O
    ): Promise<NotePreview<ServiceFor<O>>>;
    /**
     * A `for.voucherType` typed as plain `number` may hold 19 to 21 at run
     * time, so the preview may be an export one: narrow on `voucherClass`.
     */
    <O extends PreviewOptions = { service?: never }>(
      input: DebitNoteInput,
      options?: O
    ): Promise<NotePreview<ServiceFor<O>> | ExportPreview>;
  };
  /**
   * Issues a credit note against an authorized invoice or debit note of the
   * ordinary, retention-legend or FCE families, or against a period with
   * `associatedPeriod`. The note credits the chosen `items` or reviewed
   * `amounts`, or the whole original with `all: true`.
   *
   * For a linked note everything except the credited lines, the note's sales
   * point and its date comes from the originals: class, receiver, currency,
   * concept and service dates. `for` takes one original or a list of them,
   * and every one is associated to the note. ARCA has no cancellation; every
   * mode writes a real fiscal document.
   */
  issueCreditNote: {
    <O extends IssueOptions = { include?: never }>(
      input: ExportCreditNoteInput,
      options?: O
    ): Promise<ExportIssueOutcome<O>>;
    <O extends IssueOptions = { include?: never }>(
      input: DomesticNote<CreditNoteInput | PeriodNoteInput>,
      options?: O
    ): Promise<IssueOutcome<O>>;
    /**
     * A `for.voucherType` typed as plain `number` may hold 19 to 21 at run
     * time, so the result may be an export one: narrow with `"service" in outcome`.
     */
    <O extends IssueOptions = { include?: never }>(
      input: CreditNoteInput | PeriodNoteInput,
      options?: O
    ): Promise<IssueOutcome<O> | ExportIssueOutcome<O>>;
  };
  /**
   * Configure a store and pass idempotencyKey to recover retries after a crash.
   *
   * Without a key: one next-number read, one authorization and at most one lookup.
   * Keyed replay consults the reserved number; only not_found permits a write.
   * Local validation and next-number read failures throw before authorization.
   */
  issue: {
    <O extends IssueOptions = { include?: never }>(
      input: ExportIssueInput,
      options?: O
    ): Promise<ExportIssueOutcome<O>>;
    <O extends IssueOptions = { include?: never }>(
      input: IssueInput,
      options?: O
    ): Promise<IssueOutcome<O>>;
  };
  /**
   * Derives what issue() would send for the same input, with no I/O at all:
   * no store, no WSAA, no SOAP and no next-number read.
   *
   * It throws every input error issue() throws before its first call, so a
   * caller that previews and then issues sees no new local error.
   */
  preview: {
    (
      input: ExportIssueInput,
      options?: Pick<PreviewOptions, "representedTaxId">
    ): ExportPreview;
    <
      O extends Pick<PreviewOptions, "representedTaxId" | "service"> = {
        service?: never;
      },
    >(
      input: IssueInput,
      options?: O
    ): IssuePreview<ServiceFor<O>>;
  };
};

export type PreviewOptions = {
  representedTaxId?: number | string;
  service?: "wsfe" | "wsmtxca";
  forceRefresh?: boolean;
  abortSignal?: AbortSignal;
};

type IssueWsfeService = {
  getNextVoucherNumber: WsfeService["getNextVoucherNumber"];
  issue: (
    input: Parameters<WsfeService["issue"]>[0]
  ) => Promise<ArcaAuthorizationOutcome>;
  lookupVoucher: (
    input: Parameters<WsfeService["lookupVoucher"]>[0]
  ) => Promise<
    import("./fiscal-evidence").ArcaVoucherLookupResult<
      import("./wsfe").WsfeVoucherInfo
    >
  >;
};
type SelectService = (options: IssueOptions) => IssueWsfeService;
type StoreContext = {
  store?: ArcaStore;
  environment: ArcaEnvironment;
  taxId: string;
};
type Settling = {
  /** The marker a fresh claim just wrote under the lock. */
  written?: ArcaSequenceRecord;
  /** ARCA rejected every earlier send of this key, if there was any. */
  everyRejected?: boolean;
  /**
   * The answer rests on this key never having written its number: without
   * withLock, a conflict found this way is not kept.
   */
  presumed?: boolean;
  /**
   * Another call of this key may be writing the same number: without
   * withLock, a 10016 that follows says nothing, so it is not marked.
   */
  racing?: boolean;
};
type Prepared = Omit<ReturnType<typeof deriveWsfeInvoice>, "data"> & {
  data: IssuanceHeader;
};

export function createVouchersService(
  wsfe: IssueWsfeService,
  context?: StoreContext,
  wsmtxca?: WsmtxcaService,
  wsfex?: WsfexService
): VouchersService {
  const select = (options: IssueOptions = {}): IssueWsfeService => {
    validateOptions(options);
    if (options.service !== "wsmtxca") {
      return wsfe;
    }
    if (!wsmtxca) {
      throw new ArcaConfigurationError("WSMTXCA service is not configured");
    }
    return createWsmtxcaIssuanceService(wsmtxca);
  };
  const exportIssuance =
    wsfex && context ? createExportIssuance(wsfex, context) : undefined;
  const exporting = (): ExportIssuance => {
    if (!exportIssuance) {
      throw new ArcaConfigurationError("WSFEX service is not configured");
    }
    return exportIssuance;
  };
  const exportOptions = (options: IssueOptions | undefined) => {
    const cloned = cloneOptions(options ?? {});
    validateOptions(cloned);
    validateKeyStore(cloned, context);
    return cloned;
  };
  async function prepareExportNote(
    input: ExportCreditNoteInput | ExportDebitNoteInput,
    options: IssueOptions,
    kind: "creditNote" | "debitNote"
  ) {
    assertIssueObject(input, "input");
    assertIssueObject(input.for, "for");
    assertIssueKeys(input.for, ["salesPoint", "voucherType", "number"], "for");
    for (const [field, max] of [
      ["salesPoint", 99_998],
      ["number", 99_999_999],
    ] as const) {
      const value = input.for[field];
      if (!(Number.isSafeInteger(value) && value >= 1 && value <= max)) {
        throw new ArcaInputError(
          `for.${field} must be an integer from 1 through ${max}.`,
          {
            code: "ARCA_INPUT_INVALID_VALUE",
            field: `for.${field}`,
          }
        );
      }
    }
    const original = await exporting().original(input.for, options);
    if (original === null) {
      throw new ArcaInputError("ARCA has no voucher at for.", {
        code: "ARCA_INPUT_INVALID_VALUE",
        field: "for",
        expected: "an authorized export voucher",
      });
    }
    return { original, prepared: deriveExportNote(original, input, kind) };
  }
  async function issueExportNote(
    input: ExportCreditNoteInput | ExportDebitNoteInput,
    inputOptions: IssueOptions | undefined,
    kind: "creditNote" | "debitNote"
  ) {
    const options = exportOptions(inputOptions);
    // One copy taken before any await: the original, the note and the
    // reservation's hash all come from the same input.
    const snapshot = structuredClone(input);
    return await exporting().issue(
      async () => (await prepareExportNote(snapshot, options, kind)).prepared,
      kind,
      snapshot,
      options
    );
  }
  async function previewExportNote(
    input: ExportCreditNoteInput | ExportDebitNoteInput,
    inputOptions: PreviewOptions | undefined,
    kind: "creditNote" | "debitNote"
  ) {
    const options = cloneOptions(inputOptions ?? {});
    assertIssueObject(options, "options");
    // The options issuance accepts for an export note, and nothing more.
    assertIssueKeys(
      options,
      ["representedTaxId", "forceRefresh", "abortSignal"],
      "options",
      kind === "creditNote" ? "previewCreditNote()" : "previewDebitNote()"
    );
    validateOptions(options);
    const { original, prepared } = await prepareExportNote(
      structuredClone(input),
      options,
      kind
    );
    assertExportWindow(prepared.data);
    return exportPreview(prepared, [exportSummary(original)]);
  }
  /**
   * Reads the reservation once: an export one settles through WSFEX, any other
   * goes on to the WSFE recovery with the record already in hand.
   */
  async function readReservation(
    key: string,
    inputOptions: RecoveryOptions | undefined
  ) {
    const store = context?.store;
    if (exportIssuance === undefined || store === undefined || !context) {
      return;
    }
    const options = cloneOptions(inputOptions ?? {});
    assertIssueObject(options, "options");
    assertIssueKeys(
      options,
      ["representedTaxId", "forceRefresh", "include", "abortSignal"],
      "options"
    );
    validateOptions(options);
    validateKeyStore({ ...options, idempotencyKey: key }, context);
    const json = await storeCall(() =>
      store.get(attemptKey(context.environment, context.taxId, key))
    );
    return { json, options: options as IssueOptions };
  }
  // Each cast is checked against its own overloads; a wrong branch fails.
  const service: VouchersService = {
    lookup: (async (voucher: VoucherCoordinates, options?: PreviewOptions) => {
      if (!isExportVoucherType(voucher?.voucherType)) {
        return await lookupVoucher(select(options), voucher, options ?? {});
      }
      const checked = cloneOptions(options ?? {});
      assertLookup(voucher, checked);
      return await exporting().lookup(voucher, checked);
    }) as VouchersService["lookup"],
    lastAuthorized: (async (
      sequence: Omit<VoucherCoordinates, "number">,
      options?: PreviewOptions
    ) => {
      if (!isExportVoucherType(sequence?.voucherType)) {
        return await lastAuthorizedNumber(
          select(options),
          sequence,
          options ?? {}
        );
      }
      const checked = cloneOptions(options ?? {});
      assertSequence(sequence, checked);
      return await exporting().lastAuthorized(sequence, checked);
    }) as VouchersService["lastAuthorized"],
    recover: (async (key: string, options?: RecoveryOptions) => {
      const read = await readReservation(key, options);
      if (typeof read?.json === "string" && isExportRecord(read.json)) {
        return await exporting().recover(key, read.json, read.options);
      }
      return await recoverOperation(
        select,
        key,
        options === undefined ? {} : options,
        context,
        read?.json
      );
    }) as VouchersService["recover"],
    issueDebitNote: (async (
      input: DebitNoteInput | ExportDebitNoteInput,
      options?: IssueOptions
    ) =>
      isExportNoteInput(input)
        ? issueExportNote(input, options, "debitNote")
        : issueCreditNote(
            select(options),
            input as DebitNoteInput,
            options ?? {},
            context,
            "debitNote",
            select
          )) as VouchersService["issueDebitNote"],
    previewCreditNote: (async (
      input: CreditNoteInput | PeriodNoteInput | ExportCreditNoteInput,
      options?: PreviewOptions
    ) =>
      isExportNoteInput(input)
        ? previewExportNote(input, options, "creditNote")
        : previewNote(
            select(options),
            input as CreditNoteInput | PeriodNoteInput,
            options ?? {},
            context,
            "creditNote"
          )) as VouchersService["previewCreditNote"],
    previewDebitNote: (async (
      input: DebitNoteInput | ExportDebitNoteInput,
      options?: PreviewOptions
    ) =>
      isExportNoteInput(input)
        ? previewExportNote(input, options, "debitNote")
        : previewNote(
            select(options),
            input as DebitNoteInput,
            options ?? {},
            context,
            "debitNote"
          )) as VouchersService["previewDebitNote"],
    issueCreditNote: (async (
      input: CreditNoteInput | PeriodNoteInput | ExportCreditNoteInput,
      options?: IssueOptions
    ) =>
      isExportNoteInput(input)
        ? issueExportNote(input, options, "creditNote")
        : issueCreditNote(
            select(options),
            input as CreditNoteInput | PeriodNoteInput,
            options === undefined ? {} : options,
            context,
            "creditNote",
            select
          )) as VouchersService["issueCreditNote"],
    issue: (async (
      input: IssueInput | ExportIssueInput,
      options?: IssueOptions
    ) => {
      if (isExportInput(input)) {
        const checked = exportOptions(options);
        const snapshot = structuredClone(input);
        return await exporting().issue(
          () => deriveExportInvoice(snapshot),
          "issue",
          snapshot,
          checked
        );
      }
      return await issueInvoice(
        select(options),
        input,
        options === undefined ? {} : options,
        context,
        select
      );
    }) as VouchersService["issue"],
    preview: ((
      input: IssueInput | ExportIssueInput,
      options?: Pick<PreviewOptions, "representedTaxId" | "service">
    ) => {
      if (isExportInput(input)) {
        const checked = options ?? {};
        assertIssueObject(checked, "options");
        assertIssueKeys(checked, ["representedTaxId"], "options");
        validateOptions(checked);
        const prepared = deriveExportInvoice(input);
        assertExportWindow(prepared.data);
        return exportPreview(prepared);
      }
      return previewInvoice(input, options === undefined ? {} : options);
    }) as VouchersService["preview"],
  };
  return service;
}

function previewInvoice(
  input: IssueInput,
  options: PreviewOptions
): IssuePreview<IssuanceService> {
  assertIssueObject(options, "options");
  assertIssueKeys(options, ["representedTaxId", "service"], "options");
  validateOptions(options);
  if (options.representedTaxId !== undefined) {
    issueDocumentNumber(
      options.representedTaxId,
      "options.representedTaxId",
      11,
      11
    );
  }
  return toPreview(
    withinDateWindow(prepareInvoice(input, options), options),
    options
  );
}
/**
 * Checked where a new voucher would be sent, never on replay: a keyed retry
 * returns what ARCA authorized even after the window has moved on.
 */
function withinDateWindow<P extends Prepared>(
  prepared: P,
  options: IssueOptions
): P {
  assertVoucherDateWindow(
    prepared.data,
    options.service ?? "wsfe",
    buenosAiresDate(new Date())
  );
  return prepared;
}
function prepareInvoice(input: IssueInput, options: IssueOptions): Prepared {
  const prepared: Prepared = deriveWsfeInvoice(input);
  attachLines(prepared, options);
  validatePrepared(prepared, options);
  return prepared;
}
/**
 * WSMTXCA sends the lines the items describe. WSFE ignores them, so nothing is
 * derived for it and the reservation stays a version-1 record.
 */
function attachLines(prepared: Prepared, options: IssueOptions): void {
  if (options.service !== "wsmtxca") {
    return;
  }
  assertWsmtxcaVoucherType(prepared.data.voucherType);
  if (prepared.lineSource === undefined) {
    throw new ArcaInputError(
      "WSMTXCA needs items with line detail; a reviewed amounts breakdown has no lines.",
      { code: "ARCA_INPUT_INVALID_VALUE", field: "amounts" }
    );
  }
  const settlement = deriveWsmtxcaSettlement(
    prepared.lineSource,
    prepared.amounts.vatAdjustment
  );
  prepared.data.lines = settlement.lines;
  prepared.data.vatRates = prepared.data.vatRates?.map((rate) => ({
    ...rate,
    amount: arcaMinorUnitsToNumber(
      BigInt(settlement.vatByCondition.get(rate.id) ?? 0),
      "vatAmount"
    ),
  }));
}
function validatePrepared(prepared: Prepared, options: IssueOptions): void {
  validateFiscalHeader(prepared.data);
  if (options.service === "wsmtxca") {
    wsmtxcaRequest(prepared.data);
  }
}
function toPreview(
  prepared: Prepared,
  options: IssueOptions
): IssuePreview<IssuanceService> {
  const { data, voucherClass, amounts } = prepared;
  return {
    voucherClass,
    voucherType: data.voucherType,
    date: toIsoDate(data.voucherDate) ?? data.voucherDate,
    header: fiscalHeader(data),
    amounts,
    request: options.service === "wsmtxca" ? wsmtxcaRequest(data) : data,
    ...(options.service === "wsmtxca" ? { service: "wsmtxca" as const } : {}),
  };
}

async function issueInvoice(
  wsfe: IssueWsfeService,
  input: IssueInput,
  inputOptions: IssueOptions,
  context?: StoreContext,
  select?: SelectService
): Promise<IssueOutcome<IssueOptions>> {
  const options = cloneOptions(inputOptions);
  validateOptions(options);
  validateKeyStore(options, context);
  // One copy taken before any await: the invoice and the reservation's hash
  // both come from the same input.
  const snapshot = structuredClone(input);
  return await runOperation(
    wsfe,
    "issue",
    snapshot,
    async () => prepareInvoice(snapshot, options),
    options,
    context,
    select
  );
}

/** Hashes `issuer: 1` and `issuer: "responsable_inscripto"` alike. */
function withIssuerName(input: unknown): unknown {
  if (input === null || typeof input !== "object" || !("issuer" in input)) {
    return input;
  }
  const name = issuerConditionName(input.issuer);
  return name === undefined ? input : { ...input, issuer: name };
}

/**
 * `prepare` derives the voucher and runs only when this key has no
 * reservation: a replay resends what was stored, whatever today's date.
 */
async function runOperation(
  wsfe: IssueWsfeService,
  operation: ArcaAttemptRecord["operation"],
  input: unknown,
  prepare: () => Promise<Prepared>,
  options: IssueOptions,
  context?: StoreContext,
  select?: SelectService
): Promise<IssueOutcome<IssueOptions>> {
  const issuer = issuerTaxId(options, context);
  if (options.idempotencyKey === undefined || !context?.store) {
    return runAuthorization(
      wsfe,
      withinDateWindow(await prepare(), options),
      options,
      issuer
    );
  }
  const store: ArcaStore = context.store;
  const { environment, taxId } = context;
  const idempotencyKey = options.idempotencyKey;
  const key = attemptKey(environment, taxId, idempotencyKey);
  const representedTaxId =
    options.representedTaxId === undefined
      ? undefined
      : String(options.representedTaxId);
  const inputHash = canonicalHash({
    input: withIssuerName(input),
    representedTaxId,
    ...(options.service === "wsmtxca" ? { service: "wsmtxca" } : {}),
    ...(options.number === undefined ? {} : { number: options.number }),
  });
  const settled = settledKey(environment, taxId, idempotencyKey);
  const existing = await storeCall(() => store.get(key));
  if (existing !== null) {
    return await replay(existing);
  }
  const prepared = withinDateWindow(await prepare(), options);
  // The sequence belongs to the taxpayer whose numbering ARCA advances.
  const sequence = sequenceOf(environment, taxId, {
    representedTaxId,
    salesPoint: prepared.data.salesPoint,
    voucherType: prepared.data.voucherType,
  });
  if (!store.withLock) {
    return await claim();
  }
  // Serialize the claim across every process that shares this store: read the
  // next number, reserve it, submit and resolve while holding the lease.
  return await store.withLock(
    sequence.lock,
    async () => {
      // A call with this same key may have claimed while this one waited for
      // the lease. Its reservation is the one to consult, never to supersede.
      const prior = await storeCall(() => store.get(key));
      if (prior !== null) {
        return await replay(prior, true);
      }
      const barrier = await runSequenceBarrier({
        store,
        environment,
        taxId,
        sequence: sequence.marker,
        sequenceTaxId: sequence.taxId,
        select: select ?? (() => wsfe),
        options,
        contender: prepared.data,
        supersededBy: idempotencyKey,
        readNext: () =>
          nextNumber(wsfe, prepared.data, { ...options, number: undefined }),
      });
      return "blocked" in barrier
        ? {
            ...barrier.blocked,
            ...requestEvidence(prepared.data, undefined, options),
          }
        : await claim(barrier.reserved);
    },
    // The deadline also bounds the wait: giving up there reserved nothing.
    { signal: options.abortSignal }
  );

  /**
   * A WSMTXCA or detailed reservation is a v2 record: 0.10 accepts any v1
   * record and would replay it through WSFE, so it must not read this one.
   */
  function reservation(number: number): ArcaAttemptRecord {
    const service = options.service ?? "wsfe";
    const versioned =
      service === "wsmtxca" || prepared.data.lines !== undefined;
    return {
      v: versioned ? 2 : 1,
      operation,
      ...(versioned ? { service } : {}),
      representedTaxId,
      inputHash,
      number,
      salesPoint: prepared.data.salesPoint,
      voucherType: prepared.data.voucherType,
      sent: prepared.data,
      createdAt: new Date().toISOString(),
    };
  }

  async function claim(reserved?: number) {
    const coordinated = store.withLock !== undefined;
    const number =
      options.number ??
      reserved ??
      (await nextNumber(wsfe, prepared.data, options));
    const record = reservation(number);
    const claimed: ArcaSequenceRecord = {
      v: 1,
      key: idempotencyKey,
      issuerTaxId: taxId,
      number,
      claimedAt: new Date().toISOString(),
    };
    if (coordinated) {
      // The marker goes first. A reservation the barrier cannot see is a
      // number the next claim takes, and recovering it would find that
      // stranger and match it by fiscal fields. A marker whose reservation
      // never followed is harmless: that key never submitted, so the barrier
      // hands the number over.
      await storeCall(() =>
        store.set(sequence.marker, JSON.stringify(claimed))
      );
    }
    if (await storeCall(() => store.add(key, JSON.stringify(record)))) {
      return await settle(
        record,
        runAuthorization(wsfe, prepared, options, issuer, number, {
          strangerAtNumber: true,
        }),
        // Without the lock, a retry of this key may write the number while
        // this claim is still in flight: its 10016 is not marked.
        { written: claimed, everyRejected: true, racing: !coordinated }
      );
    }
    const winner = await storeCall(() => store.get(key));
    if (winner === null) {
      throw new ArcaConfigurationError(
        "ARCA reservation disappeared after atomic creation lost."
      );
    }
    // Already inside the sequence lock: the winner's replay must not retake it.
    return await replay(winner, true);
  }

  async function replay(json: string, locked = false) {
    const stored = readRecord(json);
    if (
      (stored.service ?? "wsfe") !== (options.service ?? "wsfe") ||
      stored.operation !== operation ||
      stored.inputHash !== inputHash ||
      stored.representedTaxId !== representedTaxId
    ) {
      throw new ArcaInputError(
        "The idempotency key was already used with different input or operation.",
        {
          code: "ARCA_INPUT_IDEMPOTENCY_MISMATCH",
          field: "options.idempotencyKey",
        }
      );
    }
    return await consultKey(
      { store, environment, taxId, idempotencyKey },
      stored,
      locked,
      select ?? (() => wsfe),
      options,
      resend
    );
  }

  /**
   * Sends the reserved number again. A resend after a rejection skips the
   * replay lookup, which just ran, and treats a voucher that appears meanwhile
   * as a stranger's. Any other retry follows a send that got no answer and
   * may still land.
   */
  async function resend(current: ArcaAttemptRecord) {
    const rejected = current.rejectedAt !== undefined;
    if (rejected) {
      const held = await clearRejection(current);
      if (held !== undefined) {
        return held;
      }
    }
    return await settle(
      current,
      runAuthorization(
        wsfe,
        preparedFromRecord(current),
        options,
        issuer,
        current.number,
        { lookupFirst: !rejected, strangerAtNumber: rejected }
      ),
      { everyRejected: rejected, presumed: rejected, racing: rejected }
    );
  }
  /**
   * Every conflict becomes durable before it reaches the caller, and every
   * answer from ARCA is kept. A rejection is marked on the reservation before
   * the sequence marker resolves, so a claim that stops in between leaves the
   * barrier a rejection to find. The marker resolves only while it still
   * names this claim. A fresh claim passes the marker it just wrote under the
   * lock; a retry reads it again.
   */
  async function settle(
    record: ArcaAttemptRecord,
    running: Promise<IssueOutcome<IssueOptions>>,
    {
      written,
      everyRejected = false,
      presumed = false,
      racing = false,
    }: Settling = {}
  ) {
    // Without the lock, a call that presumes this key never wrote its number
    // may race another call of this key that just wrote it. Its answer stands,
    // but a conflict it found is not kept: a later call checks the number again.
    const uncoordinated = !store.withLock;
    const outcome = await recordConflict(
      store,
      settled,
      await running,
      !(presumed && uncoordinated)
    );
    const marks =
      outcome.kind === "rejected" &&
      everyRejected &&
      !(
        uncoordinated &&
        racing &&
        mayHoldNumber(outcome.issues, record.service)
      );
    if (marks) {
      const rejected = { ...record, rejectedAt: new Date().toISOString() };
      await storeCall(() => store.set(key, JSON.stringify(rejected)));
    } else if (
      outcome.kind === "rejected" &&
      store.withLock &&
      record.retryRejectedAt === undefined
    ) {
      // The caller was told `rejected` and may never ask for this key again,
      // so a later claim with the same data must not wait for it.
      const retried = { ...record, retryRejectedAt: new Date().toISOString() };
      await storeCall(() => store.set(key, JSON.stringify(retried)));
    }
    // A rejection left unmarked may follow a send that still lands, so the
    // marker stays open and the barrier consults this key before the number
    // moves on.
    if (
      !store.withLock ||
      outcome.kind === "indeterminate" ||
      (outcome.kind === "rejected" && !marks)
    ) {
      return outcome;
    }
    const { marker } = sequenceOf(environment, taxId, record);
    const json = written ? null : await storeCall(() => store.get(marker));
    const claimed =
      written ?? (json === null ? null : readSequenceRecord(json));
    if (
      claimed !== null &&
      isOwnClaim(claimed) &&
      claimed.number === record.number &&
      claimed.resolvedAt === undefined
    ) {
      const resolved = { ...claimed, resolvedAt: new Date().toISOString() };
      await storeCall(() => store.set(marker, JSON.stringify(resolved)));
    }
    return outcome;
  }

  /**
   * Readies a rejected key to resend its number. ARCA rejected its last
   * write, so a voucher at the number is a stranger's. Only an empty number
   * is resent, as a claim of its own: the marker names this key and the mark
   * is cleared before the write leaves, since it may land. Returns the answer
   * when the number must not be resent.
   */
  async function clearRejection(
    record: ArcaAttemptRecord
  ): Promise<IssueOutcome<IssueOptions> | undefined> {
    const checked = await settle(
      record,
      consultReservation(select ?? (() => wsfe), record, options, taxId, true),
      { presumed: true }
    );
    if (
      checked.kind !== "indeterminate" ||
      checked.lookup.kind !== "not_found"
    ) {
      return checked;
    }
    const holder = await reclaim(record);
    if (holder !== undefined) {
      return withheld(
        record,
        { kind: "blocked", by: holder.key, byTaxId: holder.issuerTaxId },
        options
      );
    }
    const { rejectedAt: _, ...pending } = record;
    await storeCall(() => store.set(key, JSON.stringify(pending)));
  }

  /**
   * Takes the sequence marker back before a rejected key resends its number,
   * so a resend that gets no answer is one the barrier consults. Another
   * claim's unresolved write may still land on that number, even under the
   * same key from another issuer: that holder comes back and nothing is sent.
   */
  async function reclaim(record: ArcaAttemptRecord) {
    if (!store.withLock) {
      return;
    }
    const { marker } = sequenceOf(environment, taxId, record);
    const json = await storeCall(() => store.get(marker));
    const claimed = json === null ? null : readSequenceRecord(json);
    if (
      claimed !== null &&
      !isOwnClaim(claimed) &&
      claimed.resolvedAt === undefined
    ) {
      return { key: claimed.key, issuerTaxId: claimed.issuerTaxId ?? taxId };
    }
    const reopened: ArcaSequenceRecord = {
      v: 1,
      key: idempotencyKey,
      issuerTaxId: taxId,
      number: record.number,
      claimedAt: new Date().toISOString(),
    };
    await storeCall(() => store.set(marker, JSON.stringify(reopened)));
  }

  /** A marker names this claim only under this key and this issuer's CUIT. */
  function isOwnClaim(claimed: ArcaSequenceRecord) {
    return (
      claimed.key === idempotencyKey && (claimed.issuerTaxId ?? taxId) === taxId
    );
  }
}

/** The store keys of one issuer's idempotency key. */
type KeyScope = {
  store: ArcaStore;
  environment: ArcaEnvironment;
  taxId: string;
  idempotencyKey: string;
};

/**
 * The taxpayer whose numbering a reservation advances, with its sequence
 * marker and lock. Every key of the sequence comes from here.
 */
function sequenceOf(
  environment: ArcaEnvironment,
  taxId: string,
  {
    representedTaxId,
    salesPoint,
    voucherType,
  }: Pick<ArcaAttemptRecord, "representedTaxId" | "salesPoint" | "voucherType">
) {
  const owner = representedTaxId ?? taxId;
  return {
    taxId: owner,
    marker: sequenceKey(environment, owner, salesPoint, voucherType),
    lock: sequenceLockKey(environment, owner, salesPoint, voucherType),
  };
}

/**
 * Answers a stored reservation under its sequence lock, since a retry may
 * resend the reserved number and a barrier may supersede it. A reservation
 * read before the lock is read again inside it: another call with this key
 * may have cleared or rewritten the rejection meanwhile. A recorded outcome
 * answers first; `unrecorded` answers otherwise.
 */
async function consultKey(
  { store, environment, taxId, idempotencyKey }: KeyScope,
  stored: ArcaAttemptRecord,
  locked: boolean,
  select: SelectService,
  options: RecoveryOptions,
  unrecorded: (
    current: ArcaAttemptRecord
  ) => Promise<IssueOutcome<IssueOptions>>
): Promise<IssueOutcome<IssueOptions>> {
  const consult = async (current: ArcaAttemptRecord) => {
    const recorded = await storeCall(() =>
      store.get(settledKey(environment, taxId, idempotencyKey))
    );
    if (recorded === null) {
      return await unrecorded(current);
    }
    return await settledOutcome(
      select,
      current,
      readSettledRecord(recorded),
      options,
      taxId,
      (owner, other) =>
        storeCall(() => store.get(settledKey(environment, owner, other))),
      (owner, other) =>
        storeCall(() => store.get(attemptKey(environment, owner, other)))
    );
  };
  if (locked || !store.withLock) {
    return await consult(stored);
  }
  return await store.withLock(
    sequenceOf(environment, taxId, stored).lock,
    async () => {
      const json = await storeCall(() =>
        store.get(attemptKey(environment, taxId, idempotencyKey))
      );
      return await consult(json === null ? stored : readRecord(json));
    },
    { signal: options.abortSignal }
  );
}

/**
 * Records a conflict once, so a retry answers from the store instead of
 * consulting a number a stranger already holds. Losing the atomic creation
 * means another call recorded the same conflict first.
 */
async function recordConflict(
  store: ArcaStore,
  key: string,
  outcome: IssueOutcome<IssueOptions>,
  durable = true
): Promise<IssueOutcome<IssueOptions>> {
  if (outcome.kind !== "conflict" || !durable) {
    return outcome;
  }
  const record: ArcaSettledRecord = {
    v: 2,
    kind: "conflict",
    number: outcome.attempted.number,
    found: Object.fromEntries(
      Object.entries(outcome.found).filter(([field]) => field !== "rawResponse")
    ) as VoucherSummary,
    settledAt: new Date().toISOString(),
  };
  await storeCall(() => store.add(key, JSON.stringify(record)));
  return outcome;
}

function readSettledRecord(json: string): ArcaSettledRecord {
  try {
    const record = JSON.parse(json) as ArcaSettledRecord;
    if (
      (record?.v !== 1 && record?.v !== 2) ||
      !Number.isSafeInteger(record.number) ||
      (record.kind === "conflict"
        ? !record.found || typeof record.found !== "object"
        : record.kind !== "superseded" ||
          typeof record.by !== "string" ||
          (record.byTaxId !== undefined && typeof record.byTaxId !== "string"))
    ) {
      throw new Error("Invalid settled structure");
    }
    if (record.kind === "conflict" && record.v === 1) {
      // Version 1 kept ARCA's units. The summary is normalized on read.
      return { ...record, v: 2, found: normalizeLegacySummary(record.found) };
    }
    return record;
  } catch (cause) {
    throw new ArcaConfigurationError(
      "Invalid ARCA settled record; preserve it for reconciliation.",
      { cause }
    );
  }
}

/**
 * Answers a key whose outcome is already recorded. A conflict repeats with no
 * provider call. A superseded key consults its number once and never resends.
 * An empty number is blocked, not superseded: a request this key sent before
 * it lost the number may still land there, so the key waits for the number to
 * fill. A voucher with this key's data and none of its successors' is this
 * key's own late write, and this key keeps it (see ownLateWrite). Any other
 * voucher belongs to the key that took the sequence, unless that key, or one
 * that took it from it in turn, met a stranger at the number. Only then does
 * the voucher stay a conflict for a person to attribute.
 */
async function settledOutcome(
  select: SelectService,
  reservation: ArcaAttemptRecord,
  settled: ArcaSettledRecord,
  options: RecoveryOptions,
  taxId: string,
  settledFor: (taxId: string, key: string) => Promise<string | null>,
  reservedFor: (taxId: string, key: string) => Promise<string | null>
): Promise<IssueOutcome<IssueOptions>> {
  if (settled.kind === "conflict") {
    return settledConflict(settled, reservation, options);
  }
  const once = lookupOnce(select);
  const outcome = await consultReservation(
    once,
    reservation,
    options,
    taxId,
    true
  );
  if (outcome.kind === "indeterminate") {
    return outcome.lookup.kind === "not_found"
      ? withheld(
          reservation,
          {
            kind: "blocked",
            by: settled.by,
            byTaxId: settled.byTaxId ?? taxId,
          },
          options,
          settled.number
        )
      : outcome;
  }
  const own = await ownLateWrite(
    once,
    reservation,
    settled,
    outcome,
    options,
    taxId,
    settledFor,
    reservedFor
  );
  if (own !== undefined) {
    return own;
  }
  if (
    outcome.kind !== "conflict" ||
    (await successionDisputed(settled, taxId, settledFor))
  ) {
    return outcome;
  }
  return withheld(
    reservation,
    { kind: "superseded", by: settled.by, byTaxId: settled.byTaxId ?? taxId },
    options,
    settled.number
  );
}

/**
 * The answer for a reservation this call must not write: another claim holds
 * its sequence, or its number went to another key.
 */
function withheld(
  reservation: ArcaAttemptRecord,
  lookup: { kind: "blocked" | "superseded"; by: string; byTaxId: string },
  options: RecoveryOptions,
  number = reservation.number
): IssueOutcome<IssueOptions> {
  return {
    kind: "indeterminate",
    attempted: {
      salesPoint: reservation.salesPoint,
      voucherType: reservation.voucherType,
      number,
    },
    attempt: replayEvidence(reservation.service),
    lookup,
    ...reservationEvidence(reservation, options),
  };
}

/** The request a stored reservation sent, when the caller asked for it. */
function reservationEvidence(
  reservation: ArcaAttemptRecord,
  options: RecoveryOptions
) {
  return requestEvidence(
    preparedFromRecord(reservation).data,
    reservation.number,
    { ...options, service: reservation.service ?? "wsfe" }
  );
}

/**
 * The voucher at a superseded key's number, when it is this key's own late
 * write: it matches this key's request and the request of no key along the
 * succession that took the number. A voucher that matches one of them, or a
 * succession too broken to compare, stays with the successors. When a key of
 * the succession had every write rejected, the number was free for any later
 * claim, which may have sent this key's data too: the voucher stays a
 * conflict for a person to attribute. A successor whose comparison cannot
 * answer leaves this key indeterminate.
 */
async function ownLateWrite(
  select: SelectService,
  reservation: ArcaAttemptRecord,
  settled: Extract<ArcaSettledRecord, { kind: "superseded" }>,
  found: IssueOutcome<IssueOptions>,
  options: RecoveryOptions,
  taxId: string,
  settledFor: (taxId: string, key: string) => Promise<string | null>,
  reservedFor: (taxId: string, key: string) => Promise<string | null>
): Promise<IssueOutcome<IssueOptions> | undefined> {
  const own = await consultReservation(select, reservation, options, taxId);
  if (own.kind !== "authorized") {
    return;
  }
  let owner = settled.byTaxId ?? taxId;
  let next = settled.by;
  let released = false;
  for (let hop = 0; hop < 16; hop += 1) {
    const json = await reservedFor(owner, next);
    if (json === null) {
      return;
    }
    const record = readRecord(json);
    const theirs = await consultReservation(
      select,
      { ...record, number: settled.number },
      options,
      owner
    );
    if (theirs.kind === "authorized") {
      return;
    }
    if (theirs.kind === "indeterminate") {
      return theirs;
    }
    released ||= record.rejectedAt !== undefined;
    const after = await settledFor(owner, next);
    const successor = after === null ? null : readSettledRecord(after);
    if (successor?.kind !== "superseded") {
      return released ? found : own;
    }
    owner = successor.byTaxId ?? owner;
    next = successor.by;
  }
}

/**
 * Reads each voucher from ARCA once, however many reservations are matched
 * against it.
 */
function lookupOnce(select: SelectService): SelectService {
  const lookups = new Map<
    string,
    ReturnType<IssueWsfeService["lookupVoucher"]>
  >();
  return (options) => {
    const wsfe = select(options);
    return {
      getNextVoucherNumber: (input) => wsfe.getNextVoucherNumber(input),
      issue: (input) => wsfe.issue(input),
      lookupVoucher: (input) => {
        // Every key of one succession shares the sequence, so the
        // coordinates name the voucher.
        const key = JSON.stringify([
          options.service ?? "wsfe",
          input.salesPoint,
          input.voucherType,
          input.number,
        ]);
        let lookup = lookups.get(key);
        if (lookup === undefined) {
          lookup = wsfe.lookupVoucher(input);
          lookups.set(key, lookup);
        }
        return lookup;
      },
    };
  };
}

/**
 * Follows the keys that took one number from each other. A recorded conflict
 * anywhere along that chain means a stranger reached the number; an
 * unrecorded end means the last key wrote it or still owns the question. Each
 * key is read under the issuer that claimed it. A chain too long to walk counts
 * as disputed.
 */
async function successionDisputed(
  superseded: Extract<ArcaSettledRecord, { kind: "superseded" }>,
  taxId: string,
  settledFor: (taxId: string, key: string) => Promise<string | null>
): Promise<boolean> {
  let owner = superseded.byTaxId ?? taxId;
  let next = superseded.by;
  for (let hop = 0; hop < 16; hop += 1) {
    const json = await settledFor(owner, next);
    if (json === null) {
      return false;
    }
    const record = readSettledRecord(json);
    if (record.kind === "conflict") {
      return true;
    }
    owner = record.byTaxId ?? owner;
    next = record.by;
  }
  return true;
}

function settledConflict(
  settled: Extract<ArcaSettledRecord, { kind: "conflict" }>,
  reservation: ArcaAttemptRecord,
  options: RecoveryOptions
): IssueOutcome<IssueOptions> {
  return {
    kind: "conflict",
    attempted: {
      salesPoint: reservation.salesPoint,
      voucherType: reservation.voucherType,
      number: settled.number,
    },
    attempt: replayEvidence(reservation.service),
    found: settled.found,
    reason:
      "This key already recorded another voucher at the reserved number. Reconcile before issuing under a new key.",
    ...reservationEvidence(reservation, options),
  };
}

function validateKeyStore(options: IssueOptions, context?: StoreContext) {
  if (options.idempotencyKey === undefined) {
    return;
  }
  if (
    typeof options.idempotencyKey !== "string" ||
    options.idempotencyKey.length < 1 ||
    options.idempotencyKey.length > 255
  ) {
    throw new ArcaInputError(
      "idempotencyKey must contain 1 to 255 characters.",
      { code: "ARCA_INPUT_INVALID_VALUE", field: "options.idempotencyKey" }
    );
  }
  if (!context?.store) {
    throw new ArcaConfigurationError(
      'idempotencyKey requires a store. Add import { createPostgresStore } from "facturas"; and store: createPostgresStore({ query }) to createArcaClient().'
    );
  }
}

function readRecord(json: string): ArcaAttemptRecord {
  if (isExportRecord(json)) {
    throw new ArcaInputError(
      "The idempotency key was already used for an export voucher.",
      {
        code: "ARCA_INPUT_IDEMPOTENCY_MISMATCH",
        field: "options.idempotencyKey",
      }
    );
  }
  try {
    const record = JSON.parse(json) as ArcaAttemptRecord;
    if (
      !record ||
      (record.v !== 1 && record.v !== 2) ||
      (record.v === 2 && record.service === undefined) ||
      !["issue", "creditNote", "debitNote"].includes(record.operation) ||
      typeof record.inputHash !== "string" ||
      !record.sent ||
      (record.rejectedAt !== undefined &&
        typeof record.rejectedAt !== "string") ||
      (record.retryRejectedAt !== undefined &&
        typeof record.retryRejectedAt !== "string") ||
      !Number.isSafeInteger(record.number) ||
      record.number < 1 ||
      record.number > 99_999_999 ||
      record.sent.salesPoint !== record.salesPoint ||
      record.sent.voucherType !== record.voucherType
    ) {
      throw new Error("Invalid reservation structure");
    }
    normalizeWsfeVoucherInput(record.sent);
    if (
      record.service !== undefined &&
      record.service !== "wsfe" &&
      record.service !== "wsmtxca"
    ) {
      throw new Error("Invalid provider");
    }
    if (record.service === "wsmtxca") {
      wsmtxcaRequest(record.sent, record.number);
    }
    return record;
  } catch (cause) {
    throw new ArcaConfigurationError(
      "Invalid ARCA reservation record; preserve it for reconciliation.",
      { cause }
    );
  }
}

/** Export reservations live under the same key space; only WSFEX reads them. */
function isExportRecord(json: string): boolean {
  try {
    return (JSON.parse(json) as { service?: unknown })?.service === "wsfex";
  } catch {
    return false;
  }
}

function preparedFromRecord(record: ArcaAttemptRecord): Prepared {
  const sentTotal = Number(
    normalizeArcaAmountToMinorUnits(record.sent.totalAmount, "totalAmount")
  );
  return {
    data: record.sent,
    voucherClass: voucherFamily(record.voucherType).voucherClass,
    amounts: { computedTotal: sentTotal, sentTotal, vatAdjustment: 0 },
  };
}

async function nextNumber(
  wsfe: IssueWsfeService,
  data: WsfeVoucherInput,
  options: IssueOptions
): Promise<number> {
  if (options.number !== undefined) {
    return options.number;
  }
  const number = await wsfe.getNextVoucherNumber({
    representedTaxId: options.representedTaxId,
    forceRefresh: options.forceRefresh,
    ...(options.abortSignal === undefined
      ? {}
      : { abortSignal: options.abortSignal }),
    salesPoint: data.salesPoint,
    voucherType: data.voucherType,
  });
  if (!Number.isSafeInteger(number) || number < 1 || number > 99_999_999) {
    throw new ArcaServiceError(
      "ARCA returned an invalid next voucher number.",
      {
        service: options.service ?? "wsfe",
        operation:
          options.service === "wsmtxca"
            ? "consultarUltimoComprobanteAutorizado"
            : "FECompUltimoAutorizado",
      }
    );
  }
  return number;
}

/** How a write of a reserved number treats what it may find there. */
type Submission = {
  /** An earlier send of this key may have landed: consult before writing. */
  lookupFirst?: boolean;
  /**
   * This key never wrote the number: no send came before, or ARCA rejected
   * every one. A voucher found there after a rejection is a stranger's.
   */
  strangerAtNumber?: boolean;
};

async function runAuthorization(
  wsfe: IssueWsfeService,
  { data, voucherClass, amounts }: Prepared,
  options: IssueOptions,
  taxId: string | undefined,
  reservedNumber?: number,
  { lookupFirst = false, strangerAtNumber = false }: Submission = {}
): Promise<IssueOutcome<IssueOptions>> {
  const auth = {
    representedTaxId: options.representedTaxId,
    forceRefresh: options.forceRefresh,
    ...(options.abortSignal === undefined
      ? {}
      : { abortSignal: options.abortSignal }),
  };
  const includeRawResponse = options.include?.rawResponse === true;
  const number = reservedNumber ?? (await nextNumber(wsfe, data, options));
  const attempted = {
    salesPoint: data.salesPoint,
    voucherType: data.voucherType,
    number,
  };
  const includedRequest = requestEvidence(data, number, options);
  const voucher = (
    cae: string,
    caeExpiry: string,
    lookup?: VoucherSummary
  ): IssuedVoucher =>
    issuedVoucher(
      { attempted, voucherClass, data, amounts, taxId },
      cae,
      caeExpiry,
      lookup
    );
  const recovery = {
    wsfe,
    auth,
    data,
    attempted,
    includeRawResponse,
    includedRequest,
    voucher,
    service: options.service,
  };
  if (lookupFirst) {
    const attempt = replayEvidence(options.service);
    let lookup: Awaited<ReturnType<IssueWsfeService["lookupVoucher"]>>;
    try {
      lookup = await wsfe.lookupVoucher({ ...auth, ...attempted });
    } catch (error) {
      return {
        kind: "indeterminate",
        attempted,
        attempt,
        lookup: options.abortSignal?.aborted
          ? { kind: "aborted" }
          : { kind: "failed", error: toArcaSafeErrorMetadata(error) },
        ...includedRequest,
      };
    }
    if (lookup.kind === "found") {
      return recoverInvoice({ ...recovery, attempt, lookup });
    }
  }
  // The only authorization call, across every transport and recovery branch;
  // the one resubmission below is the sole exception and only follows a
  // rejected ticket, never an uncertain write.
  let authorization = await wsfe.issue({
    ...auth,
    data,
    voucherNumber: number,
  });
  if (
    authorization.kind === "indeterminate" &&
    authorization.reason === "authentication_rejected" &&
    auth.forceRefresh !== true
  ) {
    // The provider classifies a rejected ticket only when it returned no CAE,
    // no result and no number: the write never reached the fiscal logic, so
    // one resubmission with a fresh ticket cannot authorize twice.
    authorization = await wsfe.issue({
      ...auth,
      forceRefresh: true,
      data,
      voucherNumber: number,
    });
  }
  if (
    authorization.kind === "authorized" &&
    authorization.caeExpiry &&
    authorization.voucherNumber === number
  ) {
    return {
      kind: "authorized",
      recoveredByMatch: false,
      voucher: voucher(authorization.cae, authorization.caeExpiry),
      authorization: projectEvidence(authorization, includeRawResponse),
      ...includedRequest,
    };
  }
  if (authorization.kind === "rejected") {
    return await resolveRejection(
      authorization,
      recovery,
      options,
      includeRawResponse,
      strangerAtNumber
    );
  }
  // The provider outcome type permits an absent expiry. Keep that visible.
  const uncertain =
    authorization.kind === "indeterminate"
      ? authorization
      : {
          ...authorization,
          kind: "indeterminate" as const,
          reason:
            authorization.voucherNumber === number
              ? ("incomplete_response" as const)
              : ("contradictory_response" as const),
        };
  const attempt = projectEvidence(uncertain, includeRawResponse);
  return recoverInvoice({
    wsfe,
    service: options.service,
    auth,
    data,
    attempted,
    attempt,
    includeRawResponse,
    includedRequest,
    voucher,
  });
}

/**
 * A rejection with a key checks the reserved number once. On a reservation
 * this call created, or one whose last write ARCA rejected, any voucher there
 * is a stranger and the answer is a conflict; identity matching is left to a
 * true retry. An empty lookup keeps the provider rejection as the answer, and
 * so does a failed one on a number this key never wrote. A resend whose
 * lookup fails or is aborted answers indeterminate instead: the rejection may
 * mean the number is taken (10016 on WSFE, any rejection on WSMTXCA), and the
 * earlier unanswered request of this key may be what took it.
 */
async function resolveRejection(
  authorization: Extract<ArcaAuthorizationOutcome, { kind: "rejected" }>,
  recovery: Omit<RecoveryInput, "attempt">,
  options: IssueOptions,
  includeRawResponse: boolean,
  strangerAtNumber: boolean
): Promise<IssueOutcome<IssueOptions>> {
  const issues = [...authorization.errors, ...authorization.observations];
  const consult =
    options.idempotencyKey !== undefined &&
    mayHoldNumber(issues, options.service);
  if (consult) {
    const recovered = await recoverInvoice({
      ...recovery,
      attempt: projectEvidence(
        {
          ...authorization,
          kind: "indeterminate",
          reason: "contradictory_response",
        },
        includeRawResponse
      ),
      strangerAtNumber,
    });
    if (
      recovered.kind === "authorized" ||
      recovered.kind === "conflict" ||
      (!strangerAtNumber &&
        recovered.kind === "indeterminate" &&
        (recovered.lookup.kind === "failed" ||
          recovered.lookup.kind === "aborted"))
    ) {
      return recovered;
    }
  }
  return {
    kind: "rejected",
    attempted: recovery.attempted,
    issues: issues.map(projectIssue),
    authorization: projectEvidence(authorization, includeRawResponse),
    ...recovery.includedRequest,
  };
}

/** A rejection that may mean the number is taken, so it is worth consulting. */
function mayHoldNumber(
  issues: readonly { code?: string }[],
  service: IssuanceService = "wsfe"
): boolean {
  return (
    service === "wsmtxca" || issues.some((issue) => issue.code === "10016")
  );
}

type RecoveryInput = {
  wsfe: IssueWsfeService;
  lookup?: Awaited<ReturnType<IssueWsfeService["lookupVoucher"]>>;
  auth: Pick<IssueOptions, "representedTaxId" | "forceRefresh" | "abortSignal">;
  data: IssuanceHeader;
  service?: "wsfe" | "wsmtxca";
  attempted: VoucherCoordinates;
  attempt: Omit<
    Extract<ArcaAuthorizationOutcome, { kind: "indeterminate" }>,
    "raw"
  > & { rawResponse?: Record<string, unknown> };
  includeRawResponse: boolean;
  includedRequest: { request?: IssueRequest<IssuanceService> };
  voucher: (
    cae: string,
    caeExpiry: string,
    lookup?: VoucherSummary
  ) => IssuedVoucher;
  /** This key never wrote the reserved number: any voucher on it is foreign. */
  strangerAtNumber?: boolean;
};
async function recoverInvoice({
  wsfe,
  auth,
  data,
  attempted,
  attempt,
  includeRawResponse,
  includedRequest,
  voucher,
  lookup: suppliedLookup,
  service,
  strangerAtNumber = false,
}: RecoveryInput): Promise<IssueOutcome<IssueOptions>> {
  if (suppliedLookup === undefined && auth.abortSignal?.aborted) {
    // The write may have landed; the reservation stays and recover() settles it.
    return {
      kind: "indeterminate",
      attempted,
      attempt,
      lookup: { kind: "aborted" },
      ...includedRequest,
    };
  }
  let lookup: Awaited<ReturnType<IssueWsfeService["lookupVoucher"]>>;
  try {
    lookup =
      suppliedLookup ?? (await wsfe.lookupVoucher({ ...auth, ...attempted }));
  } catch (error) {
    return {
      kind: "indeterminate",
      attempted,
      attempt,
      lookup: auth.abortSignal?.aborted
        ? { kind: "aborted" }
        : { kind: "failed", error: toArcaSafeErrorMetadata(error) },
      ...includedRequest,
    };
  }
  const rawResponse = includeRawResponse ? { rawResponse: lookup.raw } : {};
  if (lookup.kind === "not_found") {
    return {
      kind: "indeterminate",
      attempted,
      attempt,
      lookup: { kind: "not_found", ...rawResponse },
      ...includedRequest,
    };
  }
  if (strangerAtNumber) {
    return {
      kind: "conflict",
      attempted,
      attempt,
      found: { ...toVoucherSummary(lookup.voucher), ...rawResponse },
      reason:
        "This key never wrote the number it reserved, and another voucher occupies it",
      ...includedRequest,
    };
  }
  const detailsMatch =
    service === "wsmtxca"
      ? matchWsmtxcaDetails(data, attempted.number, lookup.voucher.raw)
      : undefined;
  const matched =
    detailsMatch === undefined
      ? matchWsfeVoucherIdentity(data, attempted.number, lookup.voucher)
      : detailsMatch === "match" &&
          lookup.voucher.cae &&
          lookup.voucher.caeExpiry
        ? { matches: true as const }
        : {
            matches: false as const,
            evidence:
              detailsMatch === "conflict"
                ? ("conflict" as const)
                : ("incomplete" as const),
            reason:
              "WSMTXCA consultation does not match the complete reserved request",
          };
  if (!matched.matches) {
    if (matched.evidence === "conflict") {
      return {
        kind: "conflict",
        attempted,
        attempt,
        found: { ...toVoucherSummary(lookup.voucher), ...rawResponse },
        reason: `${matched.reason}. Configure a store and pass idempotencyKey for retries.`,
        ...includedRequest,
      };
    }
    return {
      kind: "indeterminate",
      attempted,
      attempt,
      lookup: {
        kind: "incomplete",
        reason: matched.reason,
        ...rawResponse,
      },
      ...includedRequest,
    };
  }
  // The matcher requires both fields before declaring a complete match.
  const lookupSummary = toVoucherSummary(lookup.voucher);
  return {
    kind: "authorized",
    recoveredByMatch: true,
    voucher: voucher(
      lookup.voucher.cae as string,
      lookup.voucher.caeExpiry as string,
      lookupSummary
    ),
    attempt,
    lookup: { ...lookupSummary, ...rawResponse },
    ...includedRequest,
  };
}

function projectIssue(issue: ArcaAuthorizationOutcome["errors"][number]) {
  return {
    service: issue.service,
    operation: issue.operation,
    source: issue.source,
    category: issue.category,
    message: issue.message,
    ...(issue.code === undefined ? {} : { code: issue.code }),
    ...(issue.resultLevel === undefined
      ? {}
      : { resultLevel: issue.resultLevel }),
  };
}
function projectEvidence<T extends ArcaAuthorizationOutcome>(
  evidence: T,
  includeRawResponse: boolean
): Omit<T, "raw"> & { rawResponse?: Record<string, unknown> } {
  const base = {
    kind: evidence.kind,
    service: evidence.service,
    operation: evidence.operation,
    results: {
      ...(evidence.results.header === undefined
        ? {}
        : { header: evidence.results.header }),
      ...(evidence.results.detail === undefined
        ? {}
        : { detail: evidence.results.detail }),
      ...(evidence.results.operation === undefined
        ? {}
        : { operation: evidence.results.operation }),
    },
    errors: evidence.errors.map(projectIssue),
    observations: evidence.observations.map(projectIssue),
    ...(includeRawResponse && evidence.raw !== undefined
      ? { rawResponse: evidence.raw }
      : {}),
  };
  const projected: Record<string, unknown> = { ...base };
  for (const field of [
    "result",
    "resultLevel",
    "cae",
    "caeExpiry",
    "voucherNumber",
    "reason",
  ] as const) {
    if (field in evidence && evidence[field as keyof T] !== undefined) {
      projected[field] = evidence[field as keyof T];
    }
  }
  if (evidence.kind === "indeterminate" && evidence.authentication) {
    const { code, reason, providerCode } = evidence.authentication;
    projected.authentication = {
      code,
      reason,
      ...(providerCode === undefined ? {} : { providerCode }),
    };
  }
  return projected as Omit<T, "raw"> & {
    rawResponse?: Record<string, unknown>;
  };
}

/** An AbortSignal cannot be cloned, so the caller's deadline is carried over. */
function cloneOptions<T extends IssueOptions>(options: T): T {
  assertIssueObject(options, "options");
  const { abortSignal, ...rest } = options;
  return {
    ...(structuredClone(rest) as T),
    ...(abortSignal === undefined ? {} : { abortSignal }),
  };
}

function validateOptions(options: IssueOptions) {
  assertIssueObject(options, "options");
  assertIssueKeys(
    options,
    [
      "representedTaxId",
      "forceRefresh",
      "include",
      "idempotencyKey",
      "service",
      "number",
      "abortSignal",
    ],
    "options"
  );
  if (
    options.abortSignal !== undefined &&
    (typeof options.abortSignal !== "object" ||
      options.abortSignal === null ||
      typeof options.abortSignal.aborted !== "boolean" ||
      typeof options.abortSignal.addEventListener !== "function")
  ) {
    throw new ArcaInputError("options.abortSignal must be an AbortSignal.", {
      code: "ARCA_INPUT_INVALID_VALUE",
      field: "options.abortSignal",
    });
  }
  if (
    options.service !== undefined &&
    options.service !== "wsfe" &&
    options.service !== "wsmtxca"
  ) {
    throw new ArcaInputError("Unknown fiscal service", {
      code: "ARCA_INPUT_INVALID_VALUE",
      field: "options.service",
    });
  }
  if (
    options.number !== undefined &&
    (!Number.isSafeInteger(options.number) ||
      options.number < 1 ||
      options.number > 99_999_999)
  ) {
    throw new ArcaInputError("Invalid reserved number", {
      code: "ARCA_INPUT_INVALID_VALUE",
      field: "options.number",
    });
  }
  if (options.representedTaxId !== undefined) {
    issueDocumentNumber(
      options.representedTaxId,
      "options.representedTaxId",
      11,
      11
    );
  }
  if (
    options.forceRefresh !== undefined &&
    typeof options.forceRefresh !== "boolean"
  ) {
    throw new ArcaInputError("options.forceRefresh must be a boolean.", {
      code: "ARCA_INPUT_INVALID_VALUE",
      field: "options.forceRefresh",
    });
  }
  if (options.include !== undefined) {
    assertIssueObject(options.include, "options.include");
    assertIssueKeys(
      options.include,
      ["request", "rawResponse"],
      "options.include"
    );
    for (const field of ["request", "rawResponse"] as const) {
      if (
        options.include[field] !== undefined &&
        typeof options.include[field] !== "boolean"
      ) {
        throw new ArcaInputError(
          `options.include.${field} must be a boolean.`,
          {
            code: "ARCA_INPUT_INVALID_VALUE",
            field: `options.include.${field}`,
          }
        );
      }
    }
  }
}

function replayEvidence(
  service: "wsfe" | "wsmtxca" = "wsfe"
): RecoveryInput["attempt"] {
  return {
    kind: "indeterminate",
    service,
    operation: service === "wsfe" ? "FECAESolicitar" : "autorizarComprobante",
    reason: "incomplete_response",
    results: {},
    errors: [],
    observations: [],
  };
}

async function issueCreditNote(
  wsfe: IssueWsfeService,
  input: CreditNoteInput | PeriodNoteInput,
  inputOptions: IssueOptions,
  context?: StoreContext,
  kind: "creditNote" | "debitNote" = "creditNote",
  select?: SelectService
): Promise<IssueOutcome<IssueOptions>> {
  const options = cloneOptions(inputOptions);
  validateOptions(options);
  validateKeyStore(options, context);
  // Copy before the first await: caller mutation must not change the reservation.
  assertIssueObject(input, "input");
  const note =
    "associatedPeriod" in input && !("for" in input)
      ? structuredClone(input)
      : assertCreditNoteInput(input as CreditNoteInput, kind);
  if (kind === "debitNote" && "all" in note && note.all) {
    throw new ArcaInputError("Debit notes require explicit items", {
      code: "ARCA_INPUT_INVALID_VALUE",
      field: "items",
    });
  }
  return await runOperation(
    wsfe,
    kind,
    note,
    () => prepareNote(wsfe, note, options, context, kind),
    options,
    context,
    select
  );
}
async function previewNote(
  wsfe: IssueWsfeService,
  input: CreditNoteInput | PeriodNoteInput,
  inputOptions: PreviewOptions,
  context: StoreContext | undefined,
  kind: "creditNote" | "debitNote"
): Promise<NotePreview<IssuanceService>> {
  const options = cloneOptions(inputOptions);
  assertIssueKeys(
    options,
    ["representedTaxId", "service", "forceRefresh", "abortSignal"],
    "options"
  );
  const prepared = withinDateWindow(
    await prepareNote(wsfe, input, options, context, kind),
    options
  );
  return {
    ...toPreview(prepared, options),
    ...(prepared.originals === undefined
      ? {}
      : { originals: prepared.originals }),
  };
}

async function prepareNote(
  wsfe: IssueWsfeService,
  input: CreditNoteInput | PeriodNoteInput,
  options: IssueOptions,
  context: StoreContext | undefined,
  kind: "creditNote" | "debitNote"
): Promise<Prepared & { originals?: readonly VoucherSummary[] }> {
  validateOptions(options);
  assertIssueObject(input, "input");
  if ("associatedPeriod" in input && !("for" in input)) {
    return preparePeriodNote(input, options, kind);
  }
  const note = assertCreditNoteInput(input as CreditNoteInput, kind);
  if (kind === "debitNote" && note.all) {
    throw new ArcaInputError("Debit notes require explicit items", {
      code: "ARCA_INPUT_INVALID_VALUE",
    });
  }
  const targets = creditNoteTargets(note);
  validateFceAssociations(note, targets, options.service ?? "wsfe");
  validateNoteService(targets, options);
  const originals: WsfeVoucherInfo[] = [];
  for (const target of targets) {
    originals.push(await lookupOriginal(wsfe, target, options));
  }
  const [firstOriginal] = originals;
  const prepared: Prepared =
    note.all === true
      ? deriveWsfeFullCreditNote(firstOriginal as WsfeVoucherInfo, note)
      : deriveWsfePartialCreditNote(originals, note, new Date(), kind);
  if (note.all === true) {
    // A full note mirrors the original, lines included, as ARCA returned them.
    const mirrored = (firstOriginal as { lines?: IssuanceHeader["lines"] })
      .lines;
    if (mirrored !== undefined) {
      prepared.data.authorizedLines = structuredClone(mirrored);
    }
  } else {
    attachLines(prepared, options);
  }
  if (voucherFamily(prepared.data.voucherType).family === "fce") {
    const taxId = options.representedTaxId ?? context?.taxId;
    if (!taxId) {
      throw new ArcaInputError("FCE association requires the issuer tax ID", {
        code: "ARCA_INPUT_MISSING_FIELD",
        field: "representedTaxId",
      });
    }
    for (const associated of prepared.data.associatedVouchers ?? []) {
      associated.taxId = String(taxId);
    }
  }
  validatePrepared(prepared, options);
  return { ...prepared, originals: originals.map(toVoucherSummary) };
}

/** A note has its original's class, so refuse class C before any lookup. */
function validateNoteService(
  targets: readonly VoucherCoordinates[],
  options: IssueOptions
): void {
  if (options.service !== "wsmtxca") {
    return;
  }
  for (const target of targets) {
    if ([3, 8, 13].includes(target.voucherType)) {
      throw new ArcaInputError(
        "WSMTXCA notes require an invoice or debit note original.",
        {
          code: "ARCA_INPUT_INVALID_VALUE",
          field: "input.for.voucherType",
          expected: "a supported invoice or debit note",
        }
      );
    }
    assertWsmtxcaVoucherType(target.voucherType);
  }
}

/** Provider rules differ for FCE notes; ordinary multi-original notes remain valid. */
function validateFceAssociations(
  note: CreditNoteInput,
  targets: readonly VoucherCoordinates[],
  service: IssuanceService
): void {
  const fceTargets = targets.filter(
    (target) => voucherFamily(target.voucherType).family === "fce"
  );
  if (fceTargets.length === 0) {
    return;
  }
  const nonAnnulment = normalizedFceAnnulment(note) === false;
  if ((service === "wsmtxca" || nonAnnulment) && targets.length !== 1) {
    throw new ArcaInputError(
      service === "wsmtxca"
        ? "WSMTXCA FCE notes require exactly one associated original."
        : "Non-annulment FCE notes require exactly one associated invoice.",
      {
        code: "ARCA_INPUT_INVALID_VALUE",
        field: "input.for",
        expected: "one FCE original",
      }
    );
  }
  const [target] = targets;
  if (
    nonAnnulment &&
    target !== undefined &&
    voucherFamily(target.voucherType).types[0] !== target.voucherType
  ) {
    throw new ArcaInputError(
      "Non-annulment FCE notes must be associated to an FCE invoice.",
      {
        code: "ARCA_INPUT_INVALID_VALUE",
        field: "input.for.voucherType",
        expected: "an FCE invoice type",
      }
    );
  }
}

const SEQUENCE_BOUNDS = [
  ["salesPoint", 99_999],
  ["voucherType", 999],
] as const;
const LOOKUP_BOUNDS = [...SEQUENCE_BOUNDS, ["number", 99_999_999]] as const;

function assertBounds<K extends string>(
  value: Record<K, number>,
  bounds: readonly (readonly [K, number])[],
  field: string,
  method: string
): void {
  for (const [key, max] of bounds) {
    if (
      !Number.isSafeInteger(value[key]) ||
      value[key] < 1 ||
      value[key] > max
    ) {
      throw new ArcaInputError(
        `${method} requires ${field}.${key} to be an integer from 1 through ${max}.`,
        { code: "ARCA_INPUT_INVALID_VALUE", field: `${field}.${key}` }
      );
    }
  }
}

function assertLookup(voucher: VoucherCoordinates, options: PreviewOptions) {
  assertIssueKeys(
    options,
    ["representedTaxId", "service", "forceRefresh", "abortSignal"],
    "options",
    "lookup()"
  );
  assertIssueObject(voucher, "voucher");
  assertIssueKeys(
    voucher,
    ["salesPoint", "voucherType", "number"],
    "voucher",
    "lookup()"
  );
  assertBounds(voucher, LOOKUP_BOUNDS, "voucher", "lookup()");
}

function assertSequence(
  sequence: Omit<VoucherCoordinates, "number">,
  options: PreviewOptions
) {
  assertIssueKeys(
    options,
    ["representedTaxId", "service", "forceRefresh", "abortSignal"],
    "options",
    "lastAuthorized()"
  );
  assertIssueObject(sequence, "sequence");
  assertIssueKeys(
    sequence,
    ["salesPoint", "voucherType"],
    "sequence",
    "lastAuthorized()"
  );
  assertBounds(sequence, SEQUENCE_BOUNDS, "sequence", "lastAuthorized()");
}

async function lookupVoucher(
  wsfe: IssueWsfeService,
  voucher: VoucherCoordinates,
  inputOptions: PreviewOptions
): Promise<VoucherSummary | null> {
  const options = cloneOptions(inputOptions);
  assertLookup(voucher, options);
  const found = await wsfe.lookupVoucher({
    representedTaxId: options.representedTaxId,
    forceRefresh: options.forceRefresh,
    ...(options.abortSignal === undefined
      ? {}
      : { abortSignal: options.abortSignal }),
    salesPoint: voucher.salesPoint,
    voucherType: voucher.voucherType,
    number: voucher.number,
  });
  if (found.kind === "not_found") {
    return null;
  }
  if (
    found.voucher.salesPoint !== voucher.salesPoint ||
    found.voucher.voucherType !== voucher.voucherType ||
    found.voucher.voucherNumber !== voucher.number
  ) {
    throw new ArcaServiceError(
      "ARCA returned a voucher with other coordinates than the one requested",
      { service: found.service, operation: found.operation }
    );
  }
  return toVoucherSummary(found.voucher);
}

async function lastAuthorizedNumber(
  wsfe: IssueWsfeService,
  sequence: Omit<VoucherCoordinates, "number">,
  inputOptions: PreviewOptions
): Promise<number> {
  const options = cloneOptions(inputOptions);
  assertSequence(sequence, options);
  // WSMTXCA's adapter answers "next" from its "last", so one subtraction serves both.
  const next = await wsfe.getNextVoucherNumber({
    representedTaxId: options.representedTaxId,
    forceRefresh: options.forceRefresh,
    ...(options.abortSignal === undefined
      ? {}
      : { abortSignal: options.abortSignal }),
    salesPoint: sequence.salesPoint,
    voucherType: sequence.voucherType,
  });
  return next - 1;
}

/** One read of one original, checked against the coordinates that asked for it. */
async function lookupOriginal(
  wsfe: IssueWsfeService,
  target: VoucherCoordinates,
  options: IssueOptions
): Promise<WsfeVoucherInfo> {
  const original = await wsfe.lookupVoucher({
    representedTaxId: options.representedTaxId,
    forceRefresh: options.forceRefresh,
    ...(options.abortSignal === undefined
      ? {}
      : { abortSignal: options.abortSignal }),
    ...target,
  });
  if (original.kind !== "found") {
    throw new ArcaInputError(
      "issueCreditNote failed: original voucher not found",
      { code: "ARCA_INPUT_INVALID_VALUE", field: "input.for" }
    );
  }
  if (
    original.voucher.salesPoint !== target.salesPoint ||
    original.voucher.voucherType !== target.voucherType ||
    original.voucher.voucherNumber !== target.number
  ) {
    throw new ArcaInputError(
      "Original lookup coordinates do not match input.for",
      { code: "ARCA_INPUT_INVALID_VALUE", field: "input.for" }
    );
  }
  return original.voucher;
}

function preparePeriodNote(
  input: PeriodNoteInput,
  options: IssueOptions,
  kind: "creditNote" | "debitNote"
): Prepared {
  const { associatedPeriod, ...invoice } = input;
  assertIssueObject(associatedPeriod, "associatedPeriod");
  assertIssueKeys(associatedPeriod, ["from", "to"], "associatedPeriod");
  if (
    normalizeWsfeDateInput(associatedPeriod.from, "associatedPeriod.from") >
    normalizeWsfeDateInput(associatedPeriod.to, "associatedPeriod.to")
  ) {
    throw new ArcaInputError("Associated period starts after its end", {
      code: "ARCA_INPUT_INVALID_VALUE",
      field: "associatedPeriod",
    });
  }
  const prepared = prepareInvoice(invoice, options);
  const family = voucherFamily(prepared.data.voucherType);
  if (family.family === "fce") {
    throw new ArcaInputError("FCE notes require an associated invoice", {
      code: "ARCA_INPUT_INVALID_VALUE",
      field: "associatedPeriod",
    });
  }
  prepared.data.voucherType = family.types[
    kind === "creditNote" ? 2 : 1
  ] as number;
  prepared.data.associatedPeriod = {
    startDate: associatedPeriod.from,
    endDate: associatedPeriod.to,
  };
  normalizeWsfeVoucherInput(prepared.data);
  validatePrepared(prepared, options);
  return prepared;
}

function requestEvidence(
  data: IssuanceHeader,
  number: number | undefined,
  options: IssueOptions
): { request?: IssueRequest<IssuanceService> } {
  return options.include?.request === true
    ? {
        request:
          options.service === "wsmtxca" ? wsmtxcaRequest(data, number) : data,
      }
    : {};
}

async function recoverOperation(
  select: (options: IssueOptions) => IssueWsfeService,
  key: string,
  inputOptions: RecoveryOptions,
  context?: StoreContext,
  /** The reservation recover() already read; `undefined` reads it here. */
  read?: string | null
): Promise<IssueOutcome<IssueOptions>> {
  const options = cloneOptions(inputOptions);
  assertIssueObject(options, "options");
  assertIssueKeys(
    options,
    ["representedTaxId", "forceRefresh", "include", "abortSignal"],
    "options"
  );
  validateOptions(options);
  validateKeyStore({ ...options, idempotencyKey: key }, context);
  const scope = keyScope(context, key);
  const { store, environment, taxId } = scope;
  const json =
    read === undefined
      ? await storeCall(() => store.get(attemptKey(environment, taxId, key)))
      : read;
  if (json === null) {
    throw new ArcaInputError("No reservation exists for this idempotency key", {
      code: "ARCA_INPUT_RESERVATION_NOT_FOUND",
      field: "idempotencyKey",
    });
  }
  const record = readRecord(json);
  if (
    options.representedTaxId !== undefined &&
    String(options.representedTaxId) !== (record.representedTaxId ?? taxId)
  ) {
    throw new ArcaInputError(
      "Reservation belongs to another represented taxpayer",
      { code: "ARCA_INPUT_IDEMPOTENCY_MISMATCH" }
    );
  }
  // A retry of this key resends under the sequence lock. Holding it keeps the
  // rejection this call reads true until its lookup answers.
  return await consultKey(
    scope,
    record,
    false,
    select,
    options,
    async (current) => {
      // A rejected key never wrote its number. Without the lock, a retry may
      // have written it since, so that presumption is answered, never kept.
      const rejected = current.rejectedAt !== undefined;
      return await recordConflict(
        store,
        settledKey(environment, taxId, key),
        await consultReservation(select, current, options, taxId, rejected),
        !rejected || store.withLock !== undefined
      );
    }
  );
}

/** The store a keyed call needs, once validateKeyStore has required it. */
function keyScope(
  context: StoreContext | undefined,
  idempotencyKey: string
): KeyScope {
  if (!context?.store) {
    throw new ArcaConfigurationError("idempotencyKey requires a store.");
  }
  return {
    store: context.store,
    environment: context.environment,
    taxId: context.taxId,
    idempotencyKey,
  };
}

/**
 * Consults one reservation without ever writing to ARCA: the read-only path
 * `recover()` uses, and the one the sequence barrier runs for a claim whose
 * fate nobody recorded.
 */
function consultReservation(
  select: SelectService,
  record: ArcaAttemptRecord,
  options: RecoveryOptions,
  taxId: string,
  strangerAtNumber = false
): Promise<IssueOutcome<IssueOptions>> {
  const storedOptions = {
    ...options,
    service: record.service ?? ("wsfe" as const),
    representedTaxId: record.representedTaxId,
  };
  const prepared = preparedFromRecord(record);
  const attempted = {
    salesPoint: record.salesPoint,
    voucherType: record.voucherType,
    number: record.number,
  };
  return recoverInvoice({
    wsfe: select(storedOptions),
    service: storedOptions.service,
    auth: storedOptions,
    data: prepared.data,
    strangerAtNumber,
    attempted,
    attempt: replayEvidence(storedOptions.service),
    includeRawResponse: options.include?.rawResponse === true,
    includedRequest: requestEvidence(
      prepared.data,
      record.number,
      storedOptions
    ),
    voucher: (cae, caeExpiry, lookup) =>
      issuedVoucher(
        {
          attempted,
          voucherClass: prepared.voucherClass,
          data: prepared.data,
          amounts: prepared.amounts,
          taxId: record.representedTaxId ?? taxId,
        },
        cae,
        caeExpiry,
        lookup
      ),
  });
}

/** The issuer's CUIT for this call: the represented one, else the client's. */
function issuerTaxId(
  options: IssueOptions,
  context: StoreContext | undefined
): string | undefined {
  return options.representedTaxId === undefined
    ? context?.taxId
    : String(options.representedTaxId);
}

/**
 * What the caller keeps: ISO dates, minor-unit money and the QR every printed
 * voucher must carry. The request keeps ARCA's own shape.
 */
function issuedVoucher(
  {
    attempted,
    voucherClass,
    data,
    amounts,
    taxId,
  }: {
    attempted: VoucherCoordinates;
    voucherClass: VoucherClass;
    data: IssuanceHeader;
    amounts: IssueAmounts;
    taxId: string | undefined;
  },
  cae: string,
  caeExpiry: string,
  lookup?: VoucherSummary
): IssuedVoucher {
  const date = toIsoDate(data.voucherDate) ?? data.voucherDate;
  const qr = voucherQr({ attempted, data, taxId, date, cae });
  return {
    ...attempted,
    voucherClass,
    date,
    header: fiscalHeader(data, lookup),
    cae,
    caeExpiry: toIsoDate(caeExpiry) ?? caeExpiry,
    amounts,
    totals: voucherTotals(data),
    ...qr,
  };
}

/**
 * The sent request's money in minor units. A recovered voucher only answers
 * authorized after its identity matched ARCA's record, so the request is the
 * authorized money. Runs after the fiscal write on values validated before it.
 */
function voucherTotals(data: IssuanceHeader): VoucherTotals {
  const minor = (value: number | undefined, field: string) =>
    Number(normalizeArcaAmountToMinorUnits(value ?? 0, field));
  return {
    total: minor(data.totalAmount, "totalAmount"),
    netTaxed: minor(data.netAmount, "netAmount"),
    untaxed: minor(data.nonTaxableAmount, "nonTaxableAmount"),
    exempt: minor(data.exemptAmount, "exemptAmount"),
    vat: minor(data.vatAmount, "vatAmount"),
    otherTaxes: minor(data.taxAmount, "taxAmount"),
    vatRates: (data.vatRates ?? []).map((row) => {
      const rate = vatRatePercent(row.id);
      return {
        id: row.id,
        ...(rate === undefined ? {} : { rate }),
        base: minor(row.baseAmount, "vatRates.baseAmount"),
        amount: minor(row.amount, "vatRates.amount"),
      };
    }),
    taxes: (data.taxes ?? []).map((tax) => ({
      id: tax.id,
      ...(tax.description === undefined
        ? {}
        : { description: tax.description }),
      base: minor(tax.baseAmount, "taxes.baseAmount"),
      rate: tax.rate,
      amount: minor(tax.amount, "taxes.amount"),
    })),
  };
}

/**
 * Project the already-derived request into the stable public header. On a
 * matching recovery, valid normalized provider values win; the durable sent
 * request fills fields ARCA omitted. This performs no I/O and no derivation.
 */
function fiscalHeader(
  data: IssuanceHeader,
  lookup?: VoucherSummary
): FiscalHeader {
  const sent = normalizeWsfeVoucherInput(data);
  const header: FiscalHeader = {
    concept: (lookup?.concept ?? sent.concept) as FiscalHeader["concept"],
    documentType: lookup?.documentType ?? sent.documentType,
    documentNumber: String(lookup?.documentNumber ?? sent.documentNumber),
    receiverVatConditionId:
      lookup?.receiverVatConditionId ?? sent.receiverVatConditionId,
    currencyId: lookup?.currencyId ?? sent.currencyId,
  };
  const exchangeRate = lookup?.exchangeRate ?? sent.exchangeRate;
  if (exchangeRate !== undefined) {
    header.exchangeRate = serializeArcaExchangeRate(
      exchangeRate,
      "exchangeRate"
    );
  }
  for (const field of [
    "serviceStartDate",
    "serviceEndDate",
    "paymentDueDate",
  ] as const) {
    const date = toIsoDate(lookup?.[field]) ?? toIsoDate(sent[field]);
    if (date !== undefined) {
      header[field] = date;
    }
  }
  return header;
}

/**
 * Runs after the fiscal write, so it never throws: the request was validated
 * before the write and only the CAE comes from the provider.
 */
function voucherQr({
  attempted,
  data,
  taxId,
  date,
  cae,
}: {
  attempted: VoucherCoordinates;
  data: IssuanceHeader;
  taxId: string | undefined;
  date: string;
  cae: string;
}): Pick<IssuedVoucher, "qr" | "qrPayload"> {
  if (taxId === undefined) {
    return {};
  }
  try {
    const qrPayload = arcaQrPayload({
      taxId,
      ...attempted,
      date,
      total: Number(
        normalizeArcaAmountToMinorUnits(data.totalAmount, "totalAmount")
      ),
      currency: data.currencyId,
      ...(data.exchangeRate === undefined
        ? {}
        : { exchangeRate: data.exchangeRate }),
      cae,
      document: { type: data.documentType, number: data.documentNumber },
    });
    return { qr: qrUrlForPayload(qrPayload), qrPayload };
  } catch {
    return {};
  }
}

type SequenceBarrier = {
  store: ArcaStore;
  environment: ArcaEnvironment;
  taxId: string;
  sequence: string;
  /** The taxpayer whose numbering the sequence follows. */
  sequenceTaxId: string;
  select: SelectService;
  options: IssueOptions;
  /** The request the claim behind this barrier would send. */
  contender: IssuanceHeader;
  supersededBy: string;
  readNext: () => Promise<number>;
};
/** Either the sequence is free, with the number already read, or it is held. */
type BarrierResult =
  | { blocked: IssueOutcome<IssueOptions> }
  | { reserved?: number };

/**
 * Holds the sequence while the last claim on it is unresolved. A claim ARCA
 * already reported, a rejected reservation and a recorded conflict clear it.
 * An empty number clears it only for a claim that would write that same
 * number, once the sequence proves it never moved: then the old key is
 * recorded as superseded, so its own retry can never take the number this
 * call is about to write. A claim with the same fiscal data never takes it:
 * the old request may still land there, and nothing in ARCA's record would
 * say whose voucher it is. It waits until the old key settles, unless ARCA
 * rejected a retry of that key. A lookup that cannot answer writes nothing at
 * all.
 */
async function runSequenceBarrier({
  store,
  environment,
  taxId,
  sequence,
  sequenceTaxId,
  select,
  options,
  contender,
  supersededBy,
  readNext,
}: SequenceBarrier): Promise<BarrierResult> {
  const json = await storeCall(() => store.get(sequence));
  if (json === null) {
    return {};
  }
  const claimed = readSequenceRecord(json);
  if (claimed.resolvedAt !== undefined) {
    return {};
  }
  // The claim may belong to another issuer representing the same taxpayer: its
  // reservation and settled record live under that issuer's CUIT.
  const owner = claimed.issuerTaxId ?? taxId;
  const settled = settledKey(environment, owner, claimed.key);
  if ((await storeCall(() => store.get(settled))) !== null) {
    return {};
  }
  const reservation = await storeCall(() =>
    store.get(attemptKey(environment, owner, claimed.key))
  );
  if (reservation === null) {
    // The marker is written before the reservation: a key without one never
    // put its number in a record, let alone submitted it.
    return {};
  }
  // The reservation, not the marker, is the evidence: it names the number the
  // consultation checks and a superseded record repeats.
  const record = readRecord(reservation);
  if (record.rejectedAt !== undefined) {
    // The claim stopped before resolving its marker, but ARCA's rejection is
    // recorded: that key's retry treats any voucher at its number as foreign.
    return {};
  }
  const blocked: BarrierResult = {
    blocked: withheld(
      record,
      { kind: "blocked", by: claimed.key, byTaxId: owner },
      options
    ),
  };
  const outcome = await recordConflict(
    store,
    settled,
    await consultReservation(
      select,
      // This call's certificate may not be the one that claimed. Without a
      // represented CUIT, it would read its own numbering instead of the one
      // the claim advanced.
      {
        ...record,
        representedTaxId: record.representedTaxId ?? sequenceTaxId,
      },
      {
        forceRefresh: options.forceRefresh,
        ...(options.abortSignal === undefined
          ? {}
          : { abortSignal: options.abortSignal }),
      },
      owner
    )
  );
  if (outcome.kind === "authorized" || outcome.kind === "conflict") {
    return {};
  }
  if (outcome.kind !== "indeterminate" || outcome.lookup.kind !== "not_found") {
    return blocked;
  }
  if (
    record.retryRejectedAt === undefined &&
    indistinguishable(record, contender, options)
  ) {
    return blocked;
  }
  // The consultation saw nothing. Only a claim that would write this same
  // number may take it over, and only the sequence itself proves it free: if
  // ARCA already moved past it, a write this lookup could not see is out there
  // and nothing may be superseded.
  if (options.number !== undefined && options.number !== record.number) {
    return blocked;
  }
  const next = await readNext();
  if (next !== record.number) {
    return blocked;
  }
  await storeCall(() =>
    store.add(
      settled,
      JSON.stringify({
        v: 1,
        kind: "superseded",
        number: record.number,
        by: supersededBy,
        byTaxId: taxId,
        settledAt: new Date().toISOString(),
      } satisfies ArcaSettledRecord)
    )
  );
  return { reserved: next };
}

/**
 * Whether a voucher ARCA authorizes for one request could pass for the other's.
 * It runs the comparison recovery runs, with each request standing in for the
 * voucher: only a proven difference tells two sales apart.
 */
function indistinguishable(
  record: ArcaAttemptRecord,
  contender: IssuanceHeader,
  options: IssueOptions
): boolean {
  const { number } = record;
  if (record.service === "wsmtxca" && options.service === "wsmtxca") {
    return (
      matchWsmtxcaDetails(
        record.sent,
        number,
        wsmtxcaRequest(contender, number).comprobanteCAERequest
      ) !== "conflict"
    );
  }
  const differs = (sent: IssuanceHeader, other: IssuanceHeader) => {
    const match = matchWsfeVoucherIdentity(sent, number, {
      ...other,
      exchangeRate:
        other.exchangeRate === undefined
          ? undefined
          : Number(other.exchangeRate),
      documentNumber: String(other.documentNumber),
      voucherNumber: number,
      raw: {},
    });
    return !match.matches && match.evidence === "conflict";
  };
  // A list only one request carries reads as missing from one side and as a
  // difference from the other.
  return !(differs(record.sent, contender) || differs(contender, record.sent));
}

function readSequenceRecord(json: string): ArcaSequenceRecord {
  try {
    const record = JSON.parse(json) as ArcaSequenceRecord;
    if (
      record?.v !== 1 ||
      typeof record.key !== "string" ||
      (record.issuerTaxId !== undefined &&
        typeof record.issuerTaxId !== "string") ||
      !Number.isSafeInteger(record.number)
    ) {
      throw new Error("Invalid sequence structure");
    }
    return record;
  } catch (cause) {
    throw new ArcaConfigurationError(
      "Invalid ARCA sequence record; delete the sequence key to resume.",
      { cause }
    );
  }
}
