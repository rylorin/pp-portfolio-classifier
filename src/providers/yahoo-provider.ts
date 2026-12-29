import { DataProvider, NormalizedSecurityData, SecurityDataResponse } from "./data-provider";
import { RateLimiter } from "./rate-limiter";
import { PPSecurity } from "../types";

/**
 * Yahoo Finance provider.
 *
 * Utilise le module `yahoo-finance2` pour récupérer des informations
 * sur les actions, ETF et fonds :
 *  - Secteur, industrie, pays (pour les actions)
 *  - Quelques données de base pour les ETF/fonds
 *
 * Le module yahoo-finance2 est maintenu par la communauté et gère
 * les headers, cookies et rate limiting de Yahoo Finance automatiquement.
 *
 * Le rate-limiter est appliqué avant chaque appel pour éviter d'être blacklisté.
 */
export class YahooProvider implements DataProvider {
  private yf: any;
  private static rateLimiter: RateLimiter;

  constructor() {
    const YahooFinance = require("yahoo-finance2").default;
    this.yf = new YahooFinance({ suppressNotices: ["yahooSurvey"] });
  }

  static setRateLimiter(rateLimiter: RateLimiter): void {
    YahooProvider.rateLimiter = rateLimiter;
  }

  getProviderName(): string {
    return "yahoo";
  }

  supports(security: PPSecurity): boolean {
    return !!security.isin || !!security.isinOverride || !!security.tickerSymbol;
  }

  async getSecurityData(identifier: string): Promise<SecurityDataResponse | null> {
    try {
      // Yahoo utilise le ticker symbol, pas l'ISIN directement.
      const ticker = await this.resolveTicker(identifier);
      if (!ticker) {
        console.warn(`  ⚠️ Yahoo: aucun ticker trouvé pour ${identifier}`);
        return null;
      }

      console.log(`  🔍 Yahoo: fetching data for ${ticker}`);

      await YahooProvider.rateLimiter!.acquire("yahoo");
      // Appel 1: quote() pour obtenir le quoteType (EQUITY, ETF, etc.)
      const quoteResult: any = await this.yf.quote(ticker);
      const quoteType = quoteResult?.quoteType;

      await YahooProvider.rateLimiter!.acquire("yahoo");
      // Appel 2: quoteSummary() pour obtenir les détails (secteur, industrie, pays)
      const summaryResult: any = await this.yf.quoteSummary(ticker, {
        modules: ["assetProfile", "summaryProfile", "defaultKeyStatistics"],
      });

      if (!quoteResult && !summaryResult) {
        console.warn(`  ⚠️ Yahoo: pas de résultat pour ${ticker}`);
        return null;
      }

      const data: NormalizedSecurityData = {};

      // Informations de base (depuis quoteSummary ou quote)
      if (summaryResult?.longName) data.Name = summaryResult.longName;
      if (quoteResult?.longName && !data.Name) data.Name = quoteResult.longName;
      if (summaryResult?.shortName && !data.Name) data.Name = summaryResult.shortName;
      if (quoteResult?.shortName && !data.Name) data.Name = quoteResult.shortName;

      // --- Stock-specific fields (depuis quoteSummary assetProfile/summaryProfile) ---
      if (summaryResult?.assetProfile?.country) data.Country = summaryResult.assetProfile.country;
      if (summaryResult?.assetProfile?.sector) data.Sector = { SectorCode: summaryResult.assetProfile.sector };
      if (summaryResult?.assetProfile?.industry) data.Industry = { IndustryName: summaryResult.assetProfile.industry };
      if (summaryResult?.summaryProfile?.sector && !data.Sector?.SectorCode) {
        data.Sector = { SectorCode: summaryResult.summaryProfile.sector };
      }
      if (summaryResult?.summaryProfile?.industry && !data.Industry?.IndustryName) {
        data.Industry = { IndustryName: summaryResult.summaryProfile.industry };
      }
      if (summaryResult?.summaryProfile?.country && !data.Country) {
        data.Country = summaryResult.summaryProfile.country;
      }

      // Déterminer le type (depuis quote quoteType)
      const type: SecurityDataResponse["type"] =
        quoteType === "EQUITY" || quoteType === "STOCK" ? "Stock"
          : quoteType === "ETF" ? "Fund"
          : "Unknown";

      return {
        type,
        data,
        secid: ticker,
        provider: "yahoo",
      };
    } catch (error: any) {
      console.error(`  ❌ Yahoo provider failed for ${identifier}: ${error.message}`);
      return null;
    }
  }

  private async resolveTicker(identifier: string): Promise<string | null> {
    // Si l'identifier ressemble déjà à un ticker (pas de tiret, courte, alphanumérique)
    if (/^[A-Z]{1,5}$/.test(identifier)) {
      return identifier;
    }

    // Sinon, chercher par ISIN via Yahoo search
    try {
      const searchResult = await this.yf.search(identifier);
      const quotes = searchResult?.quotes;
      if (quotes && Array.isArray(quotes) && quotes.length > 0) {
        // Retourner le premier résultat avec un symbole
        return quotes[0].symbol || null;
      }
    } catch (_error) {
      // Ignorer, on retourne null
    }
    return null;
  }
}
