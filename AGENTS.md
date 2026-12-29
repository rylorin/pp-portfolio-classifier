# AGENTS.md — Guide pour les agents de codage

Ce fichier documente l'architecture, les conventions et les procédures pour maintenir et faire évoluer le projet **pp-portfolio-classifier**.

---

## 1. Vue d'ensemble

**pp-portfolio-classifier** est un outil en TypeScript qui lit un fichier XML de [Portfolio Performance](https://www.portfolio-performance.info/), récupère des données financières (allocation d'actifs, régions, secteurs, holdings) pour chaque sécurité via des **providers de données**, et génère un nouveau fichier XML avec les taxonomies de classification automatiquement remplies.

### Point d'entrée
`src/index.ts` — CLI exécutable via `npx pp-portfolio-classifier <input.xml> [output.xml]`

### Flux principal
1. `index.ts` instancie `XMLHandler`, `ProviderRouter`, `Classifier`
2. `XMLHandler` charge le XML PP et extrait les securities (ISIN, nom, note, UUID)
3. `Classifier.classifySecurity()` pour chaque sécurité :
   - Appelle le provider de données via `getSecurityDataForSecurity()`
   - Route vers `classifyFund()` ou `classifyStock()` selon le type
   - Applique les taxonomies configurées (asset_type, region, sector, etc.)
   - Gère les taxonomies imbriquées (nested taxonomies)
   - Écrit les assignations dans le XML via `XMLHandler`
4. `XMLHandler.save()` écrit le fichier de sortie

---

## 2. Architecture multi-provider

Le projet supporte **plusieurs providers de données** derrière une interface commune (`DataProvider`). Un `ProviderRouter` orchestre les appels et fait du **failover** (essaye chaque provider dans l'ordre jusqu'à succès).

### Fichiers clés

| Fichier | Rôle |
|---------|------|
| `src/providers/data-provider.ts` | Interface `DataProvider` + types normalisés (`NormalizedSecurityData`, `SecurityDataResponse`) |
| `src/providers/provider-router.ts` | `ProviderRouter` — enregistre les providers, fait le routing par classe d'actif, gère le failover |
| `src/providers/morningstar-provider.ts` | Morningstar (API écint + SAL + fallback web) |
| `src/providers/justetf-provider.ts` | JustETF (scraping HTML, ETF/fonds européens) |
| `src/providers/extraetf-provider.ts` | ExtraETF (scraping HTML, ETF européens) |
| `src/providers/boursorama-provider.ts` | Boursorama (scraping HTML, ETF/fonds européens, composition détaillée) |
| `src/providers/yahoo-provider.ts` | Yahoo Finance (actions, ETF, secteur/pays) |
| `src/providers/coingecko-provider.ts` | CoinGecko (cryptomonnaies uniquement) |
| `src/classifier.ts` | Moteur de classification (agnostique du provider) |
| `src/xml-helper.ts` | Lecture/écriture/modification du XML Portfolio Performance |
| `src/types.ts` | Interfaces `PPSecurity`, `TaxonomyResult`, `EmbeddedTaxonomyConfig`, etc. |

### Providers enregistrés (dans `provider-router.ts`)

```typescript
this.register(new MorningstarProvider());   // morningstar
this.register(new JustETFProvider());       // justetf
this.register(new YahooProvider());         // yahoo
this.register(new CoinGeckoProvider());     // coingecko
```

### Routing par classe d'actif

Configuré dans `config/default.json` sous la clé `routing` :

```json
{
  "routing": {
    "ETF": ["boursorama", "extraetf", "justetf", "morningstar"],
    "Fund": ["boursorama", "morningstar", "extraetf", "justetf"],
    "Stock": ["yahoo", "morningstar"],
    "Crypto": ["coingecko"],
    "Unknown": ["boursorama", "extraetf", "morningstar", "justetf", "yahoo", "coingecko"]
  },
  "providers": {
    "defaultOrder": ["boursorama", "extraetf", "morningstar", "justetf", "yahoo", "coingecko"],
    "boursorama": {
      "baseUrl": "https://www.boursorama.com"
    },
    "extraetf": {
      "baseUrl": "https://extraetf.com",
      "language": "fr"
    },
    "morningstar": {
```

La classe d'actif est détectée automatiquement par `ProviderRouter.detectAssetClass()` à partir du nom de la sécurité (mots-clés : `etf`, `tracker`, `fonds`, `fund`, `crypto`, `bitcoin`, etc.).

---

## 3. Interface `DataProvider` (contrat à respecter)

Tout nouveau provider doit implémenter l'interface définie dans `src/providers/data-provider.ts` :

```typescript
export interface DataProvider {
  getProviderName(): string;                      // nom unique (ex: "justetf")
  supports(security: PPSecurity): boolean;        // ce provider peut-il traiter cette sécurité ?
  getSecurityData(isin: string, viewId?: string): Promise<SecurityDataResponse | null>;
  getSecurityDataForSecurity?(security: PPSecurity, hintType?: string): Promise<SecurityDataResponse | null>; // optionnel, pour le routing
  getSalData?(secid: string, endpoint: string): Promise<any>; // optionnel, données complémentaires actions
}
```

### `NormalizedSecurityData`

Tous les providers doivent retourner des données normalisées vers ce format (chemins style Morningstar) :

```typescript
export interface NormalizedSecurityData {
  Portfolios?: Array<{
    AssetAllocations?: Array<{ Type: string; Value: number; SalePosition?: string; NotClassified?: number; BreakdownValues?: [...] }>;
    RegionalExposure?: Array<{ Type: string; Value: number; SalePosition?: string; NotClassified?: number }>;
    CountryExposure?: Array<{ Type: string; Value: number; SalePosition?: string; NotClassified?: number }>;
    GlobalStockSectorBreakdown?: Array<{ Type: string; Value: number; SalePosition?: string; NotClassified?: number }>;
    GlobalBondSectorBreakdownLevel2?: Array<{ Type: string; Value: number; SalePosition?: string; NotClassified?: number }>;
    StyleBoxBreakdown?: Array<{ Type: string; Value: number; SalePosition?: string; NotClassified?: number }>;
    PortfolioHoldings?: Array<{ SecurityName: string; Weighting: number }>;
    BondStyleBoxBreakdown?: Array<{ Type: string; Value: number; SalePosition?: string }>;
    IndustryGroupBreakdown?: Array<{ Type: string; Value: number; SalePosition?: string }>;
  }>;
  Country?: string;
  Sector?: { SectorCode?: string };
  QuantitativeFairValue?: { InvestmentStyle?: string };
  Industry?: { IndustryName?: string };
  Name?: string;
}
```

**Le `Classifier` n'a pas besoin de savoir d'où viennent les données** : il travaille toujours sur `NormalizedSecurityData`. Chaque provider est responsable de traduire son format natif (JSON Morningstar, HTML JustETF, JSON Yahoo, JSON CoinGecko) vers ce schéma commun.

### Convention de valeurs (facteur d'échelle)

Les valeurs de poids (`Value`, `Weighting`) doivent être exprimées en **pourcentage brut** (ex: `70.5` pour 70,5%), **pas** en fraction (ex: `0.705`).

Le `Classifier` applique déjà un facteur `* 100` dans `assignItems()` pour convertir en centièmes de pourcent attendus par Portfolio Performance (10000 = 100%). Un provider qui divisera par 100 produira des poids 10000 fois trop petits, qui seront filtrés par `normalizeBreakdown()`.

Règle : si le provider lit "70,50%" sur une page web, il doit retourner `Value: 70.5`, pas `Value: 0.705`.

---

## 4. Comment ajouter un nouveau provider

### Étapes

1. **Créer le fichier** `src/providers/<nom>-provider.ts`
2. **Implémenter `DataProvider`** :
   - `getProviderName()` retourne le nom unique du provider
   - `supports(security)` indique si le provider peut gérer cette sécurité
   - `getSecurityData(isin, viewId?)` récupère et normalise les données
   - Optionnel : `getSecurityDataForSecurity()` pour le routing contextuel
   - Optionnel : `getSalData()` pour les données actions (SAL)
3. **Enregistrer le provider** dans `src/providers/provider-router.ts` :
   ```typescript
   import { NewProvider } from "./new-provider";
   // dans le constructeur :
   this.register(new NewProvider());
   ```
4. **Ajouter une entrée dans le routing** de `config/default.json` si besoin
5. **Ajouter des tests** dans `test/providers/<nom>-provider.test.ts` (unitaires avec mock) et/ou `test/integration/<nom>-provider.integration.test.ts` (appels réseau réels)
6. **Vérifier** : `npx tsc --noEmit` et `npx jest test/`

### Exemple minimal

```typescript
import axios from "axios";
import { DataProvider, NormalizedSecurityData, SecurityDataResponse } from "./data-provider";
import { PPSecurity } from "../types";

export class NewProvider implements DataProvider {
  getProviderName(): string { return "newprovider"; }
  
  supports(security: PPSecurity): boolean {
    return !!security.isin || !!security.isinOverride;
  }
  
  async getSecurityData(isin: string, _viewId?: string): Promise<SecurityDataResponse | null> {
    try {
      const response = await axios.get(`https://api.exemple.com/securities/${isin}`);
      // ... normaliser vers NormalizedSecurityData ...
      return {
        type: "Fund",
        data: { Name: "...", Portfolios: [...] },
        secid: isin,
        provider: "newprovider",
      };
    } catch (error) {
      console.warn(`Warning: NewProvider failed for ${isin}: ${error.message}`);
      return null;
    }
  }
}
```

---

## 5. Décisions d'architecture importantes

### ❌ Pas de module `yahoo-finance2`

L'implémentation Yahoo utilise directement `axios` sur les endpoints non officiels de Yahoo Finance (`/v10/finance/quoteSummary`, `/v1/finance/search`).

**Raisons :**
- **Éviter une dépendance supplémentaire** non officielle qui peut casser sans préavis
- **Contrôle direct** sur les headers, timeouts, gestion des erreurs
- **Moins de surface de maintenance** : si Yahoo change son API, on modifie un seul fichier sans dépendre d'un mainteneur externe

**Option future** : migrer vers `yahoo-finance2` est possible ultérieurement si la maintenance devient trop lourde, mais ce n'est pas prioritaire.

### ✅ Normalisation des données

Tous les providers traduisent vers `NormalizedSecurityData` (format Morningstar-like). Le `Classifier` reste ainsi totalement agnostique de la source de données. Aucun changement n'est nécessaire dans `classifier.ts` pour ajouter un provider.

### ✅ `inclNotClassified`

Option de configuration sur `TaxonomyConfig` (ajoutée dans le cadre de la PR #1 simplifiée). Quand `true` et que `group.NotClassified` est présent, les poids de breakdown sont rescalés par `(1 - NotClassified/100)` pour refléter leur part du total du fonds. Défaut : `false` (comportement inchangé).

---

## 6. Commandes disponibles

| Commande | Description |
|----------|-------------|
| `npm run build` | Compile TypeScript (`tsc`) vers `dist/` |
| `npm run dev` | Lance en mode développement avec `ts-node` |
| `npm start` | Lance le build puis exécute `dist/index.js` |
| `npm run lint` | Vérifie prettier, eslint et TypeScript |
| `npm test` | Lance Jest (`NODE_ENV=test jest`) |
| `npx tsc --noEmit` | Vérification TypeScript sans émettre |

### Exécution CLI

```bash
npx pp-portfolio-classifier mon-portfolio.xml [output.xml]
```

- Input : fichier XML Portfolio Performance (non chiffré, sans IDs)
- Output (optionnel) : fichier classifié, par défaut `input.classified.xml`

---

## 7. Tests

### Organisation

| Répertoire | Type de tests |
|------------|---------------|
| `test/providers/` | Tests unitaires des providers (mocks axios) |
| `test/integration/` | Tests d'intégration avec appels réseau réels |
| `test/classifier.test.ts` | Tests de structure XML (pas d'appel API) |
| `test/embedded-taxonomies.test.ts` | Tests de la logique des taxonomies imbriquées |

### Conventions

- **Tests unitaires** : utiliser `jest.mock("axios")` ou `jest.spyOn(axios, "get")` avec `mockImplementation` pour contrôler les réponses par URL. Ne jamais faire de vrais appels réseau.
- **Tests d'intégration** : appels réseau réels vers justetf.com, yahoo.com, coingecko.com. Plus lents, peuvent fluctuer selon le réseau externe.
- Nom des fichiers : `<nom>-provider.test.ts` (unitaire) ou `<nom>-provider.integration.test.ts` (intégration)

### Lancer les tests

```bash
# Tous les tests
npm test

