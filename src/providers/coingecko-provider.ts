import axios from "axios";
import { DataProvider, NormalizedSecurityData, SecurityDataResponse } from "./data-provider";
import { RateLimiter } from "./rate-limiter";
import { PPSecurity } from "../types";

/**
 * CoinGecko provider — pour les cryptomonnaies.
 *
 * API gratuite sans clé (rate-limited : ~10-30 appels/minute sans clé).
 * Fournit : nom, symbole, catégorie (DeFi, Layer 1, etc.), plateforme.
 *
 * Les cryptos sont classées en "Crypto" avec peu de données de breakdown
 * (pas de région/secteur au sens PP).
 *
 * Le rate-limiter est appliqué avant chaque appel pour éviter d'être blacklisté.
 */
export class CoinGeckoProvider implements DataProvider {
  private baseUrl: string;
  private static rateLimiter: RateLimiter;

  constructor() {
    this.baseUrl = "https://api.coingecko.com/api/v3";
  }

  static setRateLimiter(rateLimiter: RateLimiter): void {
    CoinGeckoProvider.rateLimiter = rateLimiter;
  }

  getProviderName(): string {
    return "coingecko";
  }

  supports(security: PPSecurity): boolean {
    // Les cryptos n'ont généralement pas d'ISIN. On détecte via le nom ou le ticker.
    const name = (security.name || "").toLowerCase();
    const cryptoKeywords = ["crypto", "bitcoin", "btc", "ethereum", "eth", "usdt", "usdc", "solana", "sol", "ada", "dot"];
    return cryptoKeywords.some((k) => name.includes(k)) || !!security.tickerSymbol;
  }

  async getSecurityData(identifier: string): Promise<SecurityDataResponse | null> {
    try {
      // Rechercher la crypto par nom/symbole/ISIN
      const coinId = await this.searchCoin(identifier);
      if (!coinId) {
        console.warn(`  ⚠️ CoinGecko: aucune crypto trouvée pour ${identifier}`);
        return null;
      }

      console.log(`  🔍 CoinGecko: fetching ${coinId}`);

      await CoinGeckoProvider.rateLimiter!.acquire("coingecko");
      const response = await axios.get(`${this.baseUrl}/coins/${coinId}`, {
        params: { localization: "false", tickers: "false", market_data: "false", community_data: "false", developer_data: "false", sparkline: "false" },
        timeout: 15000,
      });

      const coin = response.data;
      if (!coin) return null;

      const data: NormalizedSecurityData = {
        Name: coin.name,
      };

      // Catégorie CoinGecko (ex: "Decentralized Finance (DeFi)", "Layer 1")
      if (coin.category) {
        // On stocke la catégorie comme "secteur" pour information
        data.Industry = { IndustryName: coin.category };
      }

      return {
        type: "Crypto",
        data,
        secid: coinId,
        provider: "coingecko",
      };
    } catch (error: any) {
      console.error(`  ❌ CoinGecko provider failed for ${identifier}: ${error.message}`);
      return null;
    }
  }

  private async searchCoin(query: string): Promise<string | null> {
    // Si l'identifier ressemble déjà à un id CoinGecko (lowercase, pas d'espace)
    if (/^[a-z0-9\-]+$/.test(query) && query.length > 2) {
      // Vérifier rapidement que c'est un id valide
      try {
        await CoinGeckoProvider.rateLimiter!.acquire("coingecko");
        const response = await axios.get(`${this.baseUrl}/coins/${query}`, {
          params: { localization: "false", market_data: "false" },
          timeout: 5000,
        });
        if (response.data && response.data.id) return response.data.id;
      } catch (_error) {
        // Pas un id direct, on passe à la recherche
      }
    }

    // Recherche via l'endpoint search
    try {
      await CoinGeckoProvider.rateLimiter!.acquire("coingecko");
      const response = await axios.get(`${this.baseUrl}/search`, {
        params: { query },
        timeout: 10000,
      });

      const coins = response.data?.coins;
      if (coins && Array.isArray(coins) && coins.length > 0) {
        return coins[0].id;
      }
    } catch (_error) {
      // Ignorer
    }

    return null;
  }
}
