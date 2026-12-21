import { getArcaServiceConfig } from "../config";
import type { PostXmlResponse } from "../internal/http";
import type { ArcaServiceName } from "../internal/types";
import { buildSoapEnvelope } from "../internal/xml";
import type { ExportVoucherSummary } from "../services/issuance-wsfex";
import type { VoucherSummary } from "../services/wsfe-identity";

const DAY_MS = 86_400_000;

/** A rejection as ARCA words it: its rule number and its text. */
export type FakeArcaIssue = { code: string; message: string };

/** What the fake holds across services, in the order it authorized it. */
export type Ledger = ReturnType<typeof createLedger>;

export function createLedger() {
  const vouchers: (VoucherSummary | ExportVoucherSummary)[] = [];
  return {
    vouchers,
    record(voucher: VoucherSummary | ExportVoucherSummary): void {
      vouchers.push(voucher);
    },
    /** A real CAE never starts like this, so a fake one is easy to spot. */
    nextCae: () => `9999${String(vouchers.length + 1).padStart(10, "0")}`,
  };
}

/** ARCA's answer as XML, so the SDK reads it with the parser it always uses. */
export function soapAnswer(
  service: ArcaServiceName,
  operation: string,
  result: Record<string, unknown>
): PostXmlResponse {
  const { namespace, soapVersion } = getArcaServiceConfig(service);
  return {
    statusCode: 200,
    contentType: "application/soap+xml; charset=utf-8",
    body: buildSoapEnvelope(soapVersion, `${operation}Response`, namespace, {
      [`${operation}Result`]: result,
    }),
  };
}

export function onePesoMore(amount: string): string {
  return (Number(amount) + 1).toFixed(2);
}

/** `YYYYMMDD` plus whole days. */
export function addDays(date: string, days: number): string {
  const start = Date.UTC(
    Number(date.slice(0, 4)),
    Number(date.slice(4, 6)) - 1,
    Number(date.slice(6, 8))
  );
  return compactDate(new Date(start + days * DAY_MS));
}

export function compactDate(date: Date): string {
  return date.toISOString().slice(0, 10).replaceAll("-", "");
}

export function entry<T>(map: Map<string, T>, key: string, create: () => T): T {
  const known = map.get(key);
  if (known !== undefined) {
    return known;
  }
  const created = create();
  map.set(key, created);
  return created;
}
