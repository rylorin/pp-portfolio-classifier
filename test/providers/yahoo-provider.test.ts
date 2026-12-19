import { YahooProvider } from "../../src/providers/yahoo-provider";

describe("YahooProvider", () => {
  let provider: YahooProvider;

  beforeEach(() => {
    provider = new YahooProvider();
  });

  describe("getProviderName", () => {
    test("should return 'yahoo'", () => {
      expect(provider.getProviderName()).toBe("yahoo");
    });
  });

  describe("supports", () => {
    test("should return true for security with ISIN", () => {
      expect(provider.supports({ isin: "US0378331005" } as any)).toBe(true);
    });

    test("should return true for security with tickerSymbol", () => {
      expect(provider.supports({ tickerSymbol: "AAPL" } as any)).toBe(true);
    });

    test("should return false for security without identifiers", () => {
      expect(provider.supports({ name: "Test" } as any)).toBe(false);
    });
  });
});
