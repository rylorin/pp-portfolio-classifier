#!/usr/bin/env node

// should be at the very beginning to initialize node-config paths before loading
import initConfig from "./config";
initConfig();

import * as path from "path";
import { Classifier } from "./classifier";
import { ProviderRouter } from "./providers/provider-router";
import { XMLHandler } from "./xml-helper";

async function main(): Promise<void> {
  const inputFile = process.argv[2];

  if (!inputFile) {
    console.error("Usage: npm start <input_file.xml> [output_file.xml]");
    process.exit(1);
  }

  const outputFile =
    process.argv[3] ||
    path.join(path.dirname(inputFile), path.basename(inputFile, path.extname(inputFile)) + ".classified.xml");

  // 1. Init modules
  const xmlHandler = new XMLHandler();
  const api = new ProviderRouter();
  const classifier = new Classifier(xmlHandler, api);

  // 2. Load XML
  try {
    xmlHandler.load(inputFile);
  } catch (e) {
    console.error("Error reading XML:", e);
    process.exit(1);
  }

  // 3. Get Securities
  const securities = xmlHandler.getSecurities();
  console.log(`Found ${securities.length} securities.`);

  // 4. Process loop
  let _processedCount = 0;

  for (const sec of securities) {
    // console.log("Processing", sec);
    if (sec.isRetired) continue;
    if (!sec.isin && !sec.isinOverride) {
      console.log(`Skipping ${sec.name} (no ISIN).`);
      continue;
    }

    console.log(`Processing ${sec.name} (${sec.isin})...`);

    try {
      await classifier.classifySecurity(sec);
    } catch (err: any) {
      console.error(`  Error processing ${sec.isin}:`);
      if (err.isAxiosError) console.error(`  Error #${err.status}: ${err.response?.data.error_message}`);
      else console.error(err);
    }

    _processedCount++;
    // Petit délai pour être gentil avec l'API
    await new Promise((resolve) => setTimeout(resolve, 500));
  }

  // 5. Save XML (Test de compatibilité: on sauvegarde sans modif pour voir si PP l'ouvre)
  xmlHandler.save(outputFile);
  console.log("Done. Try opening the output file in Portfolio Performance.");
}

main().catch((error) => console.error(error));
