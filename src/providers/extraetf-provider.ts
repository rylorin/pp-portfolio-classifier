import axios from "axios";
import { load, CheerioAPI } from "cheerio";
import { DataProvider, NormalizedSecurityData, SecurityDataResponse } from "./data-provider";
import { PPSecurity } from "../types";

/**
 * ExtraETF provider — scraping du site extraETF.com.
 *
 * extraETF propose une page détaillée par ETF avec :
 *  - le nom, l'ISIN, la classe d'actif
 *  - l'allocation géographique (pays avec pourcentages)
 *  - l'allocation sectorielle (secteurs avec pourcentages)
 *  - l'allocation d'actifs (Actions / Obligations / Liquidités)
 *  - le top 10 des holdings (nom, secteur, pays, poids)
 *
 * Les données sont embarquées dans le HTML via un bloc JSON "frontend-state"
 * et des balises Angular rendues côté serveur.
 *
 * Convention de valeurs : tous les poids sont en pourcentage brut
 * (ex: 70.5 pour 70,5%), le Classifier applique le facteur *100.
 */
export class ExtraETFProvider implements DataProvider {
  private baseUrl: string;
  private language: string;

  constructor() {
    let cfg: Record<string, any> = {};
    try {
      const envCfg = (globalThis as any).process?.env?.EXTRAETF_CONFIG;
      if (envCfg) {
        cfg = JSON.parse(envCfg as string);
      }
    } catch (_e) {
      // Ignorer les erreurs de parsing, utiliser les valeurs par défaut
    }
    this.baseUrl = (cfg.baseUrl as string) || "https://extraetf.com";
    this.language = (cfg.language as string) || "fr";
  }

  getProviderName(): string {
    return "extraetf";
  }

  supports(security: PPSecurity): boolean {
    // ExtraETF couvre principalement les ETF
    return !!security.isin || !!security.isinOverride;
  }

