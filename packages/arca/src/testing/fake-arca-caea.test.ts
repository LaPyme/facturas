import { describe, expect, it } from "vitest";
import type { IssueInput } from "../services/wsfe-derive";
import { matchWsfeVoucherIdentity } from "../services/wsfe-identity";
import { createFakeArca } from "../testing";

const sale: IssueInput = {
  issuer: "responsable_inscripto",
  salesPoint: 62,
  to: { condition: "consumidor_final" },
  items: [{ gross: 12_100, vat: 21 }],
};

async function setup() {
  const arca = createFakeArca();
  const client = arca.createClient();
  const { caea } = await client.wsfe.requestCaea({
    period: "2026-12",
    fortnight: 2,
  });
  const data = client.preview(sale).request;
  const report = (voucherNumber: number, changes: Partial<typeof data> = {}) =>
    client.wsfe.reportCaeaVoucher({
      data: { ...data, ...changes },
      voucherNumber,
      caea,
      generatedAt: new Date(),
    });
  const coordinates = { salesPoint: 62, voucherType: data.voucherType };
  return { arca, client, caea, data, report, coordinates };
}

describe("createFakeArca() with CAEA", () => {
  it.each([
    ["2026-12", 1, "2026-12-01", "2026-12-15", "2026-12-20"],
    ["2026-12", 2, "2026-12-16", "2026-12-31", "2027-01-05"],
    ["2028-02", 2, "2028-02-16", "2028-02-29", "2028-03-05"],
  ] as const)(
    "grants %s/%i once",
    async (period, fortnight, validFrom, validTo, reportBy) => {
      const { wsfe } = createFakeArca().createClient();
      const target = { period, fortnight };
      expect(await wsfe.lookupCaea(target)).toBeNull();
      const granted = await wsfe.requestCaea(target);
      expect(granted).toMatchObject({ validFrom, validTo, reportBy });
      expect(granted.caea).toMatch(/^9999\d{10}$/);
      expect((await wsfe.requestCaea(target)).caea).toBe(granted.caea);
      expect((await wsfe.lookupCaea(target))?.caea).toBe(granted.caea);
    }
  );

  it("reports a voucher and gives it back with its CAEA", async () => {
    const { arca, client, caea, data, report, coordinates } = await setup();
    expect(await report(1)).toMatchObject({ kind: "reported", caea });
    expect(arca.vouchers).toMatchObject([{ number: 1, cae: caea }]);
    expect(await client.lastAuthorized(coordinates)).toBe(1);
    const found = await client.wsfe.lookupVoucher({
      ...coordinates,
      number: 1,
    });
    if (found.kind !== "found") {
      throw new Error("Expected the voucher.");
    }
    expect(found.voucher).toMatchObject({ cae: caea, caeExpiry: "20261231" });
    expect(found.raw).toMatchObject({ ResultGet: { EmisionTipo: "CAEA" } });
    expect(matchWsfeVoucherIdentity(data, 1, found.voucher)).toEqual({
      matches: true,
    });
  });

  it("takes only the next number, dated no earlier than the last", async () => {
    const { arca, client, report, data } = await setup();
    await report(1);
    for (const number of [1, 3]) {
      expect(await report(number)).toMatchObject({
        kind: "rejected",
        errors: [{ code: "703" }],
      });
    }
    expect(await report(2, { voucherDate: "2020-01-01" })).toMatchObject({
      kind: "rejected",
      errors: [{ code: "704" }],
    });
    expect(
      await client.wsfe.reportCaeaVoucher({
        data,
        voucherNumber: 2,
        caea: "11111111111111",
        generatedAt: new Date(),
      })
    ).toMatchObject({ kind: "rejected", observations: [{ code: "780" }] });
    expect(arca.vouchers).toHaveLength(1);
  });

  it("applies what a test sets up for the next authorization", async () => {
    const { arca, report } = await setup();
    arca.rejectNext({ code: "1440", message: "Falta CbteFchHsGen" });
    expect(await report(1)).toMatchObject({
      kind: "rejected",
      observations: [{ code: "1440" }],
    });
    arca.rejectNextTicket();
    expect(await report(1)).toMatchObject({
      kind: "indeterminate",
      reason: "authentication_rejected",
    });
    arca.loseNextRequest();
    expect(await report(1)).toMatchObject({ kind: "indeterminate" });
    expect(arca.vouchers).toEqual([]);
    arca.loseNextResponse();
    expect(await report(1)).toMatchObject({
      kind: "indeterminate",
      reason: "transport_error",
    });
    expect(arca.vouchers).toHaveLength(1);
    expect(await report(1)).toMatchObject({ errors: [{ code: "703" }] });
    expect(arca.pending).toEqual([]);
  });

  it("tells another system's voucher apart from the lost one", async () => {
    const { arca, client, data, report, coordinates } = await setup();
    arca.takeNextNumber();
    expect(await report(1)).toMatchObject({ errors: [{ code: "703" }] });
    const found = await client.wsfe.lookupVoucher({
      ...coordinates,
      number: 1,
    });
    expect(
      found.kind === "found" && matchWsfeVoucherIdentity(data, 1, found.voucher)
    ).toMatchObject({ matches: false, evidence: "conflict" });
  });

  it("declares a sales point unused, once and only if it was", async () => {
    const { client, caea, report } = await setup();
    const unused = { caea, salesPoint: 63 };
    expect(await client.wsfe.lookupCaeaUnused(unused)).toBeNull();
    expect(await client.wsfe.reportCaeaUnused(unused)).toMatchObject({
      alreadyReported: false,
    });
    expect(await client.wsfe.reportCaeaUnused(unused)).toMatchObject({
      alreadyReported: true,
    });
    expect(await client.wsfe.lookupCaeaUnused(unused)).toMatchObject(unused);
    await report(1);
    await expect(
      client.wsfe.reportCaeaUnused({ caea, salesPoint: 62 })
    ).rejects.toMatchObject({ serviceCode: "1202" });
    await expect(
      client.wsfe.reportCaeaUnused({ caea: "11111111111111", salesPoint: 62 })
    ).rejects.toMatchObject({ serviceCode: "1200" });
  });
});