# Uniquement les tests unitaires (pas d'appel réseau)
npx jest test/providers/ test/classifier.test.ts test/embedded-taxonomies.test.ts

# Uniquement les tests d'intégration (réseau requis)
npx jest test/integration/
```

**Résultat attendu après une modification valide** : `Test Suites: X passed, X total` et `Tests: Y passed, Y total` (44 actuellement).

---

## 8. Configuration (`config/default.json` + `config/local.json`)

Le projet utilise `node-config`. `config/default.json` contient les valeurs par défaut. `config/local.json` (optionnel, à créer à la racine ou à côté du portfolio) surcharge ces valeurs.

### Sections importantes

```json
{
  "routing": { "ETF": ["justetf", "morningstar"], ... },
  "providers": { "defaultOrder": [...], "morningstar": {...}, "justetf": {...}, ... },
  "morningstar": { "domain": "de", "baseUrl": "...", "salBaseUrl": "...", "viewId": "ITsnapshot" },
  "taxonomies": { "asset_type": {...}, "region": {...}, ... },
  "mappings": { "AssetTypeMap": {...}, "RegionMap": {...}, ... },
  "embeddedTaxonomies": { "stock_style_in_asset": {...}, ... }
}
```

### Champs de `TaxonomyConfig` (dans `config/default.json` ou `local.json`)

| Champ | Type | Description |
|-------|------|-------------|
| `active` | `boolean \| "auto"` | Activer la taxonomie. `"auto"` = active si elle existe déjà dans le XML |
| `name` | `string` | Nom affiché dans Portfolio Performance |
| `sourcePath` | `string` | Chemin JSON dans la réponse normalisée (ex: `Portfolios[0].AssetAllocations`) |
| `filter` | `object` | Filtre lodash appliqué aux données |
| `multigroup` | `boolean` | Si `true`, conserve tous les groupes ; sinon uniquement le premier |
| `keyField` | `string` | Champ utilisé comme clé de catégorie |
| `valueField` | `string` | Champ utilisé comme valeur (poids) |
| `mapping` | `string\|object` | Clé de mapping dans `mappings` ou objet inline |
| `maxItems` | `number` | Limite le nombre d'items après flattening |
| `viewId` | `string` | ID de vue Morningstar spécifique (si différent du défaut) |
| `inclNotClassified` | `boolean` | Si `true`, rescale les poids par `(1 - NotClassified/100)`. Défaut `false` |
| `stockConfig` | `object` | Config spécifique pour les actions (salEndpoint, sourcePath, mapping, etc.) |

---

## 9. Règles de code

- **TypeScript strict** : `tsconfig.json` avec `"strict": true`. Pas de `any` sans raison justifiée.
- **Imports** : imports relatifs depuis `./providers/`, `./types`, etc. Pas d'imports absolus.
- **Nommage** : camelCase pour les variables/fonctions, PascalCase pour les classes/interfaces.
- **Commentaires** : en français (le projet est majoritairement en français pour les messages console et commentaires).
- **ESLint + Prettier** : respecter le style existant (2 espaces, points-virgules, guillemets doubles).
- **Gestion d'erreurs** : les providers doivent attraper les erreurs réseau et retourner `null` avec un `console.warn`, ne jamais faire planter le classificateur.

---

## 10. XML Portfolio Performance

Le format supporté est l'XML **non chiffré, sans IDs** de Portfolio Performance.

- `XMLHandler.load()` parse le fichier
- `XMLHandler.getSecurities()` extrait la liste des securities (UUID, nom, ISIN, note avec flags `#PPC:[...]`)
- `XMLHandler.updateSecurityAssignments()` écrit les taxonomies et assignations
- Les flags dans le note PP :
  - `#PPC:[ISIN2=US0000000000]` — ISIN alternatif pour la recherche
  - `#PPC:[ignore]` — ignorer toutes les taxonomies
  - `#PPC:[ignore=asset_type,region]` — ignorer des taxonomies spécifiques

