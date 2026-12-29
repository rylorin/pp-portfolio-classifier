import axios, { AxiosError } from "axios";
import config from "config";
import fs from "fs";
import path from "path";
import { DataProvider, NormalizedSecurityData, SecurityDataResponse } from "./data-provider";
import { RateLimiter } from "./rate-limiter";
import { PPSecurity } from "../types";

/**
 * Provider "legacy" basé sur l'implémentation Python originale
 * (https://github.com/Alfons1Qto12/pp-portfolio-classifier).
 *
 * Il utilise l'API Morningstar SAL (api-global.morningstar.com) avec un jeton
 * d'authentification (access_token) et un mapping ISIN → SecId maintenu
 * manuellement par l'utilisateur.
 *
 * Contrairement au MorningstarProvider (écint API), ce provider ne requiert pas
 * de récupérer un bearer token dynamiquement : le token est fourni directement
 * dans la configuration.
 */
export class LegacyProvider implements DataProvider {
  private baseUrl: string;
  private authToken: string;
  private static rateLimiter: RateLimiter;
  private isin2secid: Record<string, string> = {};

  // ── Maps héritées du script Python original ──────────────────────────────

  private readonly assetAllocMap: Record<string, string> = {
    AssetAllocNonUSEquity: "Stocks",
    CANAssetAllocCanEquity: "Stocks",
    CANAssetAllocUSEquity: "Stocks",
    CANAssetAllocInternationalEquity: "Stocks",
    AssetAllocUSEquity: "Stocks",
    AssetAllocCash: "Cash",
    CANAssetAllocCash: "Stocks",
    AssetAllocBond: "Bonds",
    CANAssetAllocFixedIncome: "Bonds",
    "UK bond": "Bonds",
    AssetAllocNotClassified: "Other",
    AssetAllocOther: "Other",
    CANAssetAllocOther: "Other",
  };

  private readonly regionMap: Record<string, string> = {
    northAmerica: "North America",
    asiaDeveloped: "Asia Developed",
    asiaEmerging: "Asia Emerging",
    australasia: "Australasia",
    europeDeveloped: "Europe Developed",
    europeEmerging: "Europe Emerging",
    japan: "Japan",
    latinAmerica: "Central & Latin America",
    unitedKingdom: "United Kingdom",
    africaMiddleEast: "Middle East / Africa",
  };

  private readonly sectorMap: Record<string, string> = {
    basicMaterials: "Basic Materials",
    communicationServices: "Communication Services",
    consumerCyclical: "Consumer Cyclical",
    consumerDefensive: "Consumer Defensive",
    energy: "Energy",
    financialServices: "Financial Services",
    healthcare: "Healthcare",
    industrials: "Industrials",
    realEstate: "Real Estate",
    technology: "Technology",
    utilities: "Utilities",
  };

  private readonly styleMap: Record<string, string> = {
    largeValue: "Large Value",
    largeBlend: "Large Blend",
    largeGrowth: "Large Growth",
    middleValue: "Mid-Cap Value",
    middleBlend: "Mid-Cap Blend",
    middleGrowth: "Mid-Cap Growth",
    smallValue: "Small Value",
    smallBlend: "Small Blend",
    smallGrowth: "Small Growth",
  };

  private readonly styleMap2: Record<string, string> = {
    "1": "Large Value",
    "2": "Large Blend",
    "3": "Large Growth",
    "4": "Mid-Cap Value",
    "5": "Mid-Cap Blend",
    "6": "Mid-Cap Growth",
    "7": "Small Value",
    "8": "Small Blend",
    "9": "Small Growth",
  };

