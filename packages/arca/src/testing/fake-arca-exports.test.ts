import { describe, expect, it, vi } from "vitest";
import { ArcaTransportError } from "../errors";
import type { ExportIssueInput } from "../services/issuance-wsfex";
import type { IssueInput } from "../services/wsfe-derive";
import { createMemoryStore } from "../store/memory";
import { createFakeArca } from "../testing";

const goods: ExportIssueInput = {
  salesPoint: 2,
  to: { country: 203, name: "Acme & <Co>", address: "Rua 1", taxId: "1" },
  export: { kind: "goods", incoterms: "FOB", incotermsDetail: "Santos" },
  items: [
    {
      description: "Yerba",
      code: "Y1",
      unit: 7,
      quantity: 2,
      unitPrice: "50",
      amount: 10_000,
    },
  ],
  currency: "USD",
  exchangeRate: "1000",
  paymentTerms: "Contado",
};
const otherGoods: ExportIssueInput = {
  ...goods,
  items: [{ description: "Mate", unit: 99, amount: -500 }, ...goods.items],
};
const sale: IssueInput = {
  issuer: "monotributo",
  salesPoint: 1,
  to: { condition: "consumidor_final" },
  items: [{ amount: 150_000 }],
};
const a = { idempotencyKey: "a" };
const b = { idempotencyKey: "b" };
const first = { salesPoint: 2, voucherType: 19, number: 1 };

function setup() {
  const arca = createFakeArca();
  const store = createMemoryStore();
  return { arca, store, client: arca.createClient({ store }) };
}

