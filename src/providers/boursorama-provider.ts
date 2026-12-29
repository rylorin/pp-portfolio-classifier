import axios from "axios";
import { load, CheerioAPI } from "cheerio";
import { DataProvider, NormalizedSecurityData, SecurityDataResponse } from "./data-provider";
import { RateLimiter } from "./rate-limiter";
import { PPSecurity } from "../types";

/**
 * Boursorama provider — scraping du site boursorama.com.
 *
 * Boursorama propose des pages détaillées par ETF/tracker avec :
 *  - le nom, l'ISIN, la classe d'actif
 *  - l'allocation géographique (pays avec pourcentages)
 *  - l'allocation sectorielle (secteurs avec pourcentages)
 *  - l'allocation d'actifs (Actions / Obligations / Liquidités)
 *  - le top 10 des holdings (nom, poids)
 *
 * Les données sont embarquées dans le HTML via :
 *  - Des blocs JSON amChartData pour les graphiques (pays, secteurs, actifs)
 *  - Des tableaux HTML avec data-gauge-current-step pour les holdings
 *
 * Convention de valeurs : tous les poids sont en pourcentage brut
 * (ex: 70.5 pour 70,5%), le Classifier applique le facteur *100.
 *
 * ⚠️ Boursorama utilise des codes internes (ex: 1rAIWDA) plutôt que l'ISIN
 * dans ses URLs. Ce provider tente de résoudre le code Boursorama à partir
 * de l'ISIN via la recherche du site, puis récupère la page de composition.
 *
 * Le rate-limiter est appliqué avant chaque appel pour éviter d'être blacklisté.
 */
export class BoursoramaProvider implements DataProvider {
  private baseUrl: string;
  private static rateLimiter: RateLimiter;

  constructor() {
    let cfg: Record<string, any> = {};
    try {
      const envCfg = (globalThis as any).process?.env?.BOURSORAMA_CONFIG;
      if (envCfg) {
        cfg = JSON.parse(envCfg as string);
      }
    } catch (_e) {
      // Ignorer les erreurs de parsing, utiliser les valeurs par défaut
    }
    this.baseUrl = (cfg.baseUrl as string) || "https://www.boursorama.com";
  }

  static setRateLimiter(rateLimiter: RateLimiter): void {
    BoursoramaProvider.rateLimiter = rateLimiter;
  }

  getProviderName(): string {
    return "boursorama";
  }

  supports(security: PPSecurity): boolean {
    return !!security.isin || !!security.isinOverride;
  }

  async getSecurityData(isin: string, _viewId?: string): Promise<SecurityDataResponse | null> {
    try {
      // 1. Trouver le code Boursorama à partir de l'ISIN
      const boursoramaCode = await this.resolveBoursoramaCode(isin);
      if (!boursoramaCode) {
        console.warn(`  ❌ Boursorama: aucun code trouvé pour ${isin}`);
        return null;
      }

      console.log(`  🔍 Boursorama: fetching composition for ${boursoramaCode}`);

      // 2. Récupérer la page de composition
      const profileUrl = `${this.baseUrl}/bourse/trackers/cours/composition/${boursoramaCode}/`;
      await BoursoramaProvider.rateLimiter!.acquire("boursorama");
      const response = await axios.get(profileUrl, {
        headers: {
          "user-agent":
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
          accept: "text/html,application/xhtml+xml",
        },
        timeout: 15000,
      });

      const html = response.data;
      const $ = load(html);

      // Vérifier que la page est bien une page ETF
      const pageTitle = $("title").text() || "";
      if (pageTitle.includes("Error") || pageTitle.includes("Not Found") || html.length < 1000) {
        console.warn(`  ❌ Boursorama: page non trouvée pour ${boursoramaCode}`);
        return null;
      }

      const data: NormalizedSecurityData = {};

      // 3. Nom de l'ETF
      const name = this.extractText($, "h1, .etf-name, [data-test='etf-name']");
      if (name) data.Name = name;

      // 4. Extraire les données des graphiques amChartData (JSON embarqué)
      const chartData = this.extractChartData(html);
      if (chartData) {
        // Allocation d'actifs (id: "portfolio")
        if (chartData.assetAllocation) {
          if (!data.Portfolios) data.Portfolios = [{}];
          data.Portfolios[0]!.AssetAllocations = chartData.assetAllocation;
        }
        // Répartition géographique (id: "regional")
        if (chartData.countryExposure) {
          if (!data.Portfolios) data.Portfolios = [{}];
          data.Portfolios[0]!.CountryExposure = chartData.countryExposure;
        }
        // Répartition sectorielle (id: "sector")
        if (chartData.sectorBreakdown) {
          if (!data.Portfolios) data.Portfolios = [{}];
          data.Portfolios[0]!.GlobalStockSectorBreakdown = chartData.sectorBreakdown;
        }
      }

      // 5. Holdings (top 10) depuis le tableau HTML
      const holdings = this.extractHoldings($);
      if (holdings.length > 0) {
        if (!data.Portfolios) data.Portfolios = [{}];
        data.Portfolios[0]!.PortfolioHoldings = holdings;
      }

      // Déterminer le type : ETF → Fund pour le classifier
      const type: SecurityDataResponse["type"] = "Fund";

      // Si aucune donnée n'a été extraite, la page n'existe pas
      if (!data.Name && (!data.Portfolios || data.Portfolios.length === 0)) {
        return null;
      }

      return {
        type,
        data,
        secid: isin,
        provider: "boursorama",
      };
    } catch (error: any) {
      console.error(`  ❌ Boursorama provider failed for ${isin}: ${error.message}`);
      return null;
    }
  }