  constructor() {
    let legacyCfg: any = {};
    try {
      legacyCfg = config.get("legacy");
    } catch (_e) {
      // Section "legacy" absente de la config → valeurs par défaut
    }

    this.baseUrl = legacyCfg?.baseUrl ?? "https://api-global.morningstar.com/sal-service";
    this.authToken = legacyCfg?.authToken ?? "";

    // Mapping ISIN → SecId (en ligne dans la config)
    const inlineMap = legacyCfg?.isin2secid ?? {};
    if (inlineMap && typeof inlineMap === "object") {
      this.isin2secid = { ...this.isin2secid, ...inlineMap };
    }

    // Mapping ISIN → SecId depuis un fichier externe (optionnel)
    const filePath = legacyCfg?.isin2secidFile;
    if (filePath) {
      this.loadIsin2secidFile(filePath);
    }
  }

  getProviderName(): string {
    return "legacy";
  }

  static setRateLimiter(rateLimiter: RateLimiter): void {
    LegacyProvider.rateLimiter = rateLimiter;
  }

  supports(security: PPSecurity): boolean {
    // Le legacy provider nécessite une ISIN pour pouvoir résoudre le SecId
    return !!security.isin || !!security.isinOverride;
  }

  async getSecurityData(isin: string, _viewId?: string): Promise<SecurityDataResponse | null> {
    const secid = this.resolveSecid(isin);
    if (!secid) {
      console.warn(`  ⚠️ LegacyProvider: aucun SecId trouvé pour l'ISIN ${isin} (mapping isin2secid manquant)`);
      return null;
    }
    if (!this.authToken) {
      console.warn("  ⚠️ LegacyProvider: AUTH_TOKEN non configuré, impossible de récupérer les données.");
      return null;
    }

    // Essayer d'abord les endpoints fonds/ETF
    let result = await this.fetchFundData(isin, secid);
    if (result && this.hasFundData(result.data)) {
      return result;
    }

    // Puis les endpoints actions
    result = await this.fetchStockData(isin, secid);
    if (result) {
      return result;
    }

    return null;
  }

  async getSecurityDataForSecurity(
    security: PPSecurity,
    hintType?: string,
    _viewId?: string,
  ): Promise<SecurityDataResponse | null> {
    const isin = security.isinOverride || security.isin;
    if (!isin) return null;

    const secid = this.resolveSecid(isin);
    if (!secid) {
      console.warn(`  ⚠️ LegacyProvider: aucun SecId trouvé pour l'ISIN ${isin} (mapping isin2secid manquant)`);
      return null;
    }
    if (!this.authToken) {
      console.warn("  ⚠️ LegacyProvider: AUTH_TOKEN non configuré, impossible de récupérer les données.");
      return null;
    }

    const isStock = hintType === "Stock";

    if (isStock) {
      return this.fetchStockData(isin, secid);
    }

    // Essayer fonds/ETF d'abord, puis actions en fallback
    let result = await this.fetchFundData(isin, secid);
    if (result && this.hasFundData(result.data)) {
      return result;
    }
    return this.fetchStockData(isin, secid);
  }

  /* ── Résolution du SecId ──────────────────────────────────────────────── */

  private resolveSecid(isin: string): string | null {
    const secid = this.isin2secid[isin];
    if (secid) return secid;
    return null;
  }

  private loadIsin2secidFile(filePath: string): void {
    try {
      const absPath = path.isAbsolute(filePath) ? filePath : path.resolve(process.cwd(), filePath);
      if (!fs.existsSync(absPath)) {
        console.warn(`  ⚠️ LegacyProvider: fichier isin2secid introuvable : ${absPath}`);
        return;
      }
      const content = fs.readFileSync(absPath, "utf-8");
      const fileMap = JSON.parse(content);
      if (fileMap && typeof fileMap === "object") {
        this.isin2secid = { ...this.isin2secid, ...fileMap };
      }
    } catch (error) {
      console.warn(
        `  ⚠️ LegacyProvider: impossible de charger le fichier isin2secid ${filePath}: ${(error as Error).message}`,
      );
    }
  }

  /* ── Appels API SAL ───────────────────────────────────────────────────── */

