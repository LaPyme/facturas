import { describe, expect, it, vi } from "vitest";
import { ArcaInvalidSoapResponseError, ArcaTransportError } from "../errors";
import type { WsfeVoucherInput } from "./wsfe";
import { createWsfeService } from "./wsfe";

function createBaseOptions() {
  const auth = {
    login: vi.fn().mockResolvedValue({
      token: "token",
      sign: "sign",
      expiresAt: "2099-01-01T00:00:00Z",
    }),
  };
  const soap = {
    execute: vi.fn(),
  };

  return {
    config: {
      taxId: "20123456789",
      certificatePem: "cert",
      privateKeyPem: "key",
      environment: "test" as const,
    },
    auth,
    soap,
  };
}

function createBaseVoucherInput(
  overrides: Partial<WsfeVoucherInput> = {}
): WsfeVoucherInput {
  return {
    salesPoint: 1,
    voucherType: 6,
    concept: 1,
    documentType: 80,
    documentNumber: 30_717_329_654,
    receiverVatConditionId: 5,
    voucherDate: "20260501",
    totalAmount: 121,
    nonTaxableAmount: 0,
    netAmount: 100,
    exemptAmount: 0,
    taxAmount: 0,
    vatAmount: 21,
    currencyId: "PES",
    exchangeRate: 1,
    vatRates: [{ id: 5, baseAmount: 100, amount: 21 }],
    ...overrides,
  };
}

function createWsfeOperationResult(
  operation: string,
  result: Record<string, unknown>
) {
  return {
    result: {
      [`${operation}Response`]: {
        [`${operation}Result`]: result,
      },
    },
  };
}

