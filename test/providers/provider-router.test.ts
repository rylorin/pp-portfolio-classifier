import { ProviderRouter } from "../../src/providers/provider-router";
import { DataProvider, SecurityDataResponse } from "../../src/providers/data-provider";
import { PPSecurity } from "../../src/types";

const mockResult: SecurityDataResponse = {
  type: "Fund",
  data: {
    Name: "Test Fund",
    Portfolios: [{ CountryExposure: [{ Type: "États-Unis", Value: 0.6, SalePosition: "N" }] }],
  },
  secid: "FR0010527275",
  provider: "justetf",
};

function makeMockProvider(name: string, supportsResult = true): jest.Mocked<DataProvider> {
  return {
    getProviderName: jest.fn(() => name),
    supports: jest.fn((_security: PPSecurity) => supportsResult) as jest.Mock,
    getSecurityData: jest.fn(),
    getSecurityDataForSecurity: jest.fn(),
    ...(name === "morningstar" ? { getSalData: jest.fn() } : {}),
  };
}

describe("ProviderRouter", () => {
  let router: ProviderRouter;
  let mockMorningstar: jest.Mocked<DataProvider>;
  let mockJustETF: jest.Mocked<DataProvider>;
  let mockYahoo: jest.Mocked<DataProvider>;
  let mockCoinGecko: jest.Mocked<DataProvider>;

  beforeEach(() => {
    jest.clearAllMocks();

    mockMorningstar = makeMockProvider("morningstar");
    mockJustETF = makeMockProvider("justetf");
    mockYahoo = makeMockProvider("yahoo");
    mockCoinGecko = makeMockProvider("coingecko", false);

    router = new ProviderRouter();

    // Replace internal providers with mocks
    (router as any).providers = new Map([
      ["morningstar", mockMorningstar],
      ["justetf", mockJustETF],
      ["yahoo", mockYahoo],
      ["coingecko", mockCoinGecko],
    ]);
  });

  describe("getProviderName", () => {
    test("should return 'router'", () => {
      expect(router.getProviderName()).toBe("router");
    });
  });

  describe("supports", () => {
    test("should return true if any provider supports the security", () => {
      mockJustETF.supports.mockReturnValue(true);
      expect(router.supports({ isin: "FR0010527275" } as any)).toBe(true);
    });

    test("should return false if no provider supports the security", () => {
      mockJustETF.supports.mockReturnValue(false);
      mockMorningstar.supports.mockReturnValue(false);
      mockYahoo.supports.mockReturnValue(false);
      mockCoinGecko.supports.mockReturnValue(false);
      expect(router.supports({ name: "Test" } as any)).toBe(false);
    });
  });

  describe("getSecurityDataForSecurity (routing)", () => {
    const security: PPSecurity = {
      uuid: "test-uuid",
      name: "Test ETF",
      isin: "FR0010527275",
    };

    test("should try providers in routing order for ETF", async () => {
      mockJustETF.getSecurityData.mockResolvedValueOnce(mockResult);

      const result = await router.getSecurityDataForSecurity(security, "ETF");

      expect(result).toEqual(mockResult);
      expect(mockJustETF.getSecurityData).toHaveBeenCalledWith("FR0010527275", undefined);
      expect(mockMorningstar.getSecurityData).toHaveBeenCalledWith("FR0010527275", undefined);
    });

    test("should fall back to next provider when first returns null", async () => {
      mockMorningstar.getSecurityData.mockResolvedValueOnce(null);
      mockJustETF.getSecurityData.mockResolvedValueOnce(mockResult);

      const result = await router.getSecurityDataForSecurity(security, "ETF");

      expect(result).toEqual(mockResult);
      expect(mockMorningstar.getSecurityData).toHaveBeenCalledTimes(1);
      expect(mockJustETF.getSecurityData).toHaveBeenCalledTimes(1);
    });

    test("should return null when all providers fail", async () => {
      mockJustETF.getSecurityData.mockResolvedValueOnce(null);
      mockMorningstar.getSecurityData.mockResolvedValueOnce(null);

      const result = await router.getSecurityDataForSecurity(security, "ETF");

      expect(result).toBeNull();
    });

    test("should skip providers that don't support the security", async () => {
      mockJustETF.supports.mockReturnValue(false);
      mockMorningstar.supports.mockReturnValue(true);
      mockMorningstar.getSecurityData.mockResolvedValueOnce(mockResult);

      const result = await router.getSecurityDataForSecurity(security, "ETF");

      expect(result).toEqual(mockResult);
      expect(mockJustETF.getSecurityData).not.toHaveBeenCalled();
      expect(mockMorningstar.getSecurityData).toHaveBeenCalled();
    });

    test("should handle security without ISIN", async () => {
      const noIsinSecurity: PPSecurity = {
        uuid: "test-uuid",
        name: "Test",
      };

      const result = await router.getSecurityDataForSecurity(noIsinSecurity, "ETF");

      expect(result).toBeNull();
    });

    test("should detect crypto asset class from name", async () => {
      const cryptoSecurity: PPSecurity = {
        uuid: "test-uuid",
        name: "Bitcoin",
        isin: "CRYPTO001",
      };

      mockCoinGecko.supports.mockReturnValue(true);
      mockCoinGecko.getSecurityData.mockResolvedValueOnce(mockResult);

      await router.getSecurityDataForSecurity(cryptoSecurity);

      expect(mockCoinGecko.getSecurityData).toHaveBeenCalledWith("CRYPTO001", undefined);
    });

    test("should use defaultOrder when no routing config for asset class", async () => {
      const unknownSecurity: PPSecurity = {
        uuid: "test-uuid",
        name: "Unknown Security",
        isin: "UNKNOWN001",
      };

      mockMorningstar.getSecurityData.mockResolvedValueOnce(mockResult);

      await router.getSecurityDataForSecurity(unknownSecurity, "Unknown");

      expect(mockMorningstar.getSecurityData).toHaveBeenCalledWith("UNKNOWN001", undefined);
    });
  });

  describe("getSecurityData (direct ISIN, no security context)", () => {
    test("should try providers in default order", async () => {
      mockMorningstar.getSecurityData.mockResolvedValueOnce(mockResult);

      const result = await router.getSecurityData("FR0010527275");

      expect(result).toEqual(mockResult);
      expect(mockMorningstar.getSecurityData).toHaveBeenCalledWith("FR0010527275");
    });

    test("should fall back through default order", async () => {
      mockMorningstar.getSecurityData.mockResolvedValueOnce(null);
      mockJustETF.getSecurityData.mockResolvedValueOnce(mockResult);

      const result = await router.getSecurityData("FR0010527275");

      expect(result).toEqual(mockResult);
      expect(mockMorningstar.getSecurityData).toHaveBeenCalledTimes(1);
      expect(mockJustETF.getSecurityData).toHaveBeenCalledTimes(1);
    });
  });

  describe("getSalData", () => {
    test("should delegate to Morningstar provider", async () => {
      (mockMorningstar.getSalData as jest.Mock).mockResolvedValueOnce({ data: "sal" });

      const result = await router.getSalData("secid-123", "stock/equityOverview");

      expect(result).toEqual({ data: "sal" });
      expect(mockMorningstar.getSalData).toHaveBeenCalledWith(
        "secid-123",
        "stock/equityOverview",
      );
    });

    test("should return null if Morningstar has no getSalData", async () => {
      const routerWithoutSal = new ProviderRouter();
      (routerWithoutSal as any).providers = new Map([
        ["morningstar", { ...mockMorningstar, getSalData: undefined }],
      ]);

      const result = await routerWithoutSal.getSalData("secid-123", "stock/equityOverview");

      expect(result).toBeNull();
    });
  });
});