  private async get<T>(endpoint: string, params: Record<string, string> = {}): Promise<T | null> {
    const url = `${this.baseUrl}${endpoint}`;
    const headers = { "user-agent": "pp-portfolio-classifier/legacy" };

    try {
      await LegacyProvider.rateLimiter!.acquire("legacy");
      await LegacyProvider.rateLimiter!.acquire("legacy");
      const response = await axios.get<T>(url, {
        params: { ...params, access_token: this.authToken },
        headers,
        timeout: 30000,
      });
      return response.data;
    } catch (error) {
      if ((error as AxiosError).response?.status === 401) {
        console.warn("  ⚠️ LegacyProvider: AUTH_TOKEN invalide (401).");
      } else if ((error as AxiosError).response?.status === 404) {
        // 404 = pas de données pour ce secid, pas d'erreur bloquante
        return null;
      } else {
        console.warn(`  ⚠️ LegacyProvider: erreur API sur ${endpoint}: ${(error as Error).message}`);
      }
      return null;
    }
  }

  /* ── Fonds / ETF ──────────────────────────────────────────────────────── */

  private async fetchFundData(isin: string, secid: string): Promise<SecurityDataResponse | null> {
    const allocations = await this.get<any>(`/v1/fund/process/asset/${secid}/data`);
    const weightings = await this.get<any>(`/v1/fund/process/weighting/${secid}/data`);
    const sectors = await this.get<any>(`/v1/fund/portfolio/v2/sector/${secid}/data`);
    const regional = await this.get<any>(`/v1/fund/portfolio/regionalSector/${secid}/data`);

    const portfolios: NormalizedSecurityData["Portfolios"] = [];

    type PortfolioItem = NonNullable<NormalizedSecurityData["Portfolios"]>[number];
    const portfolio: PortfolioItem = {};

    // Asset Allocations
    const assetAllocs = this.extractFundAllocations(allocations?.allocationMap, "allocationMap", "netAllocation");
    if (assetAllocs.length > 0) portfolio.AssetAllocations = assetAllocs;

    // Regional Exposure
    const regionalExposure = this.extractFundAllocations(regional?.fundPortfolio, "fundPortfolio", "percent");
    if (regionalExposure.length > 0) portfolio.RegionalExposure = regionalExposure;

    // Country Exposure (même source que regional pour le legacy, pays non séparés)
    // On laisse CountryExposure vide car le legacy n'expose pas de pays distincts pour les fonds.

    // Stock Sector Breakdown
    const sectorPath = sectors?.EQUITY?.fundPortfolio ?? sectors?.fundPortfolio ?? sectors;
    const stockSectors = this.extractFundAllocations(sectorPath, "", "");
    if (stockSectors.length > 0) portfolio.GlobalStockSectorBreakdown = stockSectors;

    // Style Box
    const stylePath = weightings ?? {};
    const styleBox = this.extractFundAllocations(stylePath, "", "");
    if (styleBox.length > 0) portfolio.StyleBoxBreakdown = styleBox;

    portfolios.push(portfolio);

    const hasData =
      !!(portfolio.AssetAllocations && portfolio.AssetAllocations.length > 0) ||
      !!(portfolio.RegionalExposure && portfolio.RegionalExposure.length > 0) ||
      !!(portfolio.GlobalStockSectorBreakdown && portfolio.GlobalStockSectorBreakdown.length > 0) ||
      !!(portfolio.StyleBoxBreakdown && portfolio.StyleBoxBreakdown.length > 0);

    if (!hasData) return null;

    return {
      type: "Fund",
      data: { Portfolios: portfolios },
      secid,
      provider: "legacy",
    };
  }

  private hasFundData(data: NormalizedSecurityData): boolean {
    const portfolios = data.Portfolios;
    if (!portfolios || portfolios.length === 0) return false;
    const p = portfolios[0];
    return !!(
      (p.AssetAllocations && p.AssetAllocations.length > 0) ||
      (p.RegionalExposure && p.RegionalExposure.length > 0) ||
      (p.CountryExposure && p.CountryExposure.length > 0) ||
      (p.GlobalStockSectorBreakdown && p.GlobalStockSectorBreakdown.length > 0) ||
      (p.StyleBoxBreakdown && p.StyleBoxBreakdown.length > 0)
    );
  }

