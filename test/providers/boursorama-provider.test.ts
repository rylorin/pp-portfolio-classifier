import { BoursoramaProvider } from "../../src/providers/boursorama-provider";

describe("BoursoramaProvider", () => {
  let provider: BoursoramaProvider;

  beforeEach(() => {
    provider = new BoursoramaProvider();
  });

  describe("getProviderName", () => {
    test("should return 'boursorama'", () => {
      expect(provider.getProviderName()).toBe("boursorama");
    });
  });

  describe("supports", () => {
    test("should return true for security with ISIN", () => {
      expect(provider.supports({ isin: "IE00B4L5Y983" } as any)).toBe(true);
    });

    test("should return true for security with ISIN override", () => {
      expect(provider.supports({ isinOverride: "IE00B4L5Y983" } as any)).toBe(true);
    });

    test("should return false for security without ISIN", () => {
      expect(provider.supports({ name: "Test" } as any)).toBe(false);
    });
  });
});
