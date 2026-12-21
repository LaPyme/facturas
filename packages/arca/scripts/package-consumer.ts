import {
  ArcaAuthenticationError,
  ArcaInputError,
  type ArcaInputErrorCode,
  buildVoucherDocument,
  createArcaClient,
  type IssuedVoucher,
  type IssuePreview,
  isArcaAuthenticationError,
  type NotePreview,
  type VoucherDocumentAdjustment,
  type VoucherDocumentInput,
  type VouchersService,
  type WsfeAuthorizationOutcome,
  type WsfeIssueInput,
  type WsfeVoucherInput,
} from "facturas";
import { ARCA_CURRENCY_IDS, ISO_CURRENCIES } from "facturas/constants";
import {
  ArcaAuthenticationError as SubpathAuthenticationError,
  ArcaInputError as SubpathInputError,
} from "facturas/errors";
import {
  createFakeArca,
  type FakeArca,
  type LostRequest,
} from "facturas/testing";
import type {
  WsfeIssueInput as SubpathIssueInput,
  WsfeVoucherInput as SubpathVoucherInput,
} from "facturas/wsfe";

export function printedAdjustmentsConsumerContract(
  voucher: IssuedVoucher,
  issuer: VoucherDocumentInput["issuer"]
) {
  const adjustments = [
    { label: "Ajuste por redondeo", amount: { 5: -55, 4: 5 } },
  ] as const satisfies readonly VoucherDocumentAdjustment[];
  const doc = buildVoucherDocument({
    voucher,
    issuer,
    saleConditions: "Contado",
    items: [{ description: "Artículo", gross: 12_100, vat: 21 }],
    adjustments,
  });
  doc.totals.adjustments?.[0]?.amount satisfies number | undefined;
  doc.totals.adjustment satisfies number;
}

// The transport modules take the provider request as it goes on the wire.
const transportInput: WsfeVoucherInput = {
  salesPoint: 1,
  voucherType: 6,
  concept: 1,
  documentType: 99,
  documentNumber: 0,
  receiverVatConditionId: 5,
  voucherDate: "2026-09-02",
  totalAmount: 121,
  netAmount: 100,
  vatAmount: 21,
  exemptAmount: 0,
  nonTaxableAmount: 0,
  taxAmount: 0,
  currencyId: ARCA_CURRENCY_IDS[ISO_CURRENCIES.ARS],
  exchangeRate: "1",
  vatRates: [{ id: 5, baseAmount: 100, amount: 21 }],
};
const subpathTransportInput: SubpathVoucherInput = transportInput;
const authorizationInput: WsfeIssueInput = {
  data: transportInput,
  voucherNumber: 1,
};
const subpathAuthorizationInput: SubpathIssueInput = {
  data: subpathTransportInput,
  voucherNumber: 2,
};
const inputError = new ArcaInputError("invalid date", {
  code: "ARCA_INPUT_INVALID_DATE",
  field: "voucherDate",
});
const missingReservationCode: ArcaInputErrorCode =
  "ARCA_INPUT_RESERVATION_NOT_FOUND";
const authenticationError = new ArcaAuthenticationError(
  "authentication rejected",
  {
    reason: "invalid_token",
    service: "wsfe",
    operation: "FECAESolicitar",
    providerCode: 600,
  }
);
const outcome: WsfeAuthorizationOutcome = {
  kind: "indeterminate",
  service: "wsfe",
  operation: "FECAESolicitar",
  results: {},
  errors: [],
  observations: [],
  reason: "authentication_rejected",
  authentication: {
    code: "ARCA_AUTHENTICATION_ERROR",
    reason: "invalid_token",
    providerCode: "600",
  },
};

export const packageConsumerContract = {
  createArcaClient,
  authorizationInput,
  subpathAuthorizationInput,
  inputError,
  missingReservationCode,
  authenticationError,
  outcome,
  isArcaAuthenticationError,
  SubpathAuthenticationError,
  SubpathInputError,
  arcaCurrencyId: ARCA_CURRENCY_IDS.ARS,
};

