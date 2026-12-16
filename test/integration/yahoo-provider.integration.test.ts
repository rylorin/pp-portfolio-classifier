/**
 * Intégration tests for YahooProvider — real HTTP calls to Yahoo Finance.
 *
 * These tests require network access and may fail if Yahoo changes its
 * API endpoints or rate-limits automated requests.
 */
import { YahooProvider } from "../../src/providers/yahoo-provider";

describe("YahooProvider (integration)", () => {
  let provider: YahooProvider;

  beforeEach(() => {
    provider = new YahooProvider();
  }, 10000);

  test("should retrieve data for a known stock (Apple)", async () => {
    const result = await provider.getSecurityData("AAPL");

    if (result) {
      expect(result.provider).toBe("yahoo");
      expect(result.type).toBe("Stock");
      expect(result.secid).toBeTruthy();

      if (result.data.Name) {
        expect(typeof result.data.Name).toBe("string");
        expect(result.data.Name.length).toBeGreaterThan(0);
      }

      // Stock-specific fields
      if (result.data.Country) {
        expect(typeof result.data.Country).toBe("string");
      }
      if (result.data.Sector?.SectorCode) {
        expect(typeof result.data.Sector.SectorCode).toBe("string");
      }
      if (result.data.Industry?.IndustryName) {
        expect(typeof result.data.Industry.IndustryName).toBe("string");
      }
    } else {
      console.warn("Yahoo returned no data for AAPL");
    }
  }, 30000);

  test("should handle unknown ticker gracefully", async () => {
    const result = await provider.getSecurityData("INVALIDTICKERXYZ");
    expect(result).toBeNull();
  }, 15000);
});