  /**
   * Extrait un tableau d'allocations à partir d'un objet dont les clés sont les
   * codes catégories (ex: "AssetAllocUSEquity") et les valeurs contiennent un
   * champ pourcentage (ex: { netAllocation: 70.5 } ou directement un nombre).
   *
   * `jsonpathKey` et `percentKey` sont conservés pour la compatibilité avec la
   * structure du script Python original, mais l'extraction se fait ici de façon
   * directe sur l'objet retourné par l'API SAL.
   */
  private extractFundAllocations(
    raw: any,
    _jsonpathKey: string,
    _percentKey: string,
  ): Array<{ Type: string; Value: number; SalePosition?: string; NotClassified?: number }> {
    if (!raw || typeof raw !== "object") return [];

    const result: Array<{ Type: string; Value: number; SalePosition?: string; NotClassified?: number }> = [];

    for (const [key, value] of Object.entries(raw)) {
      if (value === null || value === undefined) continue;

      let mappedName: string | null = null;
      let percent: number | null = null;

      // Mapping du nom de catégorie
      if (key in this.assetAllocMap) {
        mappedName = this.assetAllocMap[key];
      } else if (key in this.regionMap) {
        mappedName = this.regionMap[key];
      } else if (key in this.sectorMap) {
        mappedName = this.sectorMap[key];
      } else if (key in this.styleMap) {
        mappedName = this.styleMap[key];
      } else if (key in this.styleMap2) {
        mappedName = this.styleMap2[key];
      } else {
        // Pas de mapping connu → on ignore la catégorie
        continue;
      }

      // Extraction de la valeur pourcentage
      if (typeof value === "number") {
        percent = value;
      } else if (typeof value === "object") {
        const v: any = value;
        percent = v.netAllocation ?? v.percent ?? v.longAllocation ?? v.value ?? v.allocation ?? null;
      }

      if (percent === null) continue;

      result.push({ Type: mappedName, Value: percent });
    }

    return result;
  }

  /* ── Actions (Stocks) ─────────────────────────────────────────────────── */

  private async fetchStockData(isin: string, secid: string): Promise<SecurityDataResponse | null> {
    const equityOverview = await this.get<any>(`/v1/stock/equityOverview/${secid}/data`);
    const companyProfile = await this.get<any>(`/v1/stock/companyProfile/${secid}`);

    const data: NormalizedSecurityData = {};

    let name: string | undefined;
    let investmentStyle: string | undefined;
    let sectorCode: string | undefined;
    let country: string | undefined;

    if (equityOverview) {
      name = equityOverview.securityName ?? equityOverview.name;
      investmentStyle = equityOverview.investmentStyle;
      sectorCode = equityOverview.sector;
    }

    if (companyProfile) {
      // Nettoyage du nom de pays (idem script Python)
      let rawCountry: any = companyProfile.contact?.country;
      if (typeof rawCountry === "string") {
        country = rawCountry
          .replace(/\([^)]*\)/g, "")
          .replace(/\s/g, "")
          .replace("ofAmerica", "")
          .replace("ofGreatBritainandNorthernIreland", "")
          .replace("Korea", "SouthKorea")
          .replace("Czechia", "CzechRepublic")
          .replace("RussianFederation", "Russia");
      }
    }

    if (name) data.Name = name;
    if (country) data.Country = country;

    if (investmentStyle !== undefined) {
      const mappedStyle =
        investmentStyle in this.styleMap2
          ? this.styleMap2[investmentStyle]
          : investmentStyle in this.styleMap
            ? this.styleMap[investmentStyle]
            : investmentStyle;
      data.QuantitativeFairValue = { InvestmentStyle: mappedStyle };
    }

    if (sectorCode !== undefined) {
      data.Sector = { SectorCode: String(sectorCode) };
    }

    // Une action est considérée valide si elle a au moins un nom
    if (!data.Name) return null;

    return {
      type: "Stock",
      data,
      secid,
      provider: "legacy",
    };
  }
}