describe("createWsfeService", () => {
  it("issues a voucher with an explicit WSFE number", async () => {
    const options = createBaseOptions();
    options.soap.execute.mockResolvedValueOnce({
      result: {
        FECAESolicitarResponse: {
          FECAESolicitarResult: {
            FeDetResp: {
              FECAEDetResponse: {
                Resultado: "A",
                CAE: "123456789",
                CAEFchVto: "20260501",
              },
            },
          },
        },
      },
    });

    const service = createWsfeService(options);
    const result = await service.issue({
      representedTaxId: "20304050607",
      data: createBaseVoucherInput(),
      voucherNumber: 26_506,
    });

    expect(result).toMatchObject({
      kind: "authorized",
      cae: "123456789",
      caeExpiry: "20260501",
      voucherNumber: 26_506,
    });
    expect(options.auth.login).toHaveBeenCalledOnce();
    expect(options.auth.login).toHaveBeenCalledWith("wsfe", {
      representedTaxId: "20304050607",
    });
    expect(options.soap.execute).toHaveBeenCalledOnce();
    expect(options.soap.execute).toHaveBeenCalledWith(
      expect.objectContaining({
        service: "wsfe",
        operation: "FECAESolicitar",
        body: expect.objectContaining({
          FeCAEReq: expect.objectContaining({
            FeCabReq: {
              CantReg: 1,
              PtoVta: 1,
              CbteTipo: 6,
            },
            FeDetReq: {
              FECAEDetRequest: expect.objectContaining({
                CbteDesde: 26_506,
                CbteHasta: 26_506,
              }),
            },
          }),
        }),
      })
    );
  });

  it("returns authorized evidence with every WSFE observation", async () => {
    const options = createBaseOptions();
    options.soap.execute.mockResolvedValueOnce({
      result: {
        FECAESolicitarResponse: {
          FECAESolicitarResult: {
            FeCabResp: { Resultado: "A" },
            FeDetResp: {
              FECAEDetResponse: {
                Resultado: "A",
                CAE: "123456789",
                CAEFchVto: "20260501",
                Observaciones: {
                  Obs: [
                    { Code: 10_041, Msg: "Primera observación" },
                    { Code: 10_042, Msg: "Segunda observación" },
                  ],
                },
              },
            },
          },
        },
      },
    });

    const outcome = await createWsfeService(options).issue({
      data: createBaseVoucherInput(),
      voucherNumber: 77,
    });

    expect(outcome).toMatchObject({
      kind: "authorized",
      service: "wsfe",
      operation: "FECAESolicitar",
      result: "A",
      resultLevel: "detail",
      results: { header: "A", detail: "A" },
      cae: "123456789",
      caeExpiry: "20260501",
      voucherNumber: 77,
      errors: [],
      observations: [
        {
          source: "observation",
          category: "observation",
          code: "10041",
          message: "Primera observación",
        },
        {
          source: "observation",
          category: "observation",
          code: "10042",
          message: "Segunda observación",
        },
      ],
    });
    expect(options.soap.execute).toHaveBeenCalledWith(
      expect.objectContaining({
        operation: "FECAESolicitar",
        retries: 0,
      })
    );
  });

  it("classifies detail and header WSFE rejections from structured results", async () => {
    const detailOptions = createBaseOptions();
    detailOptions.soap.execute.mockResolvedValueOnce({
      result: {
        FECAESolicitarResponse: {
          FECAESolicitarResult: {
            FeDetResp: {
              FECAEDetResponse: {
                Resultado: "R",
                Observaciones: {
                  Obs: [
                    { Code: 10_016, Msg: "Número incorrecto" },
                    { Code: 10_017, Msg: "Fecha inválida" },
                  ],
                },
              },
            },
          },
        },
      },
    });

    await expect(
      createWsfeService(detailOptions).issue({
        data: createBaseVoucherInput(),
        voucherNumber: 77,
      })
    ).resolves.toMatchObject({
      kind: "rejected",
      result: "R",
      resultLevel: "detail",
      observations: [
        { code: "10016", message: "Número incorrecto" },
        { code: "10017", message: "Fecha inválida" },
      ],
    });

    const headerOptions = createBaseOptions();
    headerOptions.soap.execute.mockResolvedValueOnce({
      result: {
        FECAESolicitarResponse: {
          FECAESolicitarResult: {
            FeCabResp: { Resultado: "R" },
            Errors: {
              Err: [
                { Code: 10_002, Msg: "CantReg inválido" },
                { Code: 1005, Msg: "Punto de venta inválido" },
              ],
            },
          },
        },
      },
    });

    await expect(
      createWsfeService(headerOptions).issue({
        data: createBaseVoucherInput(),
        voucherNumber: 77,
      })
    ).resolves.toMatchObject({
      kind: "rejected",
      result: "R",
      resultLevel: "header",
      errors: [
        { category: "business", code: "10002" },
        { category: "business", code: "1005" },
      ],
    });
  });

  it("keeps WSFE infrastructure and contradictory responses indeterminate", async () => {
    const infrastructureOptions = createBaseOptions();
    infrastructureOptions.soap.execute.mockResolvedValueOnce({
      result: {
        FECAESolicitarResponse: {
          FECAESolicitarResult: {
            FeCabResp: { Resultado: "R" },
            Errors: {
              Err: { Code: 502, Msg: "Transacción activa" },
            },
          },
        },
      },
    });

    await expect(
      createWsfeService(infrastructureOptions).issue({
        data: createBaseVoucherInput(),
        voucherNumber: 77,
      })
    ).resolves.toMatchObject({
      kind: "indeterminate",
      result: "R",
      reason: "incomplete_response",
      errors: [{ category: "infrastructure", code: "502" }],
    });

    const contradictoryOptions = createBaseOptions();
    contradictoryOptions.soap.execute.mockResolvedValueOnce({
      result: {
        FECAESolicitarResponse: {
          FECAESolicitarResult: {
            FeCabResp: { Resultado: "A" },
            FeDetResp: {
              FECAEDetResponse: { Resultado: "R", CAE: "123" },
            },
          },
        },
      },
    });

    await expect(
      createWsfeService(contradictoryOptions).issue({
        data: createBaseVoucherInput(),
        voucherNumber: 77,
      })
    ).resolves.toMatchObject({
      kind: "indeterminate",
      reason: "contradictory_response",
      results: { header: "A", detail: "R" },
      cae: "123",
    });
  });

  it("returns transport failures as indeterminate without retrying authorization", async () => {
    const options = createBaseOptions();
    options.soap.execute.mockRejectedValueOnce(
      new ArcaTransportError("connection lost")
    );

    await expect(
      createWsfeService(options).issue({
        data: createBaseVoucherInput(),
        voucherNumber: 77,
      })
    ).resolves.toMatchObject({
      kind: "indeterminate",
      service: "wsfe",
      operation: "FECAESolicitar",
      reason: "transport_error",
    });
    expect(options.soap.execute).toHaveBeenCalledOnce();
  });

  it("records typed authentication evidence without retrying exact outcomes", async () => {
    const options = createBaseOptions();
    options.soap.execute.mockResolvedValueOnce(
      createWsfeOperationResult("FECAESolicitar", {
        Errors: {
          Err: {
            Code: 600,
            Msg: "ValidacionDeToken: token y firma rechazados",
          },
        },
      })
    );

    await expect(
      createWsfeService(options).issue({
        data: createBaseVoucherInput(),
        voucherNumber: 77,
      })
    ).resolves.toMatchObject({
      kind: "indeterminate",
      reason: "authentication_rejected",
      authentication: {
        code: "ARCA_AUTHENTICATION_ERROR",
        reason: "invalid_token",
        providerCode: "600",
      },
    });
    expect(options.auth.login).toHaveBeenCalledOnce();
    expect(options.soap.execute).toHaveBeenCalledOnce();
    expect(options.soap.execute).toHaveBeenCalledWith(
      expect.objectContaining({ operation: "FECAESolicitar", retries: 0 })
    );
  });

  it("recovers read operations only from explicit authentication errors", async () => {
    const options = createBaseOptions();
    options.soap.execute
      .mockResolvedValueOnce(
        createWsfeOperationResult("FEParamGetTiposCbte", {
          Errors: {
            Err: { Code: 600, Msg: "No se corresponden token y firma" },
          },
        })
      )
      .mockResolvedValueOnce(
        createWsfeOperationResult("FEParamGetTiposCbte", {
          ResultGet: {
            CbteTipo: { Id: 6, Desc: "Factura B" },
          },
        })
      );

    await expect(createWsfeService(options).getVoucherTypes()).resolves.toEqual(
      [{ id: 6, description: "Factura B" }]
    );
    expect(options.auth.login).toHaveBeenCalledTimes(2);
    expect(options.auth.login).toHaveBeenNthCalledWith(
      2,
      "wsfe",
      expect.objectContaining({ forceRefresh: true })
    );
    expect(options.soap.execute).toHaveBeenCalledTimes(2);

    const businessOptions = createBaseOptions();
    businessOptions.soap.execute.mockResolvedValueOnce(
      createWsfeOperationResult("FEParamGetTiposCbte", {
        Errors: { Err: { Code: 700, Msg: "Error de catálogo" } },
      })
    );
    await expect(
      createWsfeService(businessOptions).getVoucherTypes()
    ).rejects.toMatchObject({
      name: "ArcaServiceError",
      serviceCode: "700",
    });
    expect(businessOptions.auth.login).toHaveBeenCalledOnce();
    expect(businessOptions.soap.execute).toHaveBeenCalledOnce();
  });

  it("defaults an omitted peso exchange rate to one", async () => {
    const options = createBaseOptions();
    options.soap.execute.mockResolvedValueOnce({
      result: {
        FECAESolicitarResponse: {
          FECAESolicitarResult: {
            FeDetResp: {
              FECAEDetResponse: {
                Resultado: "A",
                CAE: "123456789",
                CAEFchVto: "20260501",
              },
            },
          },
        },
      },
    });

    await createWsfeService(options).issue({
      data: createBaseVoucherInput({ exchangeRate: undefined }),
      voucherNumber: 42,
    });

    expect(
      options.soap.execute.mock.calls[0]?.[0].body.FeCAEReq.FeDetReq
        .FECAEDetRequest
    ).toMatchObject({
      MonId: "PES",
      MonCotiz: "1",
    });
  });

  it("serializes every exact WSFE amount and exchange rate canonically", async () => {
    const options = createBaseOptions();
    options.soap.execute.mockResolvedValueOnce({
      result: {
        FECAESolicitarResponse: {
          FECAESolicitarResult: {
            FeDetResp: {
              FECAEDetResponse: {
                Resultado: "A",
                CAE: "123456789",
                CAEFchVto: "20260501",
              },
            },
          },
        },
      },
    });

    await createWsfeService(options).issue({
      data: createBaseVoucherInput({
        totalAmount: 0.1 + 0.2,
        netAmount: 0.3,
        vatAmount: 0,
        vatRates: undefined,
        currencyId: "DOL",
        exchangeRate: "1095.500000",
      }),
      voucherNumber: 42,
    });

    expect(
      options.soap.execute.mock.calls[0]?.[0].body.FeCAEReq.FeDetReq
        .FECAEDetRequest
    ).toMatchObject({
      ImpTotal: "0.30",
      ImpTotConc: "0.00",
      ImpNeto: "0.30",
      ImpOpEx: "0.00",
      ImpTrib: "0.00",
      ImpIVA: "0.00",
      MonId: "DOL",
      MonCotiz: "1095.5",
    });
    expect(options.soap.execute).toHaveBeenCalledWith(
      expect.objectContaining({ operation: "FECAESolicitar", retries: 0 })
    );
  });

  it("omits Iva and Tributos when the voucher has no VAT rates or taxes", async () => {
    const options = createBaseOptions();
    options.soap.execute.mockResolvedValueOnce({
      result: {
        FECAESolicitarResponse: {
          FECAESolicitarResult: {
            FeDetResp: {
              FECAEDetResponse: {
                Resultado: "A",
                CAE: "123456789",
                CAEFchVto: "20260501",
              },
            },
          },
        },
      },
    });

    await createWsfeService(options).issue({
      data: createBaseVoucherInput({
        totalAmount: 100,
        netAmount: 0,
        exemptAmount: 100,
        vatAmount: 0,
        vatRates: [],
        taxes: [],
      }),
      voucherNumber: 42,
    });

    const detail =
      options.soap.execute.mock.calls[0]?.[0].body.FeCAEReq.FeDetReq
        .FECAEDetRequest;
    expect(detail).toMatchObject({ ImpOpEx: "100.00", ImpIVA: "0.00" });
    expect(detail).not.toHaveProperty("Iva");
    expect(detail).not.toHaveProperty("Tributos");
  });

  it.each([
    {
      overrides: { totalAmount: 259.2576 },
      code: "ARCA_INPUT_AMOUNT_PRECISION",
      field: "totalAmount",
    },
    {
      overrides: { netAmount: -1 },
      code: "ARCA_INPUT_INVALID_AMOUNT",
      field: "netAmount",
    },
    {
      overrides: { vatRates: [{ id: 5, baseAmount: 100, amount: 21.001 }] },
      code: "ARCA_INPUT_AMOUNT_PRECISION",
      field: "vatRates[0].amount",
    },
    {
      overrides: {
        taxes: [{ id: 99, baseAmount: 100, rate: 1.001, amount: 0 }],
      },
      code: "ARCA_INPUT_AMOUNT_PRECISION",
      field: "taxes[0].rate",
    },
  ])(
    "rejects invalid exact amount precision before authentication",
    ({ overrides, code, field }) => {
      const options = createBaseOptions();

      expect(() =>
        createWsfeService(options).issue({
          data: createBaseVoucherInput(overrides),
          voucherNumber: 42,
        })
      ).toThrowError(
        expect.objectContaining({ name: "ArcaInputError", code, field })
      );
      expect(options.auth.login).not.toHaveBeenCalled();
      expect(options.soap.execute).not.toHaveBeenCalled();
    }
  );

  it.each([
    {
      overrides: { totalAmount: 122 },
      field: "totalAmount",
    },
    {
      overrides: { totalAmount: 120, vatAmount: 20 },
      field: "vatAmount",
    },
    {
      overrides: { totalAmount: 122, netAmount: 101 },
      field: "netAmount",
    },
    {
      overrides: {
        totalAmount: 131,
        taxAmount: 10,
        taxes: [{ id: 99, baseAmount: 100, rate: 10, amount: 8 }],
      },
      field: "taxAmount",
    },
  ])(
    "rejects exact amount mismatches at $field before authentication",
    ({ overrides, field }) => {
      const options = createBaseOptions();

      expect(() =>
        createWsfeService(options).issue({
          data: createBaseVoucherInput(overrides),
          voucherNumber: 42,
        })
      ).toThrowError(
        expect.objectContaining({
          name: "ArcaInputError",
          code: "ARCA_INPUT_AMOUNT_MISMATCH",
          field,
        })
      );
      expect(options.auth.login).not.toHaveBeenCalled();
      expect(options.soap.execute).not.toHaveBeenCalled();
    }
  );

  it.each([2, 3, 7, 8, 52, 53, 202, 203, 207, 208, 211, 212, 213])(
    "allows voucher type %s to use ARCA's exempt VAT-base reconciliation",
    async (voucherType) => {
      const options = createBaseOptions();
      options.soap.execute.mockResolvedValueOnce(
        createWsfeOperationResult("FECAESolicitar", {
          FeDetResp: {
            FECAEDetResponse: {
              Resultado: "A",
              CAE: "1",
              CAEFchVto: "20260501",
            },
          },
        })
      );

      await expect(
        createWsfeService(options).issue({
          data: createBaseVoucherInput({
            voucherType,
            vatRates: [{ id: 5, baseAmount: 90, amount: 21 }],
          }),
          voucherNumber: 42,
        })
      ).resolves.toMatchObject({ cae: "1" });
    }
  );

  it.each([1, 6, 51, 201, 206])(
    "still reconciles the VAT base for invoice type %s",
    (voucherType) => {
      const options = createBaseOptions();

      expect(() =>
        createWsfeService(options).issue({
          data: createBaseVoucherInput({
            voucherType,
            vatRates: [{ id: 5, baseAmount: 90, amount: 21 }],
          }),
          voucherNumber: 42,
        })
      ).toThrowError(
        expect.objectContaining({
          code: "ARCA_INPUT_AMOUNT_MISMATCH",
          field: "netAmount",
        })
      );
      expect(options.auth.login).not.toHaveBeenCalled();
      expect(options.soap.execute).not.toHaveBeenCalled();
    }
  );

  it("still reconciles VAT totals for voucher types exempt from VAT-base reconciliation", () => {
    const options = createBaseOptions();

    expect(() =>
      createWsfeService(options).issue({
        data: createBaseVoucherInput({
          voucherType: 7,
          vatRates: [{ id: 5, baseAmount: 90, amount: 20 }],
        }),
        voucherNumber: 42,
      })
    ).toThrowError(
      expect.objectContaining({
        code: "ARCA_INPUT_AMOUNT_MISMATCH",
        field: "vatAmount",
      })
    );
    expect(options.auth.login).not.toHaveBeenCalled();
    expect(options.soap.execute).not.toHaveBeenCalled();
  });

  it("accepts the documented absolute and relative reconciliation tolerances", async () => {
    const absoluteOptions = createBaseOptions();
    absoluteOptions.soap.execute.mockResolvedValueOnce({
      result: {
        FECAESolicitarResponse: {
          FECAESolicitarResult: {
            FeDetResp: {
              FECAEDetResponse: {
                Resultado: "A",
                CAE: "1",
                CAEFchVto: "20260501",
              },
            },
          },
        },
      },
    });
    await expect(
      createWsfeService(absoluteOptions).issue({
        data: createBaseVoucherInput({ totalAmount: 121.01 }),
        voucherNumber: 1,
      })
    ).resolves.toMatchObject({ cae: "1" });

    const relativeOptions = createBaseOptions();
    relativeOptions.soap.execute.mockResolvedValueOnce({
      result: {
        FECAESolicitarResponse: {
          FECAESolicitarResult: {
            FeDetResp: {
              FECAEDetResponse: {
                Resultado: "A",
                CAE: "2",
                CAEFchVto: "20260501",
              },
            },
          },
        },
      },
    });
    await expect(
      createWsfeService(relativeOptions).issue({
        data: createBaseVoucherInput({
          totalAmount: 10_001,
          netAmount: 10_000,
          vatAmount: 0,
          vatRates: undefined,
        }),
        voucherNumber: 2,
      })
    ).resolves.toMatchObject({ cae: "2" });
  });

  it("requires receiver VAT condition and monetary detail before authentication", () => {
    const receiverOptions = createBaseOptions();
    expect(() =>
      createWsfeService(receiverOptions).issue({
        data: createBaseVoucherInput({
          receiverVatConditionId: undefined as never,
        }),
        voucherNumber: 42,
      })
    ).toThrowError(
      expect.objectContaining({
        code: "ARCA_INPUT_MISSING_FIELD",
        field: "receiverVatConditionId",
      })
    );
    expect(receiverOptions.auth.login).not.toHaveBeenCalled();

    const vatOptions = createBaseOptions();
    expect(() =>
      createWsfeService(vatOptions).issue({
        data: createBaseVoucherInput({ vatRates: undefined }),
        voucherNumber: 42,
      })
    ).toThrowError(
      expect.objectContaining({
        code: "ARCA_INPUT_MISSING_FIELD",
        field: "vatRates",
      })
    );
    expect(vatOptions.auth.login).not.toHaveBeenCalled();

    const taxOptions = createBaseOptions();
    expect(() =>
      createWsfeService(taxOptions).issue({
        data: createBaseVoucherInput({ totalAmount: 131, taxAmount: 10 }),
        voucherNumber: 42,
      })
    ).toThrowError(
      expect.objectContaining({
        code: "ARCA_INPUT_MISSING_FIELD",
        field: "taxes",
      })
    );
    expect(taxOptions.auth.login).not.toHaveBeenCalled();
  });

  it.each([
    {
      name: "a non-unit peso rate",
      overrides: { exchangeRate: 1.01 },
      code: "ARCA_INPUT_INVALID_EXCHANGE_RATE",
      message: "exchangeRate must be 1 when currencyId is PES.",
    },
    {
      name: "a missing foreign-currency rate",
      overrides: { currencyId: "USD", exchangeRate: undefined },
      code: "ARCA_INPUT_MISSING_FIELD",
      message:
        "exchangeRate is required unless sameCurrencyForeignCancellation is S for a foreign-currency voucher.",
    },
    {
      name: "a non-positive foreign-currency rate",
      overrides: { currencyId: "USD", exchangeRate: 0 },
      code: "ARCA_INPUT_INVALID_EXCHANGE_RATE",
      message:
        "exchangeRate must be a positive decimal with at most 4 integer and 6 fractional digits.",
    },
  ])("rejects $name before network work", ({ overrides, code, message }) => {
    const options = createBaseOptions();

    expect(() =>
      createWsfeService(options).issue({
        data: createBaseVoucherInput(overrides),
        voucherNumber: 42,
      })
    ).toThrowError(
      expect.objectContaining({
        name: "ArcaInputError",
        code,
        field: "exchangeRate",
        message,
      })
    );
    expect(options.auth.login).not.toHaveBeenCalled();
    expect(options.soap.execute).not.toHaveBeenCalled();
  });

  it("omits MonCotiz when foreign-currency vouchers are cancelled in the same currency", async () => {
    const options = createBaseOptions();
    options.soap.execute.mockResolvedValueOnce({
      result: {
        FECAESolicitarResponse: {
          FECAESolicitarResult: {
            FeDetResp: {
              FECAEDetResponse: [
                {
                  Resultado: "A",
                  CAE: "123456789",
                  CAEFchVto: "20260501",
                },
              ],
            },
          },
        },
      },
    });

    await createWsfeService(options).issue({
      voucherNumber: 42,
      data: createBaseVoucherInput({
        currencyId: "USD",
        exchangeRate: undefined,
        sameCurrencyForeignCancellation: "S",
      }),
    });

    const request =
      options.soap.execute.mock.calls[0]?.[0].body.FeCAEReq.FeDetReq
        .FECAEDetRequest;

    expect(request).toMatchObject({
      MonId: "USD",
      CanMisMonExt: "S",
    });
    expect(request).not.toHaveProperty("MonCotiz");
  });

  it("serializes every field in FECAEDetRequest sequence order", async () => {
    const options = createBaseOptions();
    options.soap.execute.mockResolvedValueOnce(
      createWsfeOperationResult("FECAESolicitar", {})
    );

    await createWsfeService(options).issue({
      voucherNumber: 42,
      data: createBaseVoucherInput({
        voucherType: 8,
        concept: 3,
        serviceStartDate: "20260401",
        serviceEndDate: "20260430",
        paymentDueDate: "20260510",
        totalAmount: 124,
        taxAmount: 3,
        currencyId: "DOL",
        exchangeRate: 1450,
        sameCurrencyForeignCancellation: "N",
        associatedVouchers: [{ type: 6, salesPoint: 1, number: 41 }],
        taxes: [{ id: 7, baseAmount: 100, rate: 3, amount: 3 }],
        optionalFields: [{ id: "91", value: "Remito" }],
        buyers: [
          {
            documentType: 80,
            documentNumber: 20_123_456_786,
            percentage: 100,
          },
        ],
        associatedPeriod: { startDate: "20260401", endDate: "20260430" },
        activities: [{ id: 11_211 }],
      }),
    });

    const request = options.soap.execute.mock.calls[0]?.[0].body.FeCAEReq;
    expect(Object.keys(request.FeCabReq)).toEqual([
      "CantReg",
      "PtoVta",
      "CbteTipo",
    ]);
    expect(Object.keys(request.FeDetReq.FECAEDetRequest)).toEqual([
      "Concepto",
      "DocTipo",
      "DocNro",
      "CbteDesde",
      "CbteHasta",
      "CbteFch",
      "ImpTotal",
      "ImpTotConc",
      "ImpNeto",
      "ImpOpEx",
      "ImpTrib",
      "ImpIVA",
      "FchServDesde",
      "FchServHasta",
      "FchVtoPago",
      "MonId",
      "MonCotiz",
      "CanMisMonExt",
      "CondicionIVAReceptorId",
      "CbtesAsoc",
      "Tributos",
      "Iva",
      "Opcionales",
      "Compradores",
      "PeriodoAsoc",
      "Actividades",
    ]);
  });

  it("consults a voucher in FECompConsultaReq sequence order", async () => {
    const options = createBaseOptions();
    options.soap.execute.mockResolvedValueOnce(
      createWsfeOperationResult("FECompConsultar", {
        ResultGet: { CbteDesde: 77 },
      })
    );

    await createWsfeService(options).lookupVoucher({
      salesPoint: 1,
      voucherType: 6,
      number: 77,
    });

    const request = options.soap.execute.mock.calls[0]?.[0].body.FeCompConsReq;
    expect(Object.entries(request)).toEqual([
      ["CbteTipo", 6],
      ["CbteNro", 77],
      ["PtoVta", 1],
    ]);
  });

  it("does not send CanMisMonExt for peso vouchers", async () => {
    const options = createBaseOptions();
    options.soap.execute.mockResolvedValueOnce({
      result: {
        FECAESolicitarResponse: {
          FECAESolicitarResult: {
            FeDetResp: {
              FECAEDetResponse: [
                {
                  Resultado: "A",
                  CAE: "123456789",
                  CAEFchVto: "20260501",
                },
              ],
            },
          },
        },
      },
    });

    await createWsfeService(options).issue({
      voucherNumber: 42,
      data: createBaseVoucherInput({
        sameCurrencyForeignCancellation: "S",
      }),
    });

    const request =
      options.soap.execute.mock.calls[0]?.[0].body.FeCAEReq.FeDetReq
        .FECAEDetRequest;

    expect(request).toMatchObject({
      MonId: "PES",
      MonCotiz: "1",
    });
    expect(request).not.toHaveProperty("CanMisMonExt");
  });

  it("normalizes supported date inputs before sending the SOAP request", async () => {
    const options = createBaseOptions();
    options.soap.execute.mockResolvedValueOnce({
      result: {
        FECAESolicitarResponse: {
          FECAESolicitarResult: {
            FeDetResp: {
              FECAEDetResponse: [
                {
                  Resultado: "A",
                  CAE: "123456789",
                  CAEFchVto: "20260501",
                },
              ],
            },
          },
        },
      },
    });

    const service = createWsfeService(options);
    await service.issue({
      voucherNumber: 42,
      data: createBaseVoucherInput({
        voucherDate: "2026-05-01",
        serviceStartDate: "2026-05-01",
        serviceEndDate: "2026-05-31",
        paymentDueDate: "20260510",
        associatedVouchers: [
          {
            type: 1,
            salesPoint: 1,
            number: 1,
            voucherDate: "2026-04-30",
          },
        ],
      }),
    });

    expect(options.soap.execute.mock.calls[0]?.[0]).toMatchObject({
      body: {
        FeCAEReq: {
          FeDetReq: {
            FECAEDetRequest: {
              CbteFch: "20260501",
              FchServDesde: "20260501",
              FchServHasta: "20260531",
              FchVtoPago: "20260510",
              CbtesAsoc: {
                CbteAsoc: [
                  {
                    CbteFch: "20260430",
                  },
                ],
              },
            },
          },
        },
      },
    });
  });

  it("sends PeriodoAsoc with normalized dates when provided", async () => {
    const options = createBaseOptions();
    options.soap.execute.mockResolvedValueOnce({
      result: {
        FECAESolicitarResponse: {
          FECAESolicitarResult: {
            FeDetResp: {
              FECAEDetResponse: [
                {
                  Resultado: "A",
                  CAE: "123456789",
                  CAEFchVto: "20260501",
                },
              ],
            },
          },
        },
      },
    });

    const service = createWsfeService(options);
    await service.issue({
      voucherNumber: 42,
      data: createBaseVoucherInput({
        associatedPeriod: {
          startDate: "2026-05-01",
          endDate: "20260531",
        },
      }),
    });

    expect(options.soap.execute.mock.calls[0]?.[0]).toMatchObject({
      body: {
        FeCAEReq: {
          FeDetReq: {
            FECAEDetRequest: {
              PeriodoAsoc: {
                FchDesde: "20260501",
                FchHasta: "20260531",
              },
            },
          },
        },
      },
    });
  });

  it("rejects invalid associated period dates before SOAP calls", () => {
    const options = createBaseOptions();
    const service = createWsfeService(options);

    expect(() =>
      service.issue({
        voucherNumber: 42,
        data: createBaseVoucherInput({
          associatedPeriod: {
            startDate: "05/01/2026" as never,
            endDate: "20260531",
          },
        }),
      })
    ).toThrowError(
      expect.objectContaining({
        name: "ArcaInputError",
        code: "ARCA_INPUT_INVALID_DATE",
        field: "associatedPeriod.startDate",
        message:
          "Invalid WSFE associatedPeriod.startDate: expected a YYYY-MM-DD or YYYYMMDD string",
      })
    );

    expect(options.auth.login).not.toHaveBeenCalled();
    expect(options.soap.execute).not.toHaveBeenCalled();
  });

  it("reads the next voucher number", async () => {
    const nextNumberOptions = createBaseOptions();
    nextNumberOptions.soap.execute.mockResolvedValue({
      result: {
        FECompUltimoAutorizadoResponse: {
          FECompUltimoAutorizadoResult: {
            CbteNro: 41,
          },
        },
      },
    });

    const service = createWsfeService(nextNumberOptions);

    await expect(
      service.getNextVoucherNumber({
        salesPoint: 1,
        voucherType: 6,
      })
    ).resolves.toBe(42);
  });

  it.each([
    ["undefined", undefined],
    ["null", null],
    ["empty", ""],
    ["whitespace", "   "],
    ["boolean", true],
    ["negative", -1],
    ["fraction", 1.5],
    ["exponent string", "1e2"],
    ["too many digits", "100000000"],
    ["non-numeric", "not-a-number"],
  ] as const)(
    "rejects invalid last authorized number: %s",
    async (_label, rawNumber) => {
      const options = createBaseOptions();
      options.soap.execute.mockResolvedValueOnce(
        createWsfeOperationResult("FECompUltimoAutorizado", {
          CbteNro: rawNumber,
        })
      );
      const failure = await createWsfeService(options)
        .getNextVoucherNumber({ salesPoint: 1, voucherType: 6 })
        .catch((error: unknown) => error);

      if (!(failure instanceof ArcaInvalidSoapResponseError)) {
        throw new Error("Expected invalid WSFE response error");
      }
      expect(failure).toMatchObject({
        service: "wsfe",
        operation: "FECompUltimoAutorizado",
      });
      expect(failure.cause).toBeUndefined();
      expect(failure.message).toBe("Invalid WSFE last authorized number");
    }
  );

  it.each([
    [0, 1],
    ["0", 1],
    [41, 42],
    ["41", 42],
    [99_999_999, 100_000_000],
  ] as const)(
    "accepts explicit last authorized number %s",
    async (rawNumber, expectedNext) => {
      const options = createBaseOptions();
      options.soap.execute.mockResolvedValueOnce(
        createWsfeOperationResult("FECompUltimoAutorizado", {
          CbteNro: rawNumber,
        })
      );

      await expect(
        createWsfeService(options).getNextVoucherNumber({
          salesPoint: 1,
          voucherType: 6,
        })
      ).resolves.toBe(expectedNext);
    }
  );

  it("fails fast on invalid public date inputs", () => {
    const options = createBaseOptions();
    const service = createWsfeService(options);

    expect(() =>
      service.issue({
        voucherNumber: 42,
        data: createBaseVoucherInput({
          voucherDate: "05/01/2026" as never,
        }),
      })
    ).toThrowError(
      expect.objectContaining({
        name: "ArcaInputError",
        code: "ARCA_INPUT_INVALID_DATE",
        field: "voucherDate",
        message:
          "Invalid WSFE voucherDate: expected a YYYY-MM-DD or YYYYMMDD string",
      })
    );

    expect(options.auth.login).not.toHaveBeenCalled();
    expect(options.soap.execute).not.toHaveBeenCalled();
  });

  it("rejects non-string date values from untyped callers", () => {
    const options = createBaseOptions();
    const service = createWsfeService(options);

    expect(() =>
      service.issue({
        voucherNumber: 42,
        data: createBaseVoucherInput({
          voucherDate: new Date(2026, 4, 1) as never,
        }),
      })
    ).toThrowError(
      expect.objectContaining({
        name: "ArcaInputError",
        code: "ARCA_INPUT_INVALID_DATE",
        field: "voucherDate",
        message:
          "Invalid WSFE voucherDate: expected a YYYY-MM-DD or YYYYMMDD string",
      })
    );

    expect(options.auth.login).not.toHaveBeenCalled();
    expect(options.soap.execute).not.toHaveBeenCalled();
  });

  it("supports querying sales points and voucher information", async () => {
    const options = createBaseOptions();
    options.soap.execute
      .mockResolvedValueOnce({
        result: {
          FEParamGetPtosVentaResponse: {
            FEParamGetPtosVentaResult: {
              ResultGet: {
                PtoVenta: [{ Nro: 1 }, { Nro: 2 }],
              },
            },
          },
        },
      })
      .mockResolvedValueOnce({
        result: {
          FECompConsultarResponse: {
            FECompConsultarResult: {
              ResultGet: {
                CbteDesde: 77,
                CbteHasta: 77,
                CbteFch: "20260501",
                PtoVta: 1,
                CbteTipo: 6,
                Concepto: 1,
                DocTipo: 80,
                DocNro: "30717329654",
                CondicionIVAReceptorId: 1,
                ImpTotal: 121,
                ImpTotConc: 0,
                ImpNeto: 100,
                ImpOpEx: 0,
                ImpTrib: 0,
                ImpIVA: 21,
                MonId: "PES",
                MonCotiz: 1,
                Resultado: "A",
                CodAutorizacion: "74123456789012",
                FchVto: "20260511",
              },
            },
          },
        },
      });

    const service = createWsfeService(options);

    await expect(
      service.getSalesPoints({
        representedTaxId: "20304050607",
        forceRefresh: true,
      })
    ).resolves.toEqual([
      { number: 1, blocked: false },
      { number: 2, blocked: false },
    ]);

    const noPointsOptions = createBaseOptions();
    noPointsOptions.soap.execute.mockResolvedValueOnce({
      result: {
        FEParamGetPtosVentaResponse: {
          FEParamGetPtosVentaResult: {
            Errors: {
              Err: {
                Code: 602,
                Msg: "Sin Resultados: - Metodo FEParamGetPtosVenta.",
              },
            },
          },
        },
      },
    });
    await expect(
      createWsfeService(noPointsOptions).getSalesPoints()
    ).resolves.toEqual([]);

    const otherErrorOptions = createBaseOptions();
    otherErrorOptions.soap.execute.mockResolvedValueOnce({
      result: {
        FEParamGetPtosVentaResponse: {
          FEParamGetPtosVentaResult: {
            Errors: {
              Err: [
                { Code: 602, Msg: "Sin Resultados" },
                { Code: 1005, Msg: "Punto de venta inválido" },
              ],
            },
          },
        },
      },
    });
    await expect(
      createWsfeService(otherErrorOptions).getSalesPoints()
    ).rejects.toMatchObject({ name: "ArcaServiceError", serviceCode: "602" });
    expect(otherErrorOptions.soap.execute).toHaveBeenCalledOnce();

    const singlePointOptions = createBaseOptions();
    singlePointOptions.soap.execute.mockResolvedValueOnce({
      result: {
        FEParamGetPtosVentaResponse: {
          FEParamGetPtosVentaResult: {
            ResultGet: {
              PtoVenta: {
                Nro: "1",
                EmisionTipo: "CAE - Monotributo",
                Bloqueado: "N",
                FchBaja: "NULL",
              },
            },
          },
        },
      },
    });
    await expect(
      createWsfeService(singlePointOptions).getSalesPoints()
    ).resolves.toEqual([
      { number: 1, emissionType: "CAE - Monotributo", blocked: false },
    ]);

    const deletedPointOptions = createBaseOptions();
    deletedPointOptions.soap.execute.mockResolvedValueOnce({
      result: {
        FEParamGetPtosVentaResponse: {
          FEParamGetPtosVentaResult: {
            ResultGet: {
              PtoVenta: {
                Nro: 2,
                EmisionTipo: "CAE",
                Bloqueado: "S",
                FchBaja: "20260301",
              },
            },
          },
        },
      },
    });
    await expect(
      createWsfeService(deletedPointOptions).getSalesPoints()
    ).resolves.toEqual([
      {
        number: 2,
        emissionType: "CAE",
        blocked: true,
        deletedAt: "2026-03-01",
      },
    ]);

    const lookup = await service.lookupVoucher({
      representedTaxId: "20304050607",
      number: 77,
      salesPoint: 1,
      voucherType: 6,
      forceRefresh: true,
    });
    expect(lookup.kind === "found" && lookup.voucher).toEqual({
      voucherNumber: 77,
      voucherDate: "20260501",
      salesPoint: 1,
      voucherType: 6,
      concept: 1,
      documentType: 80,
      documentNumber: "30717329654",
      receiverVatConditionId: 1,
      totalAmount: 121,
      nonTaxableAmount: 0,
      netAmount: 100,
      exemptAmount: 0,
      taxAmount: 0,
      vatAmount: 21,
      currencyId: "PES",
      exchangeRate: 1,
      result: "A",
      cae: "74123456789012",
      caeExpiry: "20260511",
      raw: {
        CbteDesde: 77,
        CbteHasta: 77,
        CbteFch: "20260501",
        PtoVta: 1,
        CbteTipo: 6,
        Concepto: 1,
        DocTipo: 80,
        DocNro: "30717329654",
        CondicionIVAReceptorId: 1,
        ImpTotal: 121,
        ImpTotConc: 0,
        ImpNeto: 100,
        ImpOpEx: 0,
        ImpTrib: 0,
        ImpIVA: 21,
        MonId: "PES",
        MonCotiz: 1,
        Resultado: "A",
        CodAutorizacion: "74123456789012",
        FchVto: "20260511",
      },
    });
    expect(options.auth.login).toHaveBeenLastCalledWith("wsfe", {
      representedTaxId: "20304050607",
      forceRefresh: true,
    });
  });

  it("normalizes only FECompConsultar 602 as voucher absence", async () => {
    const notFoundOptions = createBaseOptions();
    notFoundOptions.soap.execute.mockResolvedValueOnce({
      result: {
        FECompConsultarResponse: {
          FECompConsultarResult: {
            Errors: {
              Err: { Code: 602, Msg: "No existen datos" },
            },
          },
        },
      },
    });

    await expect(
      createWsfeService(notFoundOptions).lookupVoucher({
        number: 77,
        salesPoint: 1,
        voucherType: 6,
      })
    ).resolves.toMatchObject({
      kind: "not_found",
      service: "wsfe",
      operation: "FECompConsultar",
      errors: [{ code: "602", message: "No existen datos" }],
    });

    const unavailableOptions = createBaseOptions();
    unavailableOptions.soap.execute.mockResolvedValueOnce({
      result: {
        FECompConsultarResponse: {
          FECompConsultarResult: {
            Errors: {
              Err: { Code: 500, Msg: "Servicio no disponible" },
            },
          },
        },
      },
    });

    await expect(
      createWsfeService(unavailableOptions).lookupVoucher({
        number: 77,
        salesPoint: 1,
        voucherType: 6,
      })
    ).rejects.toMatchObject({
      name: "ArcaServiceError",
      service: "wsfe",
      operation: "FECompConsultar",
      serviceCode: "500",
    });

    const mixedOptions = createBaseOptions();
    mixedOptions.soap.execute.mockResolvedValueOnce({
      result: {
        FECompConsultarResponse: {
          FECompConsultarResult: {
            Errors: {
              Err: [
                { Code: 602, Msg: "No existen datos" },
                { Code: 500, Msg: "Servicio no disponible" },
              ],
            },
          },
        },
      },
    });

    await expect(
      createWsfeService(mixedOptions).lookupVoucher({
        number: 77,
        salesPoint: 1,
        voucherType: 6,
      })
    ).rejects.toMatchObject({
      name: "ArcaServiceError",
      operation: "FECompConsultar",
    });
  });

  it.each([
    {
      name: "voucher types",
      method: "getVoucherTypes",
      operation: "FEParamGetTiposCbte",
      resultKey: "CbteTipo",
      rawEntry: { Id: 1, Desc: "Factura A" },
      expected: [{ id: 1, description: "Factura A" }],
    },
    {
      name: "document types",
      method: "getDocumentTypes",
      operation: "FEParamGetTiposDoc",
      resultKey: "DocTipo",
      rawEntry: { Id: 80, Desc: "CUIT" },
      expected: [{ id: 80, description: "CUIT" }],
    },
    {
      name: "concept types",
      method: "getConceptTypes",
      operation: "FEParamGetTiposConcepto",
      resultKey: "ConceptoTipo",
      rawEntry: { Id: 2, Desc: "Servicios" },
      expected: [{ id: 2, description: "Servicios" }],
    },
    {
      name: "vat rates",
      method: "getVatRates",
      operation: "FEParamGetTiposIva",
      resultKey: "IvaTipo",
      rawEntry: { Id: "5", Desc: "21%" },
      expected: [{ id: 5, description: "21%" }],
    },
    {
      name: "tax types",
      method: "getTaxTypes",
      operation: "FEParamGetTiposTributos",
      resultKey: "TributoTipo",
      rawEntry: { Id: 99, Desc: "Impuesto municipal" },
      expected: [{ id: 99, description: "Impuesto municipal" }],
    },
    {
      name: "optional field types",
      method: "getOptionalTypes",
      operation: "FEParamGetTiposOpcional",
      resultKey: "OpcionalTipo",
      rawEntry: { Id: "27", Desc: "Referencia comercial" },
      expected: [{ id: 27, description: "Referencia comercial" }],
    },
  ])(
    "retrieves %s",
    async ({ method, operation, resultKey, rawEntry, expected }) => {
      const options = createBaseOptions();
      options.soap.execute.mockResolvedValueOnce(
        createWsfeOperationResult(operation, {
          ResultGet: {
            [resultKey]: rawEntry,
          },
        })
      );

      const service = createWsfeService(options);
      const execute = service[method as keyof typeof service] as (input: {
        representedTaxId?: number | string;
        forceRefresh?: boolean;
      }) => Promise<unknown>;

      await expect(
        execute({
          representedTaxId: "20304050607",
          forceRefresh: true,
        })
      ).resolves.toEqual(expected);
      expect(options.auth.login).toHaveBeenCalledWith("wsfe", {
        representedTaxId: "20304050607",
        forceRefresh: true,
      });
      expect(options.soap.execute).toHaveBeenCalledWith({
        service: "wsfe",
        operation,
        body: {
          Auth: {
            Token: "token",
            Sign: "sign",
            Cuit: 20_304_050_607,
          },
        },
      });
    }
  );

  it("retrieves currency types", async () => {
    const options = createBaseOptions();
    options.soap.execute.mockResolvedValueOnce(
      createWsfeOperationResult("FEParamGetTiposMonedas", {
        ResultGet: {
          Moneda: {
            Id: "USD",
            Desc: "Dolar Estadounidense",
            FchDesde: "20200101",
            FchHasta: "NULL",
          },
        },
      })
    );

    const service = createWsfeService(options);

    await expect(
      service.getCurrencyTypes({
        representedTaxId: "20304050607",
        forceRefresh: true,
      })
    ).resolves.toEqual([
      {
        id: "USD",
        description: "Dolar Estadounidense",
        validFrom: "20200101",
        validTo: "NULL",
      },
    ]);
    expect(options.auth.login).toHaveBeenCalledWith("wsfe", {
      representedTaxId: "20304050607",
      forceRefresh: true,
    });
    expect(options.soap.execute).toHaveBeenCalledWith({
      service: "wsfe",
      operation: "FEParamGetTiposMonedas",
      body: {
        Auth: {
          Token: "token",
          Sign: "sign",
          Cuit: 20_304_050_607,
        },
      },
    });
  });

  it("retrieves activities", async () => {
    const options = createBaseOptions();
    options.soap.execute.mockResolvedValueOnce(
      createWsfeOperationResult("FEParamGetActividades", {
        ResultGet: {
          ActividadesTipo: {
            Id: "46123",
            Orden: "1",
            Desc: "Venta al por menor",
          },
        },
      })
    );

    const service = createWsfeService(options);

    await expect(
      service.getActivities({
        representedTaxId: "20304050607",
        forceRefresh: true,
      })
    ).resolves.toEqual([
      {
        id: 46_123,
        description: "Venta al por menor",
        order: 1,
      },
    ]);
    expect(options.auth.login).toHaveBeenCalledWith("wsfe", {
      representedTaxId: "20304050607",
      forceRefresh: true,
    });
    expect(options.soap.execute).toHaveBeenCalledWith({
      service: "wsfe",
      operation: "FEParamGetActividades",
      body: {
        Auth: {
          Token: "token",
          Sign: "sign",
          Cuit: 20_304_050_607,
        },
      },
    });
  });

  it("retrieves receiver VAT conditions", async () => {
    const options = createBaseOptions();
    options.soap.execute.mockResolvedValueOnce(
      createWsfeOperationResult("FEParamGetCondicionIvaReceptor", {
        ResultGet: {
          CondicionIvaReceptor: {
            Id: "1",
            Desc: "IVA Responsable Inscripto",
            Cmp_Clase: "A",
          },
        },
      })
    );

    const service = createWsfeService(options);

    await expect(
      service.getReceiverVatConditions({
        representedTaxId: "20304050607",
        voucherClass: "A",
        forceRefresh: true,
      })
    ).resolves.toEqual([
      {
        id: 1,
        description: "IVA Responsable Inscripto",
        voucherClass: "A",
      },
    ]);
    expect(options.auth.login).toHaveBeenCalledWith("wsfe", {
      representedTaxId: "20304050607",
      forceRefresh: true,
    });
    expect(options.soap.execute).toHaveBeenCalledWith({
      service: "wsfe",
      operation: "FEParamGetCondicionIvaReceptor",
      body: {
        Auth: {
          Token: "token",
          Sign: "sign",
          Cuit: 20_304_050_607,
        },
        ClaseCmp: "A",
      },
    });
  });

  it("retrieves server status", async () => {
    const options = createBaseOptions();
    options.soap.execute.mockResolvedValueOnce(
      createWsfeOperationResult("FEDummy", {
        AppServer: "OK",
        DbServer: "OK",
        AuthServer: "OK",
      })
    );

    const service = createWsfeService(options);

    await expect(service.getServerStatus()).resolves.toEqual({
      appServer: "OK",
      dbServer: "OK",
      authServer: "OK",
    });
    expect(options.auth.login).not.toHaveBeenCalled();
    expect(options.soap.execute).toHaveBeenCalledWith({
      service: "wsfe",
      operation: "FEDummy",
      body: {},
    });
  });

  it("retrieves quotations", async () => {
    const options = createBaseOptions();
    options.soap.execute.mockResolvedValueOnce(
      createWsfeOperationResult("FEParamGetCotizacion", {
        ResultGet: {
          MonId: "USD",
          MonCotiz: 1095.5,
          FchCotiz: "20260501",
        },
      })
    );

    const service = createWsfeService(options);

    await expect(
      service.getQuotation({
        currencyId: "USD",
        representedTaxId: "20304050607",
        forceRefresh: true,
      })
    ).resolves.toEqual({
      currencyId: "USD",
      rate: 1095.5,
      date: "20260501",
    });
    expect(options.auth.login).toHaveBeenCalledWith("wsfe", {
      representedTaxId: "20304050607",
      forceRefresh: true,
    });
    expect(options.soap.execute).toHaveBeenCalledWith({
      service: "wsfe",
      operation: "FEParamGetCotizacion",
      body: {
        Auth: {
          Token: "token",
          Sign: "sign",
          Cuit: 20_304_050_607,
        },
        MonId: "USD",
      },
    });
  });

  it("raises service errors when WSFE returns error lists", async () => {
    const options = createBaseOptions();
    options.soap.execute.mockResolvedValueOnce({
      result: {
        FEParamGetPtosVentaResponse: {
          FEParamGetPtosVentaResult: {
            Errors: {
              Err: {
                Code: 500,
                Msg: "Servicio no disponible",
              },
            },
          },
        },
      },
    });

    await expect(
      createWsfeService(options).getSalesPoints()
    ).rejects.toMatchObject({
      name: "ArcaServiceError",
      serviceCode: "500",
      message: "(500) Servicio no disponible",
    });
  });
});

