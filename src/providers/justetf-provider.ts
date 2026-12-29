import axios from "axios";
import { load, CheerioAPI } from "cheerio";
import { DataProvider, NormalizedSecurityData, SecurityDataResponse } from "./data-provider";
import { RateLimiter } from "./rate-limiter";
import { PPSecurity } from "../types";

/**
 * JustETF provider — scraping du site justetf.com.
 *
 * JustETF ne propose pas d'API publique officielle. Ce provider récupère
 * les pages HTML des ETF/fonds et en extrait :
 *  - le nom, l'ISIN, le type (ETF / Fonds)
 *  - l'allocation géographique (pays / régions)
 *  - l'allocation sectorielle
 *  - le top 10 des holdings
 *  - la classe d'actif (Actions / Obligations / Liquidités)
 *
 * ⚠️ Le scraping est fragile : si JustETF modifie son HTML, ce provider
 * devra être mis à jour. Un fallback vers Morningstar est recommandé.
 *
 * Stratégie : parcourir toutes les tables HTML et les identifier par leur
 * contenu (mots-clés) plutôt que par des sélecteurs CSS qui ne matche pas
 * la structure réelle du site.
 */
export class JustETFProvider implements DataProvider {
  private baseUrl: string;
  private language: string;
  private static rateLimiter: RateLimiter;

  constructor() {
    let cfg: Record<string, any> = {};
    try {
      const envCfg = (globalThis as any).process?.env?.JUSTETF_CONFIG;
      if (envCfg) {
        cfg = JSON.parse(envCfg as string);
      }
    } catch (_e) {
      // Ignorer les erreurs de parsing, utiliser les valeurs par défaut
    }
    this.baseUrl = (cfg.baseUrl as string) || "https://www.justetf.com";
    this.language = (cfg.language as string) || "fr";
  }

  static setRateLimiter(rateLimiter: RateLimiter): void {
    JustETFProvider.rateLimiter = rateLimiter;
  }

  getProviderName(): string {
    return "justetf";
  }

  supports(security: PPSecurity): boolean {
    // JustETF couvre principalement les ETF et certains fonds
    return !!security.isin || !!security.isinOverride;
  }

  async getSecurityData(isin: string, _viewId?: string): Promise<SecurityDataResponse | null> {
    try {
      const profileUrl = `${this.baseUrl}/${this.language}/etf-profile.html?isin=${isin}`;
      console.log(`  🔍 JustETF: fetching ${profileUrl}`);

      await JustETFProvider.rateLimiter!.acquire("justetf");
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

      // Vérifier que la page est bien une page ETF (pas une page d'erreur)
      const pageTitle = $("title").text() || "";
      if (pageTitle.includes("Error") || pageTitle.includes("Not Found") || html.length < 1000) {
        console.warn(`  ❌ JustETF: page non trouvée pour ${isin}`);
        return null;
      }

      const data: NormalizedSecurityData = {};

      // 1. Nom de l'ETF
      const name = this.extractText($, "h1, .etf-name, [data-test='etf-name']");
      if (name) data.Name = name;

      // 2. Classe d'actif / Type — cherché dans les tables ou le texte
      const assetType = this.detectAssetType($);

      // 3. Parcourir toutes les tables pour identifier et extraire les breakdowns
      const tables = $("table");
      for (let i = 0; i < tables.length; i++) {
        const tableText = $(tables[i]).text().trim();
        if (tableText.length < 10) continue;

        // Détecter le type de table par son contenu
        if (this.isCountryTable(tableText)) {
          const countries = this.extractTableRows(tables[i], $);
          if (countries.length > 0) {
            if (!data.Portfolios) data.Portfolios = [{}];
            data.Portfolios[0]!.CountryExposure = countries;
          }
        } else if (this.isSectorTable(tableText)) {
          const sectors = this.extractTableRows(tables[i], $);
          if (sectors.length > 0) {
            if (!data.Portfolios) data.Portfolios = [{}];
            data.Portfolios[0]!.GlobalStockSectorBreakdown = sectors;
          }
        } else if (this.isHoldingTable(tableText)) {
          const holdings = this.extractHoldingRows(tables[i], $);
          if (holdings.length > 0) {
            if (!data.Portfolios) data.Portfolios = [{}];
            data.Portfolios[0]!.PortfolioHoldings = holdings;
          }
        } else if (this.isAssetAllocationTable(tableText)) {
          const allocations = this.extractTableRows(tables[i], $);
          if (allocations.length > 0) {
            if (!data.Portfolios) data.Portfolios = [{}];
            data.Portfolios[0]!.AssetAllocations = allocations;
          }
        }
      }

      // Déterminer le type : si c'est un ETF, c'est "Fund" pour le classifier
      const type: SecurityDataResponse["type"] = assetType === "Unknown" ? "Fund" : assetType;

      // Si aucune donnée n'a été extraite, la page n'existe pas ou n'a pas de données
      if (!data.Name && (!data.Portfolios || data.Portfolios.length === 0)) {
        return null;
      }

      return {
        type,
        data,
        secid: isin,
        provider: "justetf",
      };
    } catch (error: any) {
      console.warn(`  ❌ JustETF provider failed for ${isin}: ${error.message}`);
      return null;
    }
  }

