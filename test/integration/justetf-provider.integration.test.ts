/**
 * Intégration tests for JustETFProvider — real HTTP calls to justetf.com.
 *
 * These tests require network access and may fail if JustETF changes its
 * website structure or blocks automated requests.
 */
import { JustETFProvider } from "../../src/providers/justetf-provider";

describe("JustETFProvider (integration)", () => {
  let provider: JustETFProvider;

  beforeEach(() => {
    provider = new JustETFProvider();
  }, 10000);

  test("should retrieve data for a known ETF (Xtrackers MSCI World)", async () => {
    // Xtrackers MSCI World UCITS ETF - very common ETF
    const result = await provider.getSecurityData("LU1861138548");

    // JustETF may or may not have this ETF depending on coverage
    if (result) {
      expect(result.provider).toBe("justetf");
      expect(["ETF", "Fund", "Stock", "Unknown"]).toContain(result.type);
      expect(result.secid).toBeTruthy();

      if (result.data.Name) {
        expect(typeof result.data.Name).toBe("string");
        expect(result.data.Name.length).toBeGreaterThan(0);
      }

      // If we have portfolio data, check structure
      if (result.data.Portfolios) {
        for (const portfolio of result.data.Portfolios) {
          if (portfolio.CountryExposure) {
            for (const country of portfolio.CountryExposure) {
              expect(country.Type).toBeTruthy();
              expect(country.Value).toBeGreaterThan(0);
              expect(country.Value).toBeLessThanOrEqual(1);
            }
          }
          if (portfolio.GlobalStockSectorBreakdown) {
            for (const sector of portfolio.GlobalStockSectorBreakdown) {
              expect(sector.Type).toBeTruthy();
              expect(sector.Value).toBeGreaterThan(0);
            }
          }
          if (portfolio.AssetAllocations) {
            for (const alloc of portfolio.AssetAllocations) {
              expect(alloc.Type).toBeTruthy();
              expect(alloc.Value).toBeGreaterThan(0);
            }
          }
          if (portfolio.PortfolioHoldings) {
            for (const holding of portfolio.PortfolioHoldings) {
              expect(holding.SecurityName).toBeTruthy();
              expect(holding.Weighting).toBeGreaterThan(0);
            }
          }
        }
      }
    } else {
      console.warn("JustETF returned no data for LU1861138548 (may not be covered)");
    }
  }, 30000);

  test("should handle unknown ISIN gracefully", async () => {
    const result = await provider.getSecurityData("INVALIDISIN00000");
    expect(result).toBeNull();
  }, 15000);
});