/** What can happen to one report, from the application's side. */
const FAILURES = {
  none: () => undefined,
  rejected: (arca) => {
    arca.rejectNext({ code: "1440", message: "Motivo" });
    return undefined;
  },
  "lost request": (arca) => arca.loseNextRequest(),
  "late request": (arca) => arca.loseNextRequest(),
  "lost response": (arca) => {
    arca.loseNextResponse();
    return undefined;
  },
  "lost response, then no lookup": (arca) => {
    arca.loseNextResponse();
    arca.failNextLookup();
    return undefined;
  },
} satisfies Record<
  string,
  (
    arca: ReturnType<typeof createFakeArca>
  ) => { arriveLate(): unknown } | undefined
>;
type Failure = keyof typeof FAILURES;
const failures = Object.keys(FAILURES) as Failure[];

/** The loop of the contingency guide, run until nothing is pending. */
async function reportAll(plan: Failure[]) {
  const { arca, client, caea, data, coordinates } = await setup();
  const pending = [1, 2].map((voucherNumber) => ({
    data: {
      ...data,
      documentType: 96,
      documentNumber: 30_000_000 + voucherNumber,
    },
    voucherNumber,
    caea,
    generatedAt: new Date(),
  }));
  for (let run = 0; pending.length > 0 && run < 10; run++) {
    const [next] = pending as [(typeof pending)[number]];
    const failure = plan.shift() ?? "none";
    const lost = FAILURES[failure](arca);
    const outcome = await client.wsfe.reportCaeaVoucher(next);
    if (outcome.kind === "reported") {
      pending.shift();
      continue;
    }
    const found = await client.wsfe
      .lookupVoucher({ ...coordinates, number: next.voucherNumber })
      .catch(() => undefined);
    // Worst moment for a delayed request: after the lookup said not found.
    if (failure === "late request") {
      lost?.arriveLate();
    }
    if (
      found?.kind === "found" &&
      found.voucher.cae === caea &&
      matchWsfeVoucherIdentity(next.data, next.voucherNumber, found.voucher)
        .matches
    ) {
      pending.shift();
    }
  }
  return { arca, pending };
}

describe("the loop of the contingency guide", () => {
  const plans = failures.flatMap((first) =>
    failures.flatMap((second) =>
      failures.map((third) => [first, second, third])
    )
  );

  it("reports each voucher once, whatever fails", async () => {
    for (const plan of plans) {
      const { arca, pending } = await reportAll([...plan]);
      const numbers = arca.vouchers.map(({ number }) => number);
      expect({ plan, pending, numbers }).toEqual({
        plan,
        pending: [],
        numbers: [1, 2],
      });
    }
  });
});