// Compiled against the built package (not source path aliases).
export async function facadeConsumerContract(
  client: ReturnType<typeof createArcaClient>
) {
  const input = {
    issuer: "responsable_inscripto" as const,
    salesPoint: 1,
    to: { condition: "consumidor_final" as const },
    items: [{ gross: 12_100, vat: 21 as const }],
  };
  // @ts-expect-error A non-RI issuer cannot provide VAT items.
  await client.issue({ ...input, issuer: "monotributo" });
  // @ts-expect-error An RI issuer cannot provide amount items.
  await client.issue({ ...input, items: [{ amount: 10_000 }] });
  await client.issue({
    ...input,
    // @ts-expect-error Mixed gross and net on one item is not an accepted union member.
    items: [{ gross: 100, net: 100, vat: 21 }],
  });

  const result = await client.issue(input);
  // @ts-expect-error The exact request is opt-in.
  result.request;
  switch (result.kind) {
    case "authorized":
      await client.issueCreditNote({ for: result.voucher, all: true });
      result.voucher.cae satisfies string;
      result.voucher.amounts.vatAdjustment satisfies number;
      if (result.recoveredByMatch) {
        result.attempt.reason satisfies string;
        result.lookup.number satisfies number;
        // @ts-expect-error Raw evidence is absent by default.
        result.lookup.rawResponse;
      } else {
        result.authorization.cae satisfies string;
        // @ts-expect-error Raw evidence is absent by default.
        result.authorization.rawResponse;
      }
      break;
    case "rejected":
      result.issues satisfies { message: string }[];
      result.attempted.number satisfies number;
      break;
    case "indeterminate":
      result.attempt.reason satisfies string;
      if (result.lookup.kind === "failed") {
        result.lookup.error.message satisfies string;
      }
      break;
    case "conflict":
      result.found.number satisfies number;
      result.reason satisfies string;
      break;
    default:
      result satisfies never;
  }
  const included = await client.issue(input, {
    include: { request: true, rawResponse: true },
  });
  included.request satisfies WsfeVoucherInput;
  if (included.kind === "authorized") {
    if (included.recoveredByMatch) {
      included.lookup.rawResponse satisfies Record<string, unknown> | undefined;
      included.attempt.rawResponse satisfies
        | Record<string, unknown>
        | undefined;
    } else {
      included.authorization.rawResponse satisfies
        | Record<string, unknown>
        | undefined;
    }
  }
  return result;
}

export function previewConsumerContract(
  client: ReturnType<typeof createArcaClient>
) {
  const previewInput = {
    issuer: "responsable_inscripto" as const,
    salesPoint: 1,
    to: { condition: "consumidor_final" as const },
    items: [{ gross: 12_100, vat: 21 as const }],
  };
  // preview() is synchronous: the value is the request, never a promise.
  const preview: IssuePreview = client.preview(previewInput, {
    representedTaxId: "20304050607",
  });
  const request: WsfeVoucherInput = preview.request;
  preview.amounts.sentTotal satisfies number;
  preview.voucherClass satisfies "A" | "B" | "C";
  preview.voucherType satisfies number;
  // @ts-expect-error preview() returns a value, so it has no promise members.
  preview.then;
  // @ts-expect-error preview() writes nothing, so it takes no idempotency key.
  client.preview(previewInput, { idempotencyKey: "preview" });
  // @ts-expect-error A non-RI issuer cannot provide VAT items to preview().
  client.preview({ ...previewInput, issuer: "monotributo" });
  // @ts-expect-error The declared VouchersService widening requires preview.
  const mockWithoutPreview: VouchersService = {
    issue: client.issue,
    issueCreditNote: client.issueCreditNote,
  };
  mockWithoutPreview.issue satisfies VouchersService["issue"];
  return request;
}