---

## 11. Rate limiting (anti-blocage)

Pour éviter d'être blacklisté par les sites de données (notamment JustETF et ExtraETF), chaque provider utilise un `RateLimiter` qui limite le nombre d'appels par unité de temps.

### Configuration (`config/default.json` ou `config/local.json`)

```json
{
  "providers": {
    "rateLimit": {
      "maxCalls": 5,
      "windowMs": 60000
    }
  }
}
```

- `maxCalls` : nombre maximum d'appels par fenêtre de temps (défaut: 5)
- `windowMs` : durée de la fenêtre en millisecondes (défaut: 60000 = 1 minute)

Le `ProviderRouter` initialise un `RateLimiter` unique partagé par tous les providers. Chaque appel HTTP (`axios.get`) est précédé d'un `await rateLimiter.acquire(providerName)` qui attend si nécessaire avant d'effectuer la requête.

---

## 12. Checklist avant une PR

- [ ] `npx tsc --noEmit` passe sans erreur
- [ ] `npm run lint` passe (prettier + eslint)
- [ ] `npm test` : tous les tests passent
- [ ] Si nouveau provider : tests unitaires ET/OU d'intégration ajoutés
- [ ] Si modification du classifier : vérifier que les tests existants passent encore
- [ ] Documentation mise à jour si nécessaire (`readme.md`, ce fichier)