describe("createFakeArca() exports", () => {
  it("follows the documented flow, from the rate to the credit note", async () => {
    const { arca, client } = setup();
    const { rate } = await client.wsfex.getExchangeRate({ currencyId: "DOL" });
    expect(
      await client.issue({ ...goods, exchangeRate: rate }, a)
    ).toMatchObject({
      kind: "authorized",
      service: "wsfex",
      recoveredByMatch: false,
      voucher: { number: 1, requestId: 1, cae: "99990000000001" },
    });
    const note = await client.issueCreditNote({ for: first, all: true }, b);
    expect(note).toMatchObject({
      kind: "authorized",
      voucher: { voucherType: 21, number: 1, requestId: 2 },
    });
    expect(
      await client.issueDebitNote({ for: first, items: goods.items })
    ).toMatchObject({ kind: "authorized", voucher: { voucherType: 20 } });
    expect(await client.lookup(first)).toEqual(arca.vouchers[0]);
    expect(await client.lookup({ ...first, number: 9 })).toBeNull();
    expect(
      await client.lastAuthorized({ salesPoint: 2, voucherType: 19 })
    ).toBe(1);
  });
  it("keeps domestic and export vouchers in one list, in order", async () => {
    const { arca, client } = setup();
    await client.issue(sale, a);
    await client.issue(goods, b);
    await client.issue(sale);
    expect(arca.vouchers).toMatchObject([
      { totalAmount: 150_000, cae: "99990000000001" },
      { voucherClass: "E", totalAmount: 10_000, cae: "99990000000002" },
      { totalAmount: 150_000, cae: "99990000000003" },
    ]);
  });
  it("answers a repeated key with the stored voucher", async () => {
    const { arca, client } = setup();
    await client.issue(goods, a);
    // ARCA checks the id first, so not even a rejection gets in the way.
    arca.rejectNext({ code: "1667", message: "Tipo de cambio" });
    expect(await client.issue(goods, a)).toMatchObject({
      kind: "authorized",
      authorization: { reprocessed: true },
      voucher: { number: 1 },
    });
    expect(arca.vouchers).toHaveLength(1);
  });
  it("rejects with the given rule and frees the number and the id", async () => {
    const { arca, client } = setup();
    arca.rejectNext({ code: "1667", message: "Tipo de cambio" });
    expect(await client.issue(goods, a)).toMatchObject({
      kind: "rejected",
      issues: [{ code: "1667", source: "error", resultLevel: "header" }],
    });
    expect(await client.wsfex.getLastRequestId()).toBe(0);
    expect(await client.issue(goods, b)).toMatchObject({
      voucher: { number: 1 },
    });
  });
  it.each([
    ["goods", goods],
    ["a line without a price", otherGoods],
    [
      "services",
      {
        ...goods,
        date: "2026-09-15",
        export: { kind: "services", paymentDate: "2026-09-30" },
        observations: "Línea 1\nLínea 2",
        paidInForeignCurrency: true,
      } satisfies ExportIssueInput,
    ],
    [
      "permits",
      {
        ...goods,
        export: {
          kind: "goods",
          incoterms: "FOB",
          permits: [
            { id: "26001EC01000001A", destination: 203 },
            { id: "26001EC01000002B", destination: 203 },
          ],
        },
      } satisfies ExportIssueInput,
    ],
  ])("recovers a lost response by match (%s)", async (_, input) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-09-15T15:00:00Z"));
    try {
      const { arca, client } = setup();
      arca.loseNextResponse();
      expect(await client.issue(input)).toMatchObject({
        kind: "authorized",
        recoveredByMatch: true,
        voucher: { caeExpiry: "2026-09-15" },
      });
      arca.loseNextResponse();
      expect(
        await client.issueCreditNote({ for: first, all: true })
      ).toMatchObject({ kind: "authorized", recoveredByMatch: true });
      expect(arca.vouchers).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });
  it("issues once across a lost answer, a failed lookup and a restart", async () => {
    const { arca, store, client } = setup();
    arca.loseNextResponse();
    arca.failNextLookup();
    expect(await client.issue(goods, a)).toMatchObject({
      kind: "indeterminate",
      lookup: { kind: "failed" },
    });
    const restarted = arca.createClient({ store });
    expect(await restarted.recover("a")).toMatchObject({ kind: "authorized" });
    expect(await restarted.issue(goods, a)).toMatchObject({
      kind: "authorized",
    });
    expect(arca.vouchers).toHaveLength(1);
    expect(arca.pending).toEqual([]);
  });
  it("leaves a lost request not_found, late or retried", async () => {
    const { arca, client } = setup();
    const lost = arca.loseNextRequest();
    const open = { kind: "indeterminate", lookup: { kind: "not_found" } };
    expect(await client.issue(goods, a)).toMatchObject(open);
    expect(await client.recover("a")).toMatchObject(open);
    lost.arriveLate();
    expect(await client.recover("a")).toMatchObject({ kind: "authorized" });
    // It arrives again after its number and id are taken.
    lost.arriveLate();
    arca.loseNextRequest();
    expect(await client.issue(otherGoods, b)).toMatchObject(open);
    expect(await client.issue(otherGoods, b)).toMatchObject({
      kind: "authorized",
      voucher: { number: 2 },
    });
    expect(arca.vouchers).toHaveLength(2);
  });
  it("accepts a retry whose request id is lower than the last one", async () => {
    const { arca, client } = setup();
    arca.loseNextRequest();
    await client.issue(goods, a);
    expect(await client.issue({ ...goods, salesPoint: 3 }, b)).toMatchObject({
      voucher: { requestId: 2 },
    });
    expect(await client.issue(goods, a)).toMatchObject({
      kind: "authorized",
      voucher: { requestId: 1, number: 1 },
    });
    expect(await client.wsfex.getLastRequestId()).toBe(2);
  });
  it("answers an incomplete lookup", async () => {
    const { arca, client } = setup();
    arca.loseNextResponse();
    arca.failNextLookup({ incomplete: true });
    expect(await client.issue(goods, a)).toMatchObject({
      kind: "indeterminate",
      lookup: { kind: "incomplete" },
    });
  });
  it("hangs until the caller aborts", async () => {
    const { arca, client } = setup();
    arca.hangNextRequest();
    const controller = new AbortController();
    const outcome = client.issue(goods, {
      ...a,
      abortSignal: controller.signal,
    });
    await vi.waitFor(() => expect(arca.pending).toEqual([]));
    controller.abort();
    expect(await outcome).toMatchObject({
      kind: "indeterminate",
      lookup: { kind: "aborted" },
    });
    expect(arca.vouchers).toEqual([]);
  });
  it.each([
    ["with a key", a],
    ["without one", undefined],
  ])(
    "conflicts when another system takes the number %s",
    async (_, options) => {
      const { arca, client } = setup();
      arca.takeNextNumber();
      expect(await client.issue(goods, options)).toMatchObject({
        kind: "conflict",
        attempted: { number: 1 },
        attempt: { kind: "rejected", errors: [{ code: "1535" }] },
        found: { number: 1, totalAmount: 10_100 },
        reason: "Another request holds this voucher number",
      });
      expect(arca.vouchers).toHaveLength(1);
    }
  );
  it("conflicts when a different export took a lost one's number", async () => {
    const { arca, client } = setup();
    arca.loseNextRequest();
    await client.issue(goods, a);
    expect(await client.issue(otherGoods, b)).toMatchObject({
      kind: "authorized",
      voucher: { number: 1 },
    });
    expect(await client.issue(goods, a)).toMatchObject({ kind: "conflict" });
  });
  it("resends once with a fresh ticket", async () => {
    const { arca, client } = setup();
    arca.rejectNextTicket();
    expect(await client.issue(goods, a)).toMatchObject({ kind: "authorized" });
    arca.rejectNextTicket();
    arca.rejectNextTicket();
    expect(await client.issue(goods, b)).toMatchObject({
      kind: "indeterminate",
      attempt: { reason: "authentication_rejected" },
      lookup: { kind: "not_found" },
    });
  });
  it("throws when the last number cannot be read", async () => {
    const { arca, client } = setup();
    arca.failNextNumberRead();
    await expect(client.issue(goods, a)).rejects.toBeInstanceOf(
      ArcaTransportError
    );
    expect(arca.vouchers).toEqual([]);
  });
  it("rejects a date before the last voucher's", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-09-15T15:00:00Z"));
    try {
      const { client } = setup();
      await client.issue(goods, a);
      expect(
        await client.issue({ ...otherGoods, date: "2026-09-13" }, b)
      ).toMatchObject({ kind: "rejected", issues: [{ code: "1535" }] });
    } finally {
      vi.useRealTimers();
    }
  });
});
