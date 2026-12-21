import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ArcaConfigurationError,
  ArcaLockTimeoutError,
  ArcaTransportError,
} from "../errors";
import type { ExportIssueInput } from "../services/issuance-wsfex";
import type { IssueInput } from "../services/wsfe-derive";
import { createMemoryStore } from "../store/memory";
import { createFakeArca } from "../testing";

const connection = vi.hoisted(() => vi.fn());
vi.mock("node:https", async (original) => {
  const https = await original<typeof import("node:https")>();
  return { ...https, default: { ...https, request: connection } };
});
afterEach(() => {
  vi.useRealTimers();
  // No test in this file may open a connection.
  expect(connection).not.toHaveBeenCalled();
});

const sale: IssueInput = {
  issuer: "monotributo",
  salesPoint: 1,
  to: { condition: "consumidor_final" },
  items: [{ amount: 150_000 }],
};
const otherSale: IssueInput = { ...sale, items: [{ amount: 90_000 }] };
const withVat: IssueInput = {
  issuer: "responsable_inscripto",
  salesPoint: 1,
  to: { condition: "responsable_inscripto", cuit: "30717329654" },
  items: [
    { net: 10_000, vat: 21 },
    { net: 3333, vat: 10.5 },
  ],
};
const detailed: IssueInput = {
  ...withVat,
  items: [
    {
      net: 10_000,
      vat: 21,
      description: "Yerba",
      code: "Y1",
      matrixCode: "7790001001023",
      matrixUnits: 1,
      quantity: 1,
      unit: 7,
      unitPrice: "100",
    },
  ],
};
const exported: ExportIssueInput = {
  salesPoint: 2,
  to: { country: 203, name: "Acme", address: "Rua 1", taxId: "1" },
  export: { kind: "goods", incoterms: "FOB" },
  items: [
    {
      description: "Yerba",
      unit: 7,
      quantity: 1,
      unitPrice: "100",
      amount: 10_000,
    },
  ],
  currency: "USD",
  exchangeRate: "1000",
  paymentTerms: "Contado",
};
function setup() {
  const arca = createFakeArca();
  const store = createMemoryStore();
  return { arca, store, client: arca.createClient({ store }) };
}
const a = { idempotencyKey: "a" };
const b = { idempotencyKey: "b" };