// Synthetic service-date/Tributos extensions of the recorded two-rate amount case.
// No private request journal or live CAE is used by these fixtures.
describe("WSFE consultation details for identity matching", () => {
  const resultGet = {
    CbteDesde: 77,
    CbteHasta: 77,
    CbteFch: "20260904",
    PtoVta: 1,
    CbteTipo: 6,
    Concepto: 2,
    DocTipo: 99,
    DocNro: "0",
    CondicionIVAReceptorId: 5,
    ImpTotal: 233.49,
    ImpTotConc: 0,
    ImpNeto: 200,
    ImpOpEx: 0,
    ImpTrib: 2,
    ImpIVA: 31.49,
    MonId: "PES",
    MonCotiz: 1,
    Resultado: "A",
    CodAutorizacion: "74123456789012",
    FchVto: "20260914",
    Iva: {
      AlicIva: [
        { Id: 5, BaseImp: 100, Importe: 21 },
        { Id: 4, BaseImp: 100, Importe: 10.5 },
      ],
    },
    FchServDesde: "20260901",
    FchServHasta: "20260930",
    FchVtoPago: "20261001",
    Tributos: {
      Tributo: {
        Id: 99,
        Desc: "Fixture tax",
        BaseImp: 200,
        Alic: 1,
        Importe: 2,
      },
    },
  };
  it("maps multiple VAT rates, service dates and a single tax from FECompConsultar", async () => {
    const options = createBaseOptions();
    options.soap.execute.mockResolvedValueOnce(
      createWsfeOperationResult("FECompConsultar", { ResultGet: resultGet })
    );
    const found = await createWsfeService(options).lookupVoucher({
      number: 77,
      salesPoint: 1,
      voucherType: 6,
    });
    expect(found).toMatchObject({
      kind: "found",
      voucher: {
        vatRates: [
          { id: 5, baseAmount: 100, amount: 21 },
          { id: 4, baseAmount: 100, amount: 10.5 },
        ],
        serviceStartDate: "20260901",
        serviceEndDate: "20260930",
        paymentDueDate: "20261001",
        taxes: [
          {
            id: 99,
            description: "Fixture tax",
            baseAmount: 200,
            rate: 1,
            amount: 2,
          },
        ],
      },
    });
  });
  it.each([
    undefined,
    {},
    { AlicIva: [{ Id: 5, BaseImp: 100 }] },
    { AlicIva: [null] },
  ])("keeps missing or malformed VAT details absent: %j", async (Iva) => {
    const options = createBaseOptions();
    options.soap.execute.mockResolvedValueOnce(
      createWsfeOperationResult("FECompConsultar", {
        ResultGet: { ...resultGet, Iva },
      })
    );
    const found = await createWsfeService(options).lookupVoucher({
      number: 77,
      salesPoint: 1,
      voucherType: 6,
    });
    if (found.kind !== "found") {
      throw new Error("Fixture must be found");
    }
    expect(found.voucher).not.toHaveProperty("vatRates");
  });
});