  /* ── Résolution du code Boursorama à partir de l'ISIN ────────── */

  private async resolveBoursoramaCode(isin: string): Promise<string | null> {
    try {
      // Rechercher l'ETF sur Boursorama par ISIN
      const searchUrl = `${this.baseUrl}/recherche/?query=${encodeURIComponent(isin)}`;
      await BoursoramaProvider.rateLimiter!.acquire("boursorama");
      const response = await axios.get(searchUrl, {
        headers: {
          "user-agent":
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
          accept: "text/html,application/xhtml+xml",
        },
        timeout: 15000,
      });

      const html = response.data;

      // Chercher les liens vers les fiches trackers avec le code Boursorama
      // Format: /bourse/trackers/cours/1rAIWDA/
      const trackerRegex = /bourse\/trackers\/cours\/([a-zA-Z0-9]+)\//g;
      let match;
      const codes: string[] = [];
      while ((match = trackerRegex.exec(html)) !== null) {
        codes.push(match[1]);
      }

      if (codes.length === 0) return null;

      // Si un seul code, vérifier qu'il correspond à l'ISIN
      if (codes.length === 1) {
        const code = codes[0];
        try {
          const detailResponse = await axios.get(
            `${this.baseUrl}/bourse/trackers/cours/${code}/`,
            {
              headers: {
                "user-agent":
                  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
                accept: "text/html,application/xhtml+xml",
              },
              timeout: 10000,
            }
          );
          if (detailResponse.data.includes(isin)) {
            return code;
          }
        } catch (_e) {
          // Ignorer et retourner null
        }
        return null;
      }

      // Sinon, chercher celui dont la page de cours contient l'ISIN
      for (const code of codes) {
        try {
          const detailResponse = await axios.get(
            `${this.baseUrl}/bourse/trackers/cours/${code}/`,
            {
              headers: {
                "user-agent":
                  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
                accept: "text/html,application/xhtml+xml",
              },
              timeout: 10000,
            }
          );
          if (detailResponse.data.includes(isin)) {
            return code;
          }
        } catch (_e) {
          // Ignorer et continuer
        }
      }

      // Aucun code ne correspond à l'ISIN
      return null;
    } catch (_e) {
      return null;
    }
  }

  /* ── Extraction des données amChartData ────────────────────────── */

  private extractChartData(html: string): {
    assetAllocation?: Array<{ Type: string; Value: number; SalePosition?: string }>;
    countryExposure?: Array<{ Type: string; Value: number; SalePosition?: string }>;
    sectorBreakdown?: Array<{ Type: string; Value: number; SalePosition?: string }>;
  } | null {
    try {
      // Chercher tous les blocs amChartData avec leur id
      const chartRegex = /"id":"([^"]+)"[\s\S]*?"amChartData":\[([^\]]+)\]/g;
      const chartData: {
        assetAllocation?: Array<{ Type: string; Value: number; SalePosition?: string }>;
        countryExposure?: Array<{ Type: string; Value: number; SalePosition?: string }>;
        sectorBreakdown?: Array<{ Type: string; Value: number; SalePosition?: string }>;
      } = {};

