import { LegacyProvider } from "../../src/providers/legacy-provider";

jest.mock("config", () => ({
  get: jest.fn((key: string) => {
    if (key === "legacy") {
      return {
        baseUrl: "https://api-global.morningstar.com/sal-service",
        authToken: "test-token",
        isin2secid: {
          "IE00B4L5Y983": "123456",
          "US0378331005": "789012",
        },
        isin2secidFile: null,
      };
    }
    return undefined;
  }),
  has: jest.fn(() => false),
}));

jest.mock("axios", () => ({
  get: jest.fn(),
}));

import axios from "axios";
import { PPSecurity } from "../../src/types";
import { RateLimiter } from "../../src/providers/rate-limiter";

const mockedAxios = axios as jest.Mocked<typeof axios>;

// Mock rate limiter
const mockRateLimiter = {
  acquire: jest.fn().mockResolvedValue(undefined),
  getRemainingCalls: jest.fn().mockReturnValue(100),
  reset: jest.fn(),
} as unknown as RateLimiter;

describe("LegacyProvider", () => {
  let provider: LegacyProvider;

  beforeEach(() => {
    provider = new LegacyProvider();
    LegacyProvider.setRateLimiter(mockRateLimiter);
    jest.clearAllMocks();
  });

  describe("getProviderName", () => {
    test('should return "legacy"', () => {
      expect(provider.getProviderName()).toBe("legacy");
    });
  });

  describe("supports", () => {
    test("should return true when security has an ISIN", () => {
      expect(provider.supports({ isin: "IE00B4L5Y983" } as PPSecurity)).toBe(true);
    });

    test("should return true when security has an isinOverride", () => {
      expect(
        provider.supports({ isinOverride: "IE00B4L5Y983" } as PPSecurity),
      ).toBe(true);
    });

    test("should return false when security has no ISIN", () => {
      expect(provider.supports({ name: "Unknow security" } as PPSecurity)).toBe(false);
    });
  });

  describe("getSecurityData", () => {
    test("should return null when no secid mapping exists for the ISIN", async () => {
      const result = await provider.getSecurityData("US9999999999");
      expect(result).toBeNull();
      expect(mockedAxios.get).not.toHaveBeenCalled();
    });

    test("should return null when AUTH_TOKEN is not configured", async () => {
      // Créer un provider sans token
      const noTokenProvider = new (LegacyProvider as any)();
      noTokenProvider.authToken = "";
      const result = await noTokenProvider.getSecurityData("IE00B4L5Y983");
      expect(result).toBeNull();
      expect(mockedAxios.get).not.toHaveBeenCalled();
    });

    test("should return normalized fund data (asset allocation, region, sector)", async () => {
      mockedAxios.get.mockImplementation((url: string) => {
        if (url.includes("/asset/")) {
          return Promise.resolve({
            data: {
              allocationMap: {
                AssetAllocUSEquity: { netAllocation: 70 },
                AssetAllocBond: { netAllocation: 20 },
                AssetAllocCash: { netAllocation: 10 },
              },
            },
          });
        }
        if (url.includes("/regionalSector/")) {
          return Promise.resolve({
            data: {
              fundPortfolio: {
                northAmerica: { percent: 60 },
                europeDeveloped: { percent: 40 },
              },
            },
          });
        }
        if (url.includes("/sector/")) {
          return Promise.resolve({
            data: {
              EQUITY: {
                fundPortfolio: {
                  technology: { percent: 50 },
                  healthcare: { percent: 50 },
                },
              },
            },
          });
        }
        if (url.includes("/weighting/")) {
          return Promise.resolve({ data: {} });
        }
        return Promise.resolve({ data: null });
      });

      const result = await provider.getSecurityData("IE00B4L5Y983");

      expect(result).not.toBeNull();
      expect(result?.provider).toBe("legacy");
      expect(result?.type).toBe("Fund");
      expect(result?.secid).toBe("123456");

      const portfolios = result?.data.Portfolios;
      expect(portfolios?.length).toBe(1);

      const allocations = portfolios?.[0]?.AssetAllocations;
      expect(allocations).toEqual(
        expect.arrayContaining([
          { Type: "Stocks", Value: 70 },
          { Type: "Bonds", Value: 20 },
          { Type: "Cash", Value: 10 },
        ]),
      );

      const regions = portfolios?.[0]?.RegionalExposure;
      expect(regions).toEqual(
        expect.arrayContaining([
          { Type: "North America", Value: 60 },
          { Type: "Europe Developed", Value: 40 },
        ]),
      );

      const sectors = portfolios?.[0]?.GlobalStockSectorBreakdown;
      expect(sectors).toEqual(
        expect.arrayContaining([
          { Type: "Technology", Value: 50 },
          { Type: "Healthcare", Value: 50 },
        ]),
      );
    });

    test("should pass access_token in request params", async () => {
      mockedAxios.get.mockResolvedValue({ data: { allocationMap: {} } });

      await provider.getSecurityData("IE00B4L5Y983");

      expect(mockedAxios.get).toHaveBeenCalled();
      const call = mockedAxios.get.mock.calls[0];
      expect(call).toBeDefined();
      const options = call?.[1];
      expect(options?.params.access_token).toBe("test-token");
    });
  });

  describe("getSecurityDataForSecurity", () => {
    test("should route to stock endpoints when hintType is Stock", async () => {
      mockedAxios.get.mockImplementation((url: string) => {
        if (url.includes("/equityOverview/")) {
          return Promise.resolve({
            data: {
              securityName: "Apple Inc",
              investmentStyle: "3",
              sector: "101",
            },
          });
        }
        if (url.includes("/companyProfile/")) {
          return Promise.resolve({ data: { contact: { country: "UnitedStates" } } });
        }
        return Promise.resolve({ data: null });
      });

      const result = await provider.getSecurityDataForSecurity(
        { isin: "US0378331005", name: "Apple" } as PPSecurity,
        "Stock",
      );

      expect(result).not.toBeNull();
      expect(result?.type).toBe("Stock");
      expect(result?.data.Name).toBe("Apple Inc");
      expect(result?.data.QuantitativeFairValue?.InvestmentStyle).toBe("Large Growth");
      expect(result?.data.Sector?.SectorCode).toBe("101");
      expect(result?.data.Country).toBe("UnitedStates");
    });
  });
});
