import axios, { AxiosError } from "axios";
import config from "config";
import { XMLParser } from "fast-xml-parser";
import { DataProvider, NormalizedSecurityData, SecurityDataResponse } from "./data-provider";
import { RateLimiter } from "./rate-limiter";
import { PPSecurity } from "../types";

/*
  Useful Morningstar Postman workspace for exploring the API
  https://www.postman.com/dynamic-services-morningstar-com/morningstar-direct-web-services/request/pnun7vq/investment-details-mutual-fund-snapshot-view
*/

export class MorningstarProvider implements DataProvider {
  private bearerToken: string = "";
  private domain: string;
  private baseUrl: string;
  private salBaseUrl: string;
  private viewId: string;
  private username: string | undefined;
  private password: string | undefined;
  private static rateLimiter: RateLimiter;

  constructor() {
    this.domain = config.get("morningstar.domain");
    this.baseUrl = config.get("morningstar.baseUrl");
    this.salBaseUrl = config.get("morningstar.salBaseUrl");
    this.viewId = config.get("morningstar.viewId");
    if (config.has("morningstar.username") && config.has("morningstar.password")) {
      this.username = config.get("morningstar.username");
      this.password = config.get("morningstar.password");
    }
  }

  static setRateLimiter(rateLimiter: RateLimiter): void {
    MorningstarProvider.rateLimiter = rateLimiter;
  }

  getProviderName(): string {
    return "morningstar";
  }

  supports(security: PPSecurity): boolean {
    // Morningstar supporte tout type de sécurité avec un ISIN valide
    return !!security.isin || !!security.isinOverride;
  }

  private async getBearerToken(): Promise<string> {
    if (this.bearerToken) return this.bearerToken;

    console.log("🔑 Fetching Morningstar Bearer Token...");
    const url = `https://www.morningstar.${this.domain}/Common/funds/snapshot/PortfolioSAL.aspx`;

    try {
      await MorningstarProvider.rateLimiter!.acquire("morningstar");
      const response = await axios.get<string>(url).then((response) => response.data);
      const tokenRegex = /const maasToken \=\s\"(.+)\"/;
      const match = response.match(tokenRegex);

      if (match && match[1]) {
        this.bearerToken = match[1];
        return this.bearerToken;
      } else {
        throw new Error("Token regex failed");
      }
    } catch (error) {
      console.error("❌ Failed to get Bearer Token", error);
      throw error;
    }
  }

  private async getBearerTokenWithCredentials(username: string, password: string): Promise<string> {
    if (this.bearerToken) return this.bearerToken;

    console.log("🔑 Fetching Morningstar Bearer Token with credentials...");
    const authString = Buffer.from(`${username}:${password}`).toString("base64");
    const url = "https://www.us-api.morningstar.com/token/oauth";
    const headers = {
      Authorization: `Basic ${authString}`,
      accept: "application/json",
    };

    try {
      await MorningstarProvider.rateLimiter!.acquire("morningstar");
      const response = await axios.post(url, null, { headers }).then((res) => res.data);
      if (response && response.access_token) {
        this.bearerToken = response.access_token;
        return this.bearerToken;
      } else {
        throw new Error("Access token missing in response");
      }
    } catch (error: any) {
      console.error(
        "❌ Failed to get Bearer Token with credentials",
        error.isAxiosError ? error.response.data.error_message : error,
      );
      throw error;
    }
  }