export async function creditNoteConsumerContract(
  client: ReturnType<typeof createArcaClient>
) {
  // @ts-expect-error cancel() was removed in 0.10; use issueCreditNote().
  client.cancel;
  // @ts-expect-error The declared VouchersService widening requires issueCreditNote.
  const oldMock: VouchersService = {
    issue: client.issue,
    preview: client.preview,
  };
  oldMock.issue satisfies VouchersService["issue"];

  // A literal domestic type keeps the domestic result types.
  const target = { salesPoint: 1, voucherType: 6, number: 1 } as const;
  // A voucher type that is only `number` may hold 19 to 21 at run time, so
  // its result may be an export one until narrowed.
  const stored: { salesPoint: number; voucherType: number; number: number } =
    target;
  const either = await client.issueCreditNote({ for: stored, all: true });
  if ("service" in either) {
    either.service satisfies "wsfex";
  } else if (either.kind === "authorized") {
    either.voucher.header.documentNumber satisfies string;
  }
  const exported = await client.issueCreditNote({
    for: { salesPoint: 5, voucherType: 19, number: 1 },
    all: true,
  });
  if (exported.kind === "authorized") {
    exported.voucher.voucherClass satisfies "E";
  }
  const linkedPreviewInput = {
    for: target,
    items: [{ amount: 100 }],
  } as const;
  const linkedPreview: NotePreview =
    await client.previewCreditNote(linkedPreviewInput);
  linkedPreview.originals?.[0]?.cae satisfies string | undefined;
  linkedPreview.originals?.[0]?.totalAmount satisfies number | undefined;
  // A note against several originals reads every one of them.
  const manyPreview = await client.previewCreditNote({
    for: [target, { ...target, number: 2 }],
    items: [{ amount: 100 }],
  });
  manyPreview.originals?.length satisfies number | undefined;
  // all: true against several originals is refused at runtime, before any I/O.
  await client.issueCreditNote({ for: [target], all: true });
  const periodPreview = await client.previewCreditNote({
    issuer: "responsable_inscripto",
    salesPoint: 1,
    to: { condition: "responsable_inscripto", cuit: "20123456789" },
    items: [{ net: 10_000, vat: 21 }],
    associatedPeriod: { from: "20260901", to: "20260930" },
  });
  periodPreview.originals satisfies readonly object[] | undefined;
  // @ts-expect-error A credit note needs exactly one mode: items, amounts or all: true.
  await client.issueCreditNote({ for: target });
  await client.issueCreditNote({
    for: target,
    items: [{ amount: 100 }],
    // @ts-expect-error items and all: true are mutually exclusive.
    all: true,
  });
  // @ts-expect-error all accepts only the literal true.
  await client.issueCreditNote({ for: target, all: false });
  // @ts-expect-error The receiver comes from the original, never the caller.
  await client.issueCreditNote({
    for: target,
    all: true,
    to: { condition: "exento", cuit: "20123456789" },
  });
  // @ts-expect-error The currency comes from the original, never the caller.
  await client.issueCreditNote({
    for: target,
    all: true,
    currency: "USD",
  });
  // @ts-expect-error Linked notes and period notes are mutually exclusive.
  await client.issueCreditNote({
    for: target,
    all: true,
    associatedPeriod: { from: "20260901", to: "20260930" },
  });
  // @ts-expect-error One note cannot mix amount items with VAT items.
  await client.issueCreditNote({
    for: target,
    items: [{ amount: 100 }, { gross: 121, vat: 21 }],
  });
  // The class follows the original, so an item shape that contradicts it is a
  // runtime ArcaInputError naming the class, not a type error.

  const full = await client.issueCreditNote({
    for: target,
    all: true,
    date: "20260905",
  });
  switch (full.kind) {
    case "authorized":
      full.voucher.cae satisfies string;
      full.voucher.voucherType satisfies number;
      if (full.recoveredByMatch) {
        full.lookup.number satisfies number;
      } else {
        full.authorization.cae satisfies string;
      }
      // @ts-expect-error Exact request remains opt-in.
      full.request;
      break;
    case "rejected":
      full.issues satisfies { message: string }[];
      break;
    case "conflict":
      full.found.number satisfies number;
      break;
    case "indeterminate":
      full.lookup.kind satisfies string;
      break;
    default:
      full satisfies never;
  }

  const partial = await client.issueCreditNote(
    {
      for: target,
      salesPoint: 1,
      items: [{ gross: 6050, vat: 21 }],
      total: 6050,
    },
    {
      idempotencyKey: "nc:1",
      include: { request: true, rawResponse: true },
    }
  );
  switch (partial.kind) {
    case "authorized":
      partial.request satisfies WsfeVoucherInput;
      partial.voucher.amounts.sentTotal satisfies number;
      break;
    case "rejected":
      partial.attempted.number satisfies number;
      break;
    case "conflict":
      partial.reason satisfies string;
      break;
    case "indeterminate":
      partial.attempt.reason satisfies string;
      break;
    default:
      partial satisfies never;
  }
}

export async function completeIssuanceConsumerContract(
  client: ReturnType<typeof createArcaClient>
) {
  const input = {
    issuer: "responsable_inscripto" as const,
    salesPoint: 1,
    to: { condition: 1, cuit: "20123456789" },
    // One item carries both the money and the line WSMTXCA sends.
    items: [
      {
        net: 10_000,
        vat: 21 as const,
        description: "Product",
        quantity: 1,
        unit: 7,
        unitPrice: "100",
      },
    ],
  };
  const preview = client.preview(input, { service: "wsmtxca" });
  preview.request.comprobanteCAERequest.arrayItems.item[0]
    ?.precioUnitario satisfies string | undefined;
  // @ts-expect-error Detailed previews expose the actual WSMTXCA request.
  preview.request.voucherType;
  const issued = await client.issue(input, {
    service: "wsmtxca",
    number: 42,
    include: { request: true },
  });
  if (issued.kind === "authorized") {
    issued.request.comprobanteCAERequest.importeTotal satisfies number;
    if (!issued.recoveredByMatch) {
      issued.authorization.service satisfies "wsmtxca";
    }
  }
  // WSFE ignores the line fields and derives the same header from the money.
  client.preview(input).request satisfies WsfeVoucherInput;
  const period = {
    ...input,
    associatedPeriod: { from: "20260901" as const, to: "20260906" as const },
  };
  await client.previewDebitNote(period);
  await client.issueDebitNote(period, { idempotencyKey: "debit" });
  const recovery = await client.recover("debit", {
    include: { request: true },
  });
  if (
    recovery.kind === "authorized" &&
    "comprobanteCAERequest" in recovery.request
  ) {
    recovery.request.comprobanteCAERequest.importeTotal satisfies number;
  }
}

export async function fakeArcaConsumerContract() {
  const arca: FakeArca = createFakeArca();
  const lost: LostRequest = arca.loseNextRequest();
  const client: ReturnType<typeof createArcaClient> = arca.createClient({
    taxId: "20123456786",
  });
  await client.lastAuthorized({ salesPoint: 1, voucherType: 11 });
  lost.arriveLate();
  for (const voucher of arca.vouchers) {
    voucher.cae satisfies string | undefined;
    if ("voucherClass" in voucher && voucher.voucherClass === "E") {
      voucher.requestId satisfies number | undefined;
    }
  }
  // @ts-expect-error A fake client has no environment to choose.
  arca.createClient({ environment: "production" });
}