describe("createFakeArca() outcomes", () => {
  it("authorizes and numbers each sequence on its own", async () => {
    const { arca, client } = setup();
    const first = await client.issue(sale, a);
    expect(first).toMatchObject({
      kind: "authorized",
      recoveredByMatch: false,
      voucher: { number: 1, voucherType: 11, cae: "99990000000001" },
    });
    expect(await client.issue(otherSale, b)).toMatchObject({
      voucher: { number: 2 },
    });
    expect(await client.issue(withVat)).toMatchObject({
      voucher: { number: 1, voucherType: 1 },
    });
    expect(arca.vouchers.map(({ totalAmount }) => totalAmount)).toEqual([
      150_000, 90_000, 15_783,
    ]);
    expect(client.config).toMatchObject({
      taxId: "20123456786",
      environment: "test",
    });
  });
  it("rejects with the given rule and keeps the number free", async () => {
    const { arca, client } = setup();
    arca.rejectNext({ code: "10015", message: "Documento inválido" });
    expect(await client.issue(sale, a)).toMatchObject({
      kind: "rejected",
      issues: [
        {
          code: "10015",
          message: "Documento inválido",
          source: "observation",
          resultLevel: "detail",
        },
      ],
    });
    expect(arca.vouchers).toEqual([]);
    expect(await client.issue(otherSale, b)).toMatchObject({
      voucher: { number: 1 },
    });
  });
  it.each([
    ["one rate", sale],
    ["two VAT rates", withVat],
  ])("recovers a lost response by match (%s)", async (_, input) => {
    const { arca, client } = setup();
    arca.loseNextResponse();
    expect(await client.issue(input)).toMatchObject({
      kind: "authorized",
      recoveredByMatch: true,
      attempt: { reason: "transport_error" },
    });
    expect(arca.vouchers).toHaveLength(1);
  });
  it("gives back every field recovery compares", async () => {
    const { arca, client } = setup();
    const day = "2026-09-15";
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(`${day}T15:00:00Z`));
    await client.issue(withVat);
    const inputs: IssueInput[] = [
      {
        ...withVat,
        taxes: [
          {
            id: 99,
            description: "Tasa <municipal> & otras",
            base: 10_000,
            rate: 1.5,
            amount: 150,
          },
        ],
      },
      {
        ...withVat,
        date: day,
        service: { from: "2026-09-01", to: day, dueDate: "2026-09-30" },
      },
      { ...withVat, currency: "USD", exchangeRate: "1432.505" },
    ];
    for (const input of inputs) {
      arca.loseNextResponse();
      expect(await client.issue(input)).toMatchObject({
        kind: "authorized",
        recoveredByMatch: true,
      });
    }
    arca.loseNextResponse();
    expect(
      await client.issueCreditNote({
        for: { salesPoint: 1, voucherType: 1, number: 1 },
        all: true,
      })
    ).toMatchObject({ kind: "authorized", recoveredByMatch: true });
  });
  it("leaves a lost request not_found, and a retry authorizes it", async () => {
    const { arca, client } = setup();
    arca.loseNextRequest();
    const open = { kind: "indeterminate", lookup: { kind: "not_found" } };
    expect(await client.issue(sale, a)).toMatchObject(open);
    expect(await client.recover("a")).toMatchObject(open);
    expect(arca.vouchers).toEqual([]);
    expect(await client.issue(sale, a)).toMatchObject({
      kind: "authorized",
      voucher: { number: 1 },
    });
  });
  it("lets a lost request arrive late, for recover() to find", async () => {
    const { arca, client } = setup();
    const lost = arca.loseNextRequest();
    expect(() => lost.arriveLate()).toThrow("no authorization was sent");
    await client.issue(sale, a);
    lost.arriveLate();
    expect(await client.recover("a")).toMatchObject({
      kind: "authorized",
      recoveredByMatch: true,
    });
    // A second arrival finds the number taken.
    lost.arriveLate();
    expect(arca.vouchers).toHaveLength(1);
  });
  it("issues once across a lost answer, a failed lookup and a restart", async () => {
    const { arca, store, client } = setup();
    arca.loseNextResponse();
    arca.failNextLookup();
    expect(arca.pending).toEqual(["loseNextResponse", "failNextLookup"]);
    expect(await client.issue(withVat, a)).toMatchObject({
      kind: "indeterminate",
      lookup: { kind: "failed" },
    });
    expect(arca.pending).toEqual([]);
    const restarted = arca.createClient({ store });
    expect(await restarted.recover("a")).toMatchObject({ kind: "authorized" });
    expect(await restarted.issue(withVat, a)).toMatchObject({
      kind: "authorized",
      recoveredByMatch: true,
    });
    expect(arca.vouchers).toHaveLength(1);
  });
  it("answers an incomplete lookup, only once there is a voucher", async () => {
    const { arca, client } = setup();
    arca.failNextLookup({ incomplete: true });
    expect(
      await client.lookup({ salesPoint: 1, voucherType: 11, number: 1 })
    ).toBeNull();
    expect(arca.pending).toEqual(["failNextLookup"]);
    arca.loseNextResponse();
    expect(await client.issue(sale, a)).toMatchObject({
      kind: "indeterminate",
      lookup: { kind: "incomplete" },
    });
    expect(arca.pending).toEqual([]);
  });
  it("hangs until the caller aborts", async () => {
    const { arca, client } = setup();
    arca.hangNextRequest();
    const controller = new AbortController();
    const outcome = client.issue(sale, {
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
  it("times out at once when nobody can abort the hang", async () => {
    const { arca, client } = setup();
    arca.hangNextRequest();
    expect(await client.issue(sale, a)).toMatchObject({
      kind: "indeterminate",
      attempt: { reason: "transport_error" },
      lookup: { kind: "not_found" },
    });
  });
  it("sends nothing for a signal that already fired", async () => {
    const { arca, client } = setup();
    arca.loseNextRequest();
    await expect(
      client.issue(sale, { ...a, abortSignal: AbortSignal.abort() })
    ).rejects.toBeInstanceOf(ArcaLockTimeoutError);
    await expect(
      client.issue(sale, { abortSignal: AbortSignal.abort() })
    ).rejects.toBeInstanceOf(ArcaTransportError);
    expect(arca.pending).toEqual(["loseNextRequest"]);
  });
  it("blocks an identical sale behind an unresolved one", async () => {
    const { arca, client } = setup();
    arca.loseNextRequest();
    await client.issue(sale, a);
    expect(await client.issue(sale, b)).toMatchObject({
      kind: "indeterminate",
      lookup: { kind: "blocked", by: "a", byTaxId: "20123456786" },
    });
    expect(await client.issue(sale, a)).toMatchObject({
      kind: "authorized",
      voucher: { number: 1 },
    });
    expect(await client.issue(sale, b)).toMatchObject({
      kind: "authorized",
      voucher: { number: 2 },
    });
  });
  it("supersedes a lost sale when a different one takes its number", async () => {
    const { arca, client } = setup();
    arca.loseNextRequest();
    await client.issue(sale, a);
    expect(await client.issue(otherSale, b)).toMatchObject({
      kind: "authorized",
      voucher: { number: 1 },
    });
    expect(await client.issue(sale, a)).toMatchObject({
      kind: "indeterminate",
      lookup: { kind: "superseded", by: "b" },
    });
    expect(arca.vouchers).toHaveLength(1);
  });
  it.each([
    ["class C", sale],
    ["class A", withVat],
  ])(
    "conflicts with another system only under a key (%s)",
    async (_, input) => {
      const { arca, client } = setup();
      arca.takeNextNumber();
      const conflict = await client.issue(input, a);
      expect(conflict).toMatchObject({
        kind: "conflict",
        attempted: { number: 1 },
        found: { totalAmount: arca.vouchers[0]?.totalAmount },
      });
      arca.takeNextNumber();
      expect(await client.issue(input)).toMatchObject({
        kind: "rejected",
        issues: [{ code: "10016" }],
      });
      expect(arca.vouchers).toHaveLength(2);
    }
  );
  it("resends once with a fresh ticket", async () => {
    const { arca, client } = setup();
    arca.rejectNextTicket();
    expect(await client.issue(sale, a)).toMatchObject({ kind: "authorized" });
    arca.rejectNextTicket();
    arca.rejectNextTicket();
    expect(await client.issue(sale, b)).toMatchObject({
      kind: "indeterminate",
      attempt: { reason: "authentication_rejected" },
      lookup: { kind: "not_found" },
    });
  });
  it("throws, with nothing reserved, when the last number cannot be read", async () => {
    const { arca, client } = setup();
    arca.failNextNumberRead();
    await expect(client.issue(sale, a)).rejects.toBeInstanceOf(
      ArcaTransportError
    );
    await expect(client.recover("a")).rejects.toMatchObject({
      code: "ARCA_INPUT_RESERVATION_NOT_FOUND",
    });
    expect(arca.vouchers).toEqual([]);
  });
});

describe("createFakeArca() scope", () => {
  it("issues notes, previews them and looks vouchers up", async () => {
    const { arca, client } = setup();
    await client.issue(withVat, a);
    const original = { salesPoint: 1, voucherType: 1, number: 1 };
    expect(
      await client.previewCreditNote({ for: original, all: true })
    ).toMatchObject({ amounts: { sentTotal: 15_783 } });
    expect(
      await client.issueCreditNote({ for: original, all: true }, b)
    ).toMatchObject({ kind: "authorized", voucher: { voucherType: 3 } });
    expect(
      await client.issueDebitNote({
        for: original,
        items: [{ net: 1000, vat: 21 }],
      })
    ).toMatchObject({ kind: "authorized", voucher: { voucherType: 2 } });
    expect(await client.lookup(original)).toEqual(arca.vouchers[0]);
    expect(await client.lookup({ ...original, number: 9 })).toBeNull();
    expect(await client.lastAuthorized({ salesPoint: 1, voucherType: 1 })).toBe(
      1
    );
  });
  it("rejects a date before the last voucher's", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-09-15T15:00:00Z"));
    const { arca, client } = setup();
    await client.issue({ ...sale, date: "2026-09-15" }, a);
    expect(
      await client.issue({ ...otherSale, date: "2026-09-13" }, b)
    ).toMatchObject({
      kind: "rejected",
      issues: [{ code: "10016", source: "error", resultLevel: "header" }],
    });
    expect(arca.vouchers).toMatchObject([
      { date: "2026-09-15", caeExpiry: "2026-09-25" },
    ]);
  });
  it("numbers issuers apart and lets one ARCA serve many clients", async () => {
    const { arca, store, client } = setup();
    const second = arca.createClient({ taxId: "30717329654", store });
    await client.issue(sale, a);
    expect(await second.issue(sale, a)).toMatchObject({
      voucher: { number: 1 },
    });
    const outcomes = await Promise.all(
      Array.from({ length: 5 }, (_, index) =>
        arca
          .createClient({ store })
          .issue(sale, { idempotencyKey: `parallel-${index}` })
      )
    );
    expect(outcomes.every(({ kind }) => kind === "authorized")).toBe(true);
    expect(arca.vouchers).toHaveLength(7);
    // Two separate fakes share nothing.
    expect(createFakeArca().vouchers).toEqual([]);
  });
  it("refuses out loud what it does not cover, and never as indeterminate", async () => {
    const { client } = setup();
    const refusal = { message: expect.stringContaining("does not cover") };
    for (const options of [a, { ...b, number: 7 }]) {
      await expect(
        client.issue(detailed, { ...options, service: "wsmtxca" })
      ).rejects.toMatchObject(refusal);
    }
    await expect(client.issue(exported, a)).rejects.toMatchObject(refusal);
    for (const call of [
      () => client.wsfe.getServerStatus(),
      () => client.wsfe.getSalesPoints(),
      () => client.wsfex.getCountries(),
      () => client.padron.getTaxpayerDetails("20123456786"),
    ]) {
      const failure = await call().catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(ArcaConfigurationError);
      expect(failure).toMatchObject(refusal);
    }
  });
  it("ignores the environment and works under fake timers", async () => {
    vi.stubEnv("ARCA_TAX_ID", "30717329654");
    vi.stubEnv("ARCA_ENVIRONMENT", "production");
    vi.useFakeTimers();
    const { client } = setup();
    expect(await client.issue(sale, a)).toMatchObject({ kind: "authorized" });
    expect(client.config).toMatchObject({
      taxId: "20123456786",
      environment: "test",
    });
    vi.unstubAllEnvs();
  });
});