  async getSecurityData(isin: string, _viewId?: string): Promise<SecurityDataResponse | null> {
    try {
      const profileUrl = `${this.baseUrl}/${this.language}/etf-profile/${isin}?tab=components`;
      console.log(`  🔍 ExtraETF: fetching ${profileUrl}`);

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

      const pageTitle = $("title").text() || "";

      console.debug(`  > ExtraETF: HTML length=${html.length}, title="${pageTitle}"`);

      // Vérifier que la page est bien une page ETF
      if (pageTitle.includes("Error") || pageTitle.includes("Not Found") || html.length < 1000) {
        console.warn(`  ❌ ExtraETF: page non trouvée pour ${isin}`);
        return null;
      }

      const data: NormalizedSecurityData = {};

      // 1. Nom de l'ETF
      const name = this.extractText($, "h1, .etf-name, [data-test='etf-name']");
      if (name) data.Name = name;

      // 2. Extraire les données du bloc frontend-state (JSON embarqué)
      const stateData = this.extractFrontendState(html);
      console.debug(`  > ExtraETF: stateData=${stateData ? JSON.stringify(stateData).substring(0, 200) : 'null'}`);

      // 3. Fallback : extraire par regex sur le HTML si le JSON ne donne pas assez
      const htmlData = this.extractFromHtmlRegex(html);
      console.debug(`  > ExtraETF: htmlData=${htmlData ? JSON.stringify(htmlData).substring(0, 200) : 'null'}`);

      // Fusionner : priorité au frontend-state, compléter avec le HTML regex
      if (!data.Portfolios) data.Portfolios = [{}];
      const p = data.Portfolios[0]!;

      // Asset allocation (priorité frontend-state, compléter avec HTML)
      const assetAlloc: Array<{ Type: string; Value: number; SalePosition?: string }> = [];
      if (stateData?.assetAllocation) assetAlloc.push(...stateData.assetAllocation);
      if (htmlData?.assetAllocation) {
        for (const h of htmlData.assetAllocation) {
          if (!assetAlloc.find(a => a.Type === h.Type)) assetAlloc.push(h);
        }
      }
      if (assetAlloc.length > 0) p.AssetAllocations = assetAlloc;

      // Country exposure (priorité frontend-state, compléter avec HTML)
      const countryExposure: Array<{ Type: string; Value: number; SalePosition?: string }> = [];
      if (stateData?.countryExposure) countryExposure.push(...stateData.countryExposure);
      if (htmlData?.countryExposure) {
        for (const h of htmlData.countryExposure) {
          if (!countryExposure.find(c => c.Type === h.Type)) countryExposure.push(h);
        }
      }
      if (countryExposure.length > 0) p.CountryExposure = countryExposure;

      // Sector breakdown (priorité frontend-state, compléter avec HTML)
      const sectorBreakdown: Array<{ Type: string; Value: number; SalePosition?: string }> = [];
      if (stateData?.sectorBreakdown) sectorBreakdown.push(...stateData.sectorBreakdown);
      if (htmlData?.sectorBreakdown) {
        for (const h of htmlData.sectorBreakdown) {
          if (!sectorBreakdown.find(s => s.Type === h.Type)) sectorBreakdown.push(h);
        }
      }
      if (sectorBreakdown.length > 0) p.GlobalStockSectorBreakdown = sectorBreakdown;

      // 4. Holdings (top 10) depuis le HTML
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
        provider: "extraetf",
      };
    } catch (error: any) {
      console.error(`  ❌ ExtraETF provider failed for ${isin}: ${error.message}`);
      return null;
    }
  }

  /* ── Extraction du bloc frontend-state ────────────────────────── */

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
      "États-Unis d'Amérique", "États-Unis", "Japon", "Royaume-Uni", "Canada",
      "France", "Suisse", "Allemagne", "Espagne", "Italie", "Pays-Bas", "Australie",
      "Chine", "Irlande", "Luxembourg", "Suède", "Danemark", "Norvège", "Finlande",
      "Belgique", "Autriche", "Portugal", "Hong Kong", "Singapour", "Corée du Sud",
      "Taïwan", "Israël", "Brésil", "Mexique", "Chili", "Afrique du Sud",
      "Nouvelle-Zélande", "Pologne", "Tchéquie", "Hongrie", "Grèce", "Turquie",
      "Inde", "Indonésie", "Malaisie", "Thaïlande", "Vietnam", "Philippines",
      "Arabie saoudite", "Émirats arabes unis", "Qatar", "Koweït",
    ];
    return countryNames.includes(name);
  }

  /* ── Extraction par regex sur le HTML (fallback quand frontend-state est incomplet) ── */

  private extractFromHtmlRegex(html: string): {
    assetAllocation?: Array<{ Type: string; Value: number; SalePosition?: string }>;
    countryExposure?: Array<{ Type: string; Value: number; SalePosition?: string }>;
    sectorBreakdown?: Array<{ Type: string; Value: number; SalePosition?: string }>;
  } {
    const assetAllocation: Array<{ Type: string; Value: number; SalePosition?: string }> = [];
    const countryExposure: Array<{ Type: string; Value: number; SalePosition?: string }> = [];
    const sectorBreakdown: Array<{ Type: string; Value: number; SalePosition?: string }> = [];

    const allRegex = /"name":"([^\"]{3,40})","value":([\d.]+)/gi;
    let match;
    const seen = new Set<string>();

    while ((match = allRegex.exec(html)) !== null) {
      const name = match[1];
      const pct = parseFloat(match[2]);

      if (!name || pct <= 0 || seen.has(name)) continue;
      seen.add(name);

      // Allocation d'actifs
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
      // Marchés développés / émergents (à ignorer)
      else if (name === "Developed Markets" || name === "Emerging Markets") {
        // Ignorer
      }
      // Secteurs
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
      // Pays
      else if (this.isCountryName(name)) {
        countryExposure.push({ Type: name, Value: pct, SalePosition: "N" });
      }
    }

    return {
      assetAllocation: assetAllocation.length > 0 ? assetAllocation : undefined,
      countryExposure: countryExposure.length > 0 ? countryExposure : undefined,
      sectorBreakdown: sectorBreakdown.length > 0 ? sectorBreakdown : undefined,
    };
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
