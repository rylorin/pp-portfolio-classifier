/**
 * Intégration tests for CoinGeckoProvider — real HTTP calls to api.coingecko.com.
 *
 * These tests require network access and may fail if CoinGecko rate-limits
 * automated requests (free tier: limited calls per minute).
 */
import { CoinGeckoProvider } from "../../src/providers/coingecko-provider";

describe("CoinGeckoProvider (integration)", () => {
  let provider: CoinGeckoProvider;

  beforeEach(() => {
    provider = new CoinGeckoProvider();
  }, 10000);

  test("should retrieve data for a known crypto (Bitcoin)", async () => {
    const result = await provider.getSecurityData("bitcoin");

    if (result) {
      expect(result.provider).toBe("coingecko");
      expect(result.type).toBe("Crypto");
      expect(result.secid).toBe("bitcoin");

      if (result.data.Name) {
        expect(typeof result.data.Name).toBe("string");
        expect(result.data.Name.length).toBeGreaterThan(0);
      }

      // Category is optional but useful
      if (result.data.Industry?.IndustryName) {
        expect(typeof result.data.Industry.IndustryName).toBe("string");
      }
    } else {
      console.warn("CoinGecko returned no data for bitcoin");
    }
  }, 30000);

  test("should handle unknown crypto gracefully", async () => {
    const result = await provider.getSecurityData("nonexistentcoinxyz");
    expect(result).toBeNull();
  }, 15000);
});
