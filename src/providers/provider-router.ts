import config from "config";
import { DataProvider, SecurityDataResponse } from "./data-provider";
import { MorningstarProvider } from "./morningstar-provider";
import { JustETFProvider } from "./justetf-provider";
import { ExtraETFProvider } from "./extraetf-provider";
import { BoursoramaProvider } from "./boursorama-provider";
import { YahooProvider } from "./yahoo-provider";
import { CoinGeckoProvider } from "./coingecko-provider";
import { LegacyProvider } from "./legacy-provider";
import { RateLimiter } from "./rate-limiter";
import { PPSecurity } from "../types";

/**
 * ProviderRouter essaie plusieurs providers en séquence jusqu'à ce qu'un
 * retourne des données valides pour une sécurité.
 *
 * L'ordre d'essai est défini par la configuration "routing" qui mappe
 * chaque classe d'actif à une liste de providers prioritaires.
 */
export class ProviderRouter implements DataProvider {
  private providers: Map<string, DataProvider> = new Map();
  private routing: Record<string, string[]> = {};
  private defaultProviders: string[] = [];
  private rateLimiter!: RateLimiter;

  constructor() {
    // Charger la config de rate limiting
    this.loadRateLimitConfig();

    // Enregistrer tous les providers disponibles
    this.register(new MorningstarProvider());
    this.register(new JustETFProvider());
    this.register(new ExtraETFProvider());
    this.register(new BoursoramaProvider());
    this.register(new YahooProvider());
    this.register(new CoinGeckoProvider());
    this.register(new LegacyProvider());

    // Partager le rate limiter avec tous les providers
    MorningstarProvider.setRateLimiter(this.rateLimiter);
    JustETFProvider.setRateLimiter(this.rateLimiter);
    ExtraETFProvider.setRateLimiter(this.rateLimiter);
    BoursoramaProvider.setRateLimiter(this.rateLimiter);
    YahooProvider.setRateLimiter(this.rateLimiter);
    CoinGeckoProvider.setRateLimiter(this.rateLimiter);
    LegacyProvider.setRateLimiter(this.rateLimiter);

    // Charger la configuration de routing
    this.loadRoutingConfig();
  }

  private loadRateLimitConfig(): void {
    try {
      const rateLimitConfig = config.get("providers.rateLimit") as {
        maxCalls: number;
        windowMs: number;
      } | undefined;
      if (rateLimitConfig) {
        this.rateLimiter = new RateLimiter(
          rateLimitConfig.maxCalls,
          rateLimitConfig.windowMs,
        );
      } else {
        // Valeur par défaut : 5 appels par minute
        this.rateLimiter = new RateLimiter(5, 60000);
      }
    } catch (_e) {
      this.rateLimiter = new RateLimiter(5, 60000);
    }
  }

  getProviderName(): string {
    return "router";
  }

  supports(security: PPSecurity): boolean {
    // Le router supporte toute sécurité qui a au moins un provider compatible
    return [...this.providers.values()].some((p) => p.supports(security));
  }

  private register(provider: DataProvider): void {
    this.providers.set(provider.getProviderName(), provider);
  }

  private loadRoutingConfig(): void {
    try {
      const routing = config.get("routing") as Record<string, string[]>;
      if (routing) this.routing = routing;
    } catch (_e) {
      // Pas de config routing → utiliser les défauts
    }

    try {
      const defaults = config.get("providers.defaultOrder") as string[];
      if (defaults) this.defaultProviders = defaults;
    } catch (_e) {
      this.defaultProviders = ["morningstar", "justetf", "yahoo", "coingecko"];
    }
  }

  /**
   * Détermine la classe d'actif probable d'une sécurité à partir de son nom,
   * de son type PP ou des hint du provider.
   */
  private detectAssetClass(security: PPSecurity, hintType?: string): string {
    if (hintType) return hintType;

    const name = (security.name || "").toLowerCase();
    const cryptoKeywords = ["crypto", "bitcoin", "btc", "ethereum", "eth", "usdt", "usdc"];
    if (cryptoKeywords.some((k) => name.includes(k))) return "Crypto";

    const etfKeywords = ["etf", "tracker"];
    if (etfKeywords.some((k) => name.includes(k))) return "ETF";

    const fundKeywords = ["fonds", "fund", "sicav", "fcpc", "open-end"];
    if (fundKeywords.some((k) => name.includes(k))) return "Fund";

    return "Stock";
  }

  async getSecurityData(identifier: string): Promise<SecurityDataResponse | null> {
    // Le router est appelé par le Classifier avec un ISIN. Il n'a pas
    // accès au PPSecurity ici, donc il essaie tous les providers
    // dans l'ordre par défaut.
    //
    // Pour un routing intelligent par classe d'actif, voir
    // getSecurityDataForSecurity() qui accepte un PPSecurity.

    const providerOrder = this.defaultProviders;
    const errors: string[] = [];

    for (const providerName of providerOrder) {
      const provider = this.providers.get(providerName);
      if (!provider) continue;

      try {
        const result = await provider.getSecurityData(identifier);
        if (result && result.data && this.hasMeaningfulDataBasic(result)) {
          console.log(`  ✅ Données récupérées via ${providerName} pour ${identifier}`);
          return result;
        }
      } catch (error: any) {
        errors.push(`${providerName}: ${error.message}`);
        console.warn(`  ❌ Provider ${providerName} a échoué pour ${identifier}: ${error.message}`);
      }
    }

    if (errors.length > 0) {
      console.debug(`  ❌ Tous les providers ont échoué pour ${identifier}:`, errors);
    }

    return null;
  }

