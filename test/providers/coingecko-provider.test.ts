import { CoinGeckoProvider } from "../../src/providers/coingecko-provider";

describe("CoinGeckoProvider", () => {
  let provider: CoinGeckoProvider;

  beforeEach(() => {
    provider = new CoinGeckoProvider();
  });

  describe("getProviderName", () => {
    test("should return 'coingecko'", () => {
      expect(provider.getProviderName()).toBe("coingecko");
    });
  });

  describe("supports", () => {
    test("should return true for crypto names", () => {
      expect(provider.supports({ name: "Bitcoin" } as any)).toBe(true);
      expect(provider.supports({ name: "Ethereum" } as any)).toBe(true);
    });

    test("should return true for ticker symbols", () => {
      expect(provider.supports({ tickerSymbol: "BTC" } as any)).toBe(true);
    });

    test("should return false for non-crypto securities", () => {
      expect(provider.supports({ name: "Apple Inc" } as any)).toBe(false);
    });
  });
});
