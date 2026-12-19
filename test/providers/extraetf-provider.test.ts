import { ExtraETFProvider } from "../../src/providers/extraetf-provider";

describe("ExtraETFProvider", () => {
  let provider: ExtraETFProvider;

  beforeEach(() => {
    provider = new ExtraETFProvider();
  });

  describe("getProviderName", () => {
    test("should return 'extraetf'", () => {
      expect(provider.getProviderName()).toBe("extraetf");
    });
  });

  describe("supports", () => {
    test("should return true for security with ISIN", () => {
      expect(provider.supports({ isin: "IE00B4L5Y983" } as any)).toBe(true);
    });

    test("should return false for security without ISIN", () => {
      expect(provider.supports({ name: "Test" } as any)).toBe(false);
    });
  });
});