  /* ── Extraction des données amChartData (fallback quand HTML parsing) ── */

  private extractFrontendState(html: string): {
    assetAllocation?: Array<{ Type: string; Value: number; SalePosition?: string }>;
    countryExposure?: Array<{ Type: string; Value: number; SalePosition?: string }>;
    sectorBreakdown?: Array<{ Type: string; Value: number; SalePosition?: string }>;
  } | null {
    try {
      const match = html.match(/<script id="frontend-state" type="application\/json">([\s\S]*?)<\/script>/);
      if (!match) return null;

      const state = JSON.parse(match[1]);
      const firstKey = Object.keys(state)[0];
      const results = state[firstKey]?.b?.results;
      if (!results || results.length === 0) return null;

      const etf = results[0];
      const assetAllocation: Array<{ Type: string; Value: number; SalePosition?: string }> = [];
      const countryExposure: Array<{ Type: string; Value: number; SalePosition?: string }> = [];
      const sectorBreakdown: Array<{ Type: string; Value: number; SalePosition?: string }> = [];

      // Parcourir tous les champs name/value de l'ETF
      for (const [key, value] of Object.entries(etf)) {
        if (typeof value !== "number") continue;

        const name = key;
        const pct = value;

        // Ignorer les valeurs nulles ou négatives
        if (pct <= 0) continue;

        // Allocation d'actifs (Actions, Obligations, Trésorerie, etc.)
        if (
          name === "Actions" ||
          name === "Obligations" ||
          name === "Trésorerie" ||
          name === "Privilégiées" ||
          name === "Convertibles" ||
          name === "Autre"
        ) {
          assetAllocation.push({ Type: name, Value: pct, SalePosition: "N" });
        }
        // Marchés développés / émergents (à ignorer pour éviter le double comptage)
        else if (name === "Developed Markets" || name === "Emerging Markets") {
          // Ignorer - ces catégories sont des agrégats, pas des pays
        }
        // Secteurs (contiennent des mots comme "Technologie", "Finance", "Santé", etc.)
        else if (
          name === "Technologie" ||
          name === "Services financiers" ||
          name === "Industrie" ||
          name === "Santé" ||
          name === "Biens de consommation cycliques" ||
          name === "Biens de consommation non cycliques" ||
          name === "Services de communication" ||
          name === "Énergie" ||
          name === "Matériaux de base" ||
          name === "Immobilier" ||
          name === "Services aux collectivités"
        ) {
          sectorBreakdown.push({ Type: name, Value: pct, SalePosition: "N" });
        }
        // Pays (contiennent des noms de pays connus)
        else if (this.isCountryName(name)) {
          countryExposure.push({ Type: name, Value: pct, SalePosition: "N" });
        }
      }

      return {
        assetAllocation: assetAllocation.length > 0 ? assetAllocation : undefined,
        countryExposure: countryExposure.length > 0 ? countryExposure : undefined,
        sectorBreakdown: sectorBreakdown.length > 0 ? sectorBreakdown : undefined,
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

  private extractNumberFromRow(text: string): number | null {
    const match = text.match(/([\d\s.,]+)\s*%?/);
    if (!match) return null;
    const cleaned = match[1].replace(/\s/g, "").replace(",", ".");
    const num = parseFloat(cleaned);
    return Number.isNaN(num) ? null : num;
  }

  private detectAssetType($: CheerioAPI): SecurityDataResponse["type"] {
    // Chercher dans tout le texte de la page des indices de classe d'actif
    const fullText = $("body").text().toLowerCase();

    if (fullText.includes("obligation") || fullText.includes("bond") || fullText.includes("anleihen")) {
      return "Fund";
    }
    if (fullText.includes("liquidit") || fullText.includes("cash") || fullText.includes("geldmarkt")) {
      return "Fund";
    }
    if (fullText.includes("actions") || fullText.includes("equity") || fullText.includes("aktien")) {
      return "Fund";
    }
    if (fullText.includes("etf")) {
      return "Fund";
    }
    return "Unknown";
  }

  /* ── Table type detection ────────────────────────────────────────── */

  private isCountryTable(text: string): boolean {
    // Une table de pays contient plusieurs noms de pays connus + pourcentages
    // "Autre" seul ne suffit pas (ambigu avec les tables sectorielles)
    const countryKeywords = [
      "États-Unis", "France", "Allemagne", "Royaume-Uni", "Chine", "Japon",
      "Canada", "Australie", "Suisse", "Pays-Bas", "Corée", "Inde", "Brésil",
      "Irlande", "Luxembourg", "Italie", "Espagne", "Suède", "Danemark",
      "Norvège", "Finlande", "Belgique", "Autriche", "Portugal",
    ];
    const countryCount = countryKeywords.filter((k) => text.includes(k)).length;
    const hasPercent = /\d+%/.test(text);
    // Exiger au moins 2 pays connus pour éviter les faux positifs
    return countryCount >= 2 && hasPercent;
  }

  private isSectorTable(text: string): boolean {
    // Une table de secteurs contient plusieurs noms de secteurs + pourcentages
    const sectorKeywords = [
      "Technologie", "Finance", "Soins de santé", "Santé", "Industriels",
      "Consommation", "Énergie", "Matériaux", "Services publics", "Immobilier",
      "Communication", "Services de communication",
    ];
    const sectorCount = sectorKeywords.filter((k) => text.includes(k)).length;
    const hasPercent = /\d+%/.test(text);
    return sectorCount >= 2 && hasPercent;
  }

  private isHoldingTable(text: string): boolean {
    // Une table de holdings contient plusieurs noms d'entreprises connues + pourcentages
    // Exclure les tables qui contiennent des mots de métadonnées (TER, frais, volatilité, etc.)
    const metadataKeywords = [
      "TER", "frais", "frais totaux", "encours", "taille du fonds", "volatilité",
      "ratio", "performance", "performance annualisée", "depuis le lancement",
      "année en cours", "1 mois", "3 mois", "6 mois", "1 an", "3 ans", "5 ans",
      "frais de courtage", "frais du plan", "kaufgebühr", "verwaltungsgebühr",
      "gesamtkostenquote", "fondsgröße", "anbieter", "logo", "standard",
    ];
    const hasMetadata = metadataKeywords.some((k) => text.toLowerCase().includes(k.toLowerCase()));
    if (hasMetadata) return false;

    const holdingKeywords = [
      "Apple", "Microsoft", "NVIDIA", "Nvidia", "nvidia", "Amazon", "Alphabet", "Meta", "Tesla",
      "Broadcom", "SAP", "Novo", "Toyota", "Volkswagen", "LVMH", "Total",
      "Sanofi", "Airbus", "Siemens", "Allianz", "BASF", "Procter", "Johnson",
      "McKesson", "Barclays", "Exxon", "Chevron", "Johnson & Johnson", "JPMorgan",
      "Visa", "Mastercard", "UnitedHealth", "Home Depot", "Pfizer", "AbbVie",
      "Coca-Cola", "PepsiCo", "Nike", "Adidas", "Walmart", "Procter & Gamble",
    ];
    const holdingCount = holdingKeywords.filter((k) => text.includes(k)).length;
    return holdingCount >= 2 && /\d+%/.test(text);
  }

  private isAssetAllocationTable(text: string): boolean {
    // Une table d'allocation d'actifs contient "Actions", "Obligations", "Liquidités"
    const allocKeywords = ["Actions", "Obligations", "Liquidités", "Cash", "Equity", "Bond", "Bonds"];
    const hasAlloc = allocKeywords.some((k) => text.includes(k));
    const hasPercent = /\d+%/.test(text);
    return hasAlloc && hasPercent;
  }

  /* ── Table row extraction ────────────────────────────────────────── */

  private extractTableRows(tableElement: any, $: CheerioAPI): Array<{ Type: string; Value: number; SalePosition?: string }> {
    const result: Array<{ Type: string; Value: number; SalePosition?: string }> = [];
    const rows = $(tableElement).find("tr");
    rows.each((_idx, rowEl) => {
      const rowText = $(rowEl).text().trim();
      const pct = this.extractNumberFromRow(rowText);
      if (pct === null || pct <= 0) return;

      // Le nom est le texte avant le pourcentage
      const nameMatch = rowText.match(/^([A-Za-zÀ-ÿ0-9\s\.\-&()]+?)\s*[\d\s.,]+%?/);
      if (nameMatch) {
        const name = nameMatch[1].trim();
        if (name && name.length > 1) {
          result.push({ Type: name, Value: pct, SalePosition: "N" });
        }
      }
    });
    return result;
  }

  private extractHoldingRows(tableElement: any, $: CheerioAPI): Array<{ SecurityName: string; Weighting: number }> {
    const result: Array<{ SecurityName: string; Weighting: number }> = [];
    const rows = $(tableElement).find("tr");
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

}