it("maps associated voucher identities from real consultation fields", async () => {
  const options = createBaseOptions();
  options.soap.execute.mockResolvedValueOnce(
    createWsfeOperationResult("FECompConsultar", {
      ResultGet: {
        CbteDesde: 9,
        CbteHasta: 9,
        PtoVta: 1,
        CbteTipo: 13,
        Resultado: "A",
        CodAutorizacion: "123",
        FchVto: "20260915",
        CbtesAsoc: { CbteAsoc: { Tipo: "11", PtoVta: "1", Nro: "7" } },
      },
    })
  );
  const result = await createWsfeService(options).lookupVoucher({
    salesPoint: 1,
    voucherType: 13,
    number: 9,
  });
  expect(result).toMatchObject({
    kind: "found",
    voucher: { associatedVouchers: [{ type: 11, salesPoint: 1, number: 7 }] },
  });
});

describe("foreign-currency cancellation lookup parsing", () => {
  it.each([
    ["PES", "N", undefined],
    ["PES", "S", undefined],
    ["DOL", "N", "N"],
    ["DOL", "S", "S"],
    ["DOL", "invalid", undefined],
    ["DOL", undefined, undefined],
  ] as const)(
    "parses %s with flag %s as %s",
    async (currencyId, flag, expected) => {
      const options = createBaseOptions();
      options.soap.execute.mockResolvedValue(
        createWsfeOperationResult("FECompConsultar", {
          ResultGet: { CbteDesde: 9, MonId: currencyId, CanMisMonExt: flag },
        })
      );
      const lookup = await createWsfeService(options).lookupVoucher({
        salesPoint: 1,
        voucherType: 6,
        number: 9,
      });
      expect(lookup.kind).toBe("found");
      if (lookup.kind !== "found") {
        throw new Error("fixture");
      }
      expect(lookup.voucher.sameCurrencyForeignCancellation).toBe(expected);
      expect(lookup.voucher.raw.CanMisMonExt).toBe(flag);
    }
  );
});

