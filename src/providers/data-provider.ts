import { PPSecurity } from "../types";

/**
 * Données normalisées retournées par n'importe quel provider.
 * Cette structure est compatible avec les attentes du Classifier
 * (chemins Morningstar-like : Portfolios[0].AssetAllocations, etc.)
 */
export interface NormalizedSecurityData {
  /** Données de type "Portfolios" (ETF/Fonds) */
  Portfolios?: Array<{
    AssetAllocations?: Array<{
      Type: string;
      Value: number;
      SalePosition?: string;
      NotClassified?: number;
      BreakdownValues?: Array<{ Type: string; Value: number }>;
    }>;
    RegionalExposure?: Array<{ Type: string; Value: number; SalePosition?: string; NotClassified?: number }>;
    CountryExposure?: Array<{ Type: string; Value: number; SalePosition?: string; NotClassified?: number }>;
    GlobalStockSectorBreakdown?: Array<{ Type: string; Value: number; SalePosition?: string; NotClassified?: number }>;
    GlobalBondSectorBreakdownLevel2?: Array<{ Type: string; Value: number; SalePosition?: string; NotClassified?: number }>;
    StyleBoxBreakdown?: Array<{ Type: string; Value: number; SalePosition?: string; NotClassified?: number }>;
    PortfolioHoldings?: Array<{ SecurityName: string; Weighting: number }>;
    BondStyleBoxBreakdown?: Array<{ Type: string; Value: number; SalePosition?: string }>;
    IndustryGroupBreakdown?: Array<{ Type: string; Value: number; SalePosition?: string }>;
  }>;

  // --- Stock-specific fields ---
  Country?: string;
  Sector?: { SectorCode?: string };
  QuantitativeFairValue?: { InvestmentStyle?: string };
  Industry?: { IndustryName?: string };
  Name?: string;
}

export interface SecurityDataResponse {
  type: "ETF" | "Fund" | "Stock" | "Crypto" | "Unknown";
  data: NormalizedSecurityData;
  secid: string | null;
  provider: string;
}

/**
 * Contrat que tout provider de données doit implémenter.
 */
export interface DataProvider {
  getProviderName(): string;
  /** Indique si ce provider peut traiter cette sécurité (basé sur l'ISIN, le type, etc.) */
  supports(security: PPSecurity): boolean;
  /** Récupère les données normalisées pour un ISIN */
  getSecurityData(isin: string, viewId?: string): Promise<SecurityDataResponse | null>;
  /**
   * (Optionnel) Récupère les données avec contexte de sécurité pour un routing intelligent.
   * Le ProviderRouter l'implémente pour choisir le provider selon la classe d'actif.
   */
  getSecurityDataForSecurity?(security: PPSecurity, hintType?: string, viewId?: string): Promise<SecurityDataResponse | null>;
  /** (Optionnel) Récupère des données complémentaires SAL pour une action */
  getSalData?(secid: string, endpoint: string): Promise<any>;
}