  /**
   * Version avec contexte de sécurité pour un routing intelligent par classe d'actif.
   */
  async getSecurityDataForSecurity(
    security: PPSecurity,
    hintType?: string,
    viewId?: string,
  ): Promise<SecurityDataResponse | null> {
    const assetClass = this.detectAssetClass(security, hintType);
    const providerOrder = this.routing[assetClass] || this.defaultProviders;
    const isin = security.isinOverride || security.isin;

    console.log(`  🎯 Classe d'actif détectée: ${assetClass}, providers: ${providerOrder.join(", ")}`);

    if (!isin) {
      console.warn(`  ❌ Aucune ISIN trouvée pour ${security.name}, impossible de router.`);
      return null;
    }

    const errors: string[] = [];

    for (const providerName of providerOrder) {
      const provider = this.providers.get(providerName);
      if (!provider) continue;
      if (!provider.supports(security)) {
        console.debug(`  > ${providerName} ne supporte pas cette sécurité, ignoré.`);
        continue;
      }

      try {
        const result = await provider.getSecurityData(isin, viewId);
        if (result && result.data && this.hasMeaningfulData(result, assetClass)) {
          console.log(`  ✅ Données récupérées via ${providerName} pour ${isin}`);
          return result;
        } else if (result && result.data) {
          console.debug(`  ⚠️ ${providerName} a retourné des données vides pour ${isin}, essai du provider suivant...`);
        }
      } catch (error: any) {
        errors.push(`${providerName}: ${error.message}`);
        console.warn(`  ❌ Provider ${providerName} a échoué pour ${isin}: ${error.message}`);
      }
    }

    if (errors.length > 0) {
      console.debug(`  ❌ Tous les providers ont échoué pour ${isin}:`, errors);
    }

    return null;
  }

  getSalData(secid: string, endpoint: string): Promise<any> {
    const morningstar = this.providers.get("morningstar");
    if (morningstar && typeof morningstar.getSalData === "function") {
      return morningstar.getSalData(secid, endpoint as any);
    }
    return Promise.resolve(null);
  }

  /* ── Validation des données ──────────────────────────────────────── */

  /**
   * Vérifie que le résultat contient des données exploitables pour la classe d'actif donnée.
   * Retourne false si les données sont vides (ex: juste un nom sans breakdown),
   * ce qui permet au router de basculer sur le provider suivant.
   */
  private hasMeaningfulData(result: SecurityDataResponse, assetClass: string): boolean {
    const data = result.data;
    if (!data) return false;

    switch (assetClass) {
      case "ETF":
      case "Fund": {
        const portfolios = data.Portfolios;
        if (!portfolios || portfolios.length === 0) return false;
        const p = portfolios[0];
        const hasData =
          !!(p.AssetAllocations && p.AssetAllocations.length > 0) ||
          !!(p.RegionalExposure && p.RegionalExposure.length > 0) ||
          !!(p.CountryExposure && p.CountryExposure.length > 0) ||
          !!(p.GlobalStockSectorBreakdown && p.GlobalStockSectorBreakdown.length > 0) ||
          !!(p.GlobalBondSectorBreakdownLevel2 && p.GlobalBondSectorBreakdownLevel2.length > 0) ||
          !!(p.StyleBoxBreakdown && p.StyleBoxBreakdown.length > 0) ||
          !!(p.PortfolioHoldings && p.PortfolioHoldings.length > 0);
        return hasData;
      }
      case "Stock":
        // Pour une action, le nom suffit : l'asset_type "Stock" sera appliqué
        // via stockConfig même sans pays/secteur/industrie.
        return !!data.Name;
      case "Crypto":
        return !!data.Name;
      default:
        // Pour Unknown, on accepte si au moins un nom est présent
        return !!data.Name;
    }
    return false;
  }

  /**
   * Validation basique sans connaissance de la classe d'actif.
   * Utilisée par getSecurityData() qui n'a pas accès au PPSecurity.
   */
  private hasMeaningfulDataBasic(result: SecurityDataResponse): boolean {
    const data = result.data;
    if (!data) return false;
    const portfolios = data.Portfolios;
    if (portfolios && portfolios.length > 0) {
      const p = portfolios[0];
      return !!(
        (p.AssetAllocations && p.AssetAllocations.length > 0) ||
        (p.RegionalExposure && p.RegionalExposure.length > 0) ||
        (p.CountryExposure && p.CountryExposure.length > 0) ||
        (p.GlobalStockSectorBreakdown && p.GlobalStockSectorBreakdown.length > 0) ||
        (p.PortfolioHoldings && p.PortfolioHoldings.length > 0)
      );
    }
    return !!data.Country || !!data.Sector || !!data.Name;
  }
}