describe("identificadores enteros de FECompConsultar", () => {
  const coordinates = { number: 77, salesPoint: 1, voucherType: 6 };
  const valid = { CbteDesde: 77, CbteHasta: 77, PtoVta: 1, CbteTipo: 6 };

  function lookup(raw: Record<string, unknown>) {
    const options = createBaseOptions();
    options.soap.execute.mockResolvedValueOnce(
      createWsfeOperationResult("FECompConsultar", { ResultGet: raw })
    );
    return {
      options,
      result: createWsfeService(options).lookupVoucher(coordinates),
    };
  }

  describe.each([
    ["CbteDesde", 99_999_999],
    ["CbteHasta", 99_999_999],
    ["PtoVta", 99_999],
    ["CbteTipo", 999],
  ] as const)("campo %s", (field, max) => {
    it.each(["12abc", 0, max + 1])(
      "rechaza %s con un error tipado sin reintentar",
      async (value) => {
        const { options, result } = lookup({ ...valid, [field]: value });
        await expect(result).rejects.toMatchObject({
          name: "ArcaInvalidSoapResponseError",
          message: `Invalid WSFE ${field}`,
          service: "wsfe",
          operation: "FECompConsultar",
        });
        expect(options.soap.execute).toHaveBeenCalledOnce();
        expect(options.auth.login).toHaveBeenCalledOnce();
      }
    );
  });

  it.each([
    [{ CbteDesde: " 00077 " }, 77],
    [{ CbteHasta: " 00077 " }, 77],
    [{ CbteDesde: 1, CbteHasta: 1 }, 1],
    [{ CbteDesde: 99_999_999, CbteHasta: "99999999" }, 99_999_999],
  ] as const)("acepta el número explícito de %j", async (raw, number) => {
    await expect(lookup(raw).result).resolves.toMatchObject({
      kind: "found",
      voucher: { voucherNumber: number },
    });
  });

  it("rechaza la ausencia de ambos números en vez de inventar cero", async () => {
    await expect(
      lookup({ PtoVta: 1, CbteTipo: 6 }).result
    ).rejects.toMatchObject({
      name: "ArcaInvalidSoapResponseError",
      message: "Invalid WSFE voucher number",
      service: "wsfe",
      operation: "FECompConsultar",
    });
  });

  it.each(["CbteDesde", "CbteHasta"])(
    "no oculta %s nulo usando el otro número válido",
    async (field) => {
      await expect(
        lookup({ ...valid, [field]: null }).result
      ).rejects.toBeInstanceOf(ArcaInvalidSoapResponseError);
    }
  );

  it("conserva punto y tipo ausentes como opcionales", async () => {
    const found = await lookup({ CbteDesde: 77 }).result;
    expect(found.kind).toBe("found");
    if (found.kind !== "found") {
      throw new Error("Se esperaba el comprobante consultado");
    }
    expect(found.voucher).not.toHaveProperty("salesPoint");
    expect(found.voucher).not.toHaveProperty("voucherType");
  });

  it("acepta punto y tipo en sus límites sin perder la respuesta original", async () => {
    const raw = { CbteDesde: 77, PtoVta: " 99999 ", CbteTipo: "999" };
    await expect(lookup(raw).result).resolves.toMatchObject({
      kind: "found",
      voucher: { salesPoint: 99_999, voucherType: 999, raw },
    });
  });
});