      let match;
      while ((match = chartRegex.exec(html)) !== null) {
        const chartId = match[1];
        const dataJson = match[2];

        try {
          const dataArray = JSON.parse('[' + dataJson + ']');

          for (const item of dataArray) {
            const name = item.name;
            const value = item.value;

            if (!name || typeof value !== "number" || value <= 0) continue;

            console.debug(`  > Boursorama: chartId=${chartId}, name="${name}", value=${value}`);

            // Allocation d'actifs (id: "portfolio")
            if (chartId === "portfolio") {
              if (
                name === "Actions" ||
                name === "Obligations" ||
                name === "Trésorerie" ||
                name === "Liquidités" ||
                name === "Privilégiées" ||
                name === "Convertibles" ||
                name === "Autre"
              ) {
                if (!chartData.assetAllocation) chartData.assetAllocation = [];
                chartData.assetAllocation.push({ Type: name, Value: value, SalePosition: "N" });
              }
            }
            // Répartition géographique (pays)
            else if (this.isCountryName(name)) {
              if (!chartData.countryExposure) chartData.countryExposure = [];
              chartData.countryExposure.push({ Type: name, Value: value, SalePosition: "N" });
            }
            // Répartition sectorielle (secteurs)
            else if (this.isSectorName(name)) {
              if (!chartData.sectorBreakdown) chartData.sectorBreakdown = [];
              chartData.sectorBreakdown.push({ Type: name, Value: value, SalePosition: "N" });
            }
          }
        } catch (_e) {
          // Ignorer les erreurs de parsing pour ce chart
        }
      }

      return {
        assetAllocation: chartData.assetAllocation,
        countryExposure: chartData.countryExposure,
        sectorBreakdown: chartData.sectorBreakdown,
      };
    } catch (_e) {
      return null;
    }
  }

  private isCountryName(name: string): boolean {
    const countryNames = [
      "États-Unis", "États-Unis d'Amérique", "Japon", "Royaume-Uni", "Canada",
      "France", "Suisse", "Allemagne", "Espagne", "Italie", "Pays-Bas", "Australie",
      "Chine", "Irlande", "Luxembourg", "Suède", "Danemark", "Norvège", "Finlande",
      "Belgique", "Autriche", "Portugal", "Hong Kong", "Singapour", "Corée du Sud",
      "Taïwan", "Israël", "Brésil", "Mexique", "Chili", "Afrique du Sud",
      "Nouvelle-Zélande", "Pologne", "Tchéquie", "Hongrie", "Grèce", "Turquie",
      "Inde", "Indonésie", "Malaisie", "Thaïlande", "Vietnam", "Philippines",
      "Arabie saoudite", "Émirats arabes unis", "Qatar", "Koweït",
      "Etats-Unis", // Variante sans accent trouvée sur Boursorama
    ];
    return countryNames.includes(name);
  }

  private isSectorName(name: string): boolean {
    const sectorNames = [
      "Technologie", "Finance", "Services financiers", "Industrie", "Produits industriels",
      "Santé", "Biens de consommation cycliques", "Biens de consommation non cycliques",
      "Services de communication", "Énergie", "Matériaux de base", "Immobilier",
      "Services aux collectivités",
    ];
    return sectorNames.includes(name);
  }

  /* ── Holdings extraction ──────────────────────────────────────── */

  private extractHoldings($: CheerioAPI): Array<{ SecurityName: string; Weighting: number }> {
    const result: Array<{ SecurityName: string; Weighting: number }> = [];

    const holdingsSection = $("app-top-holdings");
    if (holdingsSection.length === 0) return result;

    const rows = holdingsSection.find("tbody tr");
    rows.each((_idx, rowEl) => {
      const rowText = $(rowEl).text().trim();

      // Extraire le nom de l'entreprise (dans un lien /fr/stock-profile/...)
      const nameMatch = rowText.match(/^(\d+)\s+([A-Za-z0-9À-ÿ\s\.\-&()]+?)\s+/);
      if (!nameMatch) return;

      const name = nameMatch[2].trim();
      if (!name || name.length < 2) return;

      // Extraire le poids (dernier pourcentage dans la ligne)
      const pctMatches = rowText.match(/(\d+[,.]\d+)\s*%/g);
      if (!pctMatches || pctMatches.length === 0) return;

      const lastPct = pctMatches[pctMatches.length - 1];
      const pct = parseFloat(lastPct.replace(",", "."));
      if (Number.isNaN(pct) || pct <= 0) return;

      result.push({ SecurityName: name, Weighting: pct });
    });

    return result;
  }

  /* ── Helpers ─────────────────────────────────────────────────────── */

  private extractText($: CheerioAPI, selector: string): string {
    const el = $(selector).first();
    return el ? el.text().trim() : "";
  }

}