  async getSecurityData(isin: string, viewId?: string): Promise<SecurityDataResponse | null> {
    let token: string;
    if (this.username && this.password) {
      token = await this.getBearerTokenWithCredentials(this.username, this.password);
    } else {
      token = await this.getBearerToken();
    }

    const url = `${this.baseUrl}/securities/${isin}`;
    const params = {
      idtype: "ISIN",
      viewid: viewId || this.viewId,
      currencyId: "EUR",
      responseViewFormat: "json",
      languageId: "en-UK",
    };
    const headers = { Authorization: `Bearer ${token}`, accept: "application/json" };

    try {
      await MorningstarProvider.rateLimiter!.acquire("morningstar");
      const response = await axios.get(url, { params, headers }).then((response) => response.data);
      if (response && response.length > 0) {
        if (typeof response === "string") {
          if (response.startsWith("<WebServiceException>")) {
            const parser = new XMLParser();
            const xmlData = parser.parse(response);
            throw new Error(
              `Morningstar API error #${xmlData.WebServiceException.StatusCode}: ${xmlData.WebServiceException.StatusMessage}`,
            );
          } else {
            console.log("⚠️ Morningstar API returned HTML instead of JSON. Trying fallback...");
            return this.findSecidFromWebsite(isin);
          }
        } else {
          const securityInfo = response[0];
          return {
            type: this.mapMorningstarType(securityInfo.Type),
            data: this.normalizeFundData(securityInfo),
            secid: securityInfo.Id || isin,
            provider: "morningstar",
          };
        }
      }
      console.log(`  ⚠️ ecint API returned empty for ${isin}, trying website search fallback...`);
      return this.findSecidFromWebsite(isin);
    } catch (error) {
      if ((error as AxiosError).response?.status === 401) {
        console.log(`  ⚠️ ecint API failed for ${isin}, trying website search fallback...`);
        return this.findSecidFromWebsite(isin);
      }
      console.warn(`  ⚠️ Could not fetch data for ${isin} from ecint API. Error: ${(error as Error).message}`);
      return null;
    }
  }

  async getSalData(secid: string, endpoint: "stock/equityOverview" | "stock/companyProfile"): Promise<any> {
    const token = await this.getBearerToken();

    let url = `${this.salBaseUrl}/${endpoint}`;
    const params: Record<string, string> = {
      languageId: "en-UK",
      locale: "en",
    };
    const headers = { Authorization: `Bearer ${token}`, accept: "*/*" };

    if (endpoint === "stock/equityOverview") {
      url += `/${secid}/data`;
      params.version = "4.65.0";
    } else {
      url += `/${secid}`;
    }

    try {
      await MorningstarProvider.rateLimiter!.acquire("morningstar");
      const response = await axios.get(url, { params, headers });
      return response.data;
    } catch (_error) {
      console.warn(`  ⚠️ Could not fetch SAL data for secid ${secid} from endpoint ${endpoint}.`);
      console.debug(url, params);
      return null;
    }
  }

  private async findSecidFromWebsite(isin: string): Promise<SecurityDataResponse | null> {
    const url = `https://www.morningstar.${this.domain}/api/v1/search/securities`;
    const params = { query: `((isin ~= "${isin}"))` };
    const headers = { "user-agent": "Mozilla/5.0" };

    try {
      await MorningstarProvider.rateLimiter!.acquire("morningstar");
      const response = await axios.get(url, { params, headers });
      const results = response.data?.results;
      if (results && results.length > 0) {
        const secid = results[0].securityID;
        const universe = results[0].universe;
        const type = universe === "EQ" ? "Stock" : "Unknown";

        if (type === "Stock") {
          console.log(`  ✅ Found secid '${secid}' for stock ${isin} via fallback.`);
          return { type: "Stock", data: {}, secid: secid, provider: "morningstar" };
        }
      }
      return null;
    } catch (_error) {
      console.warn(`  ❌ Fallback search for ${isin} failed.`);
      return null;
    }
  }

  /**
   * Mappe le type Morningstar vers le type normalisé.
   */
  private mapMorningstarType(type: string): SecurityDataResponse["type"] {
    const t = (type || "").toUpperCase();
    if (t === "FUND" || t === "ETF") return "Fund";
    if (t === "EQUITY" || t === "STOCK") return "Stock";
    return "Unknown";
  }

  /**
   * Normalise les données Morningstar (écint) vers le format attendu par le Classifier.
   * Les chemins sourcePath du Classifier pointent vers Portfolios[0].*.
   */
  private normalizeFundData(raw: any): NormalizedSecurityData {
    const portfolios: NormalizedSecurityData["Portfolios"] = [];

    // Morningstar écint retourne un objet avec Portfolios[0] contenant les tableaux de breakdown
    if (raw && raw.Portfolios && Array.isArray(raw.Portfolios)) {
      portfolios.push(...raw.Portfolios);
    } else if (raw && typeof raw === "object") {
      // Certains retours peuvent avoir Portfolios directement comme un objet (pas un tableau)
      const portfoliosRaw = raw.Portfolios;
      if (portfoliosRaw) {
        portfolios.push(Array.isArray(portfoliosRaw) ? portfoliosRaw[0] : portfoliosRaw);
      }
    }

    return { Portfolios: portfolios.length > 0 ? portfolios : undefined };
  }
}
