import { readFileSync } from "node:fs";
import path from "node:path";
import { cosineSimilarity, type Embedder } from "../src/retrieval/embeddings.ts";
import { POLICY_COMPANIES, PRODUCT_CATALOG } from "../src/retrieval/policy-fixtures.ts";
import { extractProductCode, splitPolicyIntoPassages } from "../src/retrieval/policy.ts";
import { getCliEmbedder } from "./workers-ai-embedder.ts";

interface ExpectedCitation {
  documentId: string;
  line: number;
}

interface EvalQuestion {
  question: string;
  expected: ExpectedCitation | "abstain";
}

interface ProductQuestion {
  question: string;
  expectedSku: string;
}

interface ProductCodeQuestion {
  question: string;
  expectedSku: string;
}

interface EvalFile {
  model: string;
  dimensions: number;
  topK: number;
  /** Threshold tuned for the real `@cf/baai/bge-m3` model. */
  abstainThreshold: number;
  /** Lower threshold for the deterministic hash stand-in, whose scores run lower. */
  testAbstainThreshold: number;
  minFoundInTopThree: number;
  minCorrectAbstentions: number;
  minProductMeaningFound: number;
  minProductCodesFound: number;
  companies: Array<{
    key: "shared" | "enterprise";
    questions: EvalQuestion[];
    productQuestions: ProductQuestion[];
  }>;
  productCodeQuestions: ProductCodeQuestion[];
}

interface RankedPassage {
  documentId: string;
  line: number;
  similarity: number;
}

interface RankedProduct {
  sku: string;
  similarity: number;
}

const evalPath = path.resolve(import.meta.dirname, "..", "evals", "retrieval.json");
const config = JSON.parse(readFileSync(evalPath, "utf8")) as EvalFile;

function isCitation(value: EvalQuestion["expected"]): value is ExpectedCitation {
  return typeof value === "object" && value !== null;
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function thresholdFor(embedder: Embedder): number {
  return embedder.mode === "deterministic"
    ? config.testAbstainThreshold
    : config.abstainThreshold;
}

async function rankPassages(
  embedder: Embedder,
  passages: ReadonlyArray<{ documentId: string; line: number; content: string }>,
  question: string,
): Promise<RankedPassage[]> {
  const passageVectors = await embedder.embed(passages.map((passage) => passage.content));
  const [questionVector] = await embedder.embed([question]);
  assert(questionVector, "Question embedding was empty.");
  return passages
    .map((passage, index) => ({
      documentId: passage.documentId,
      line: passage.line,
      similarity: cosineSimilarity(questionVector, passageVectors[index]!),
    }))
    .sort((a, b) => b.similarity - a.similarity || a.line - b.line);
}

async function main(): Promise<void> {
  const embedder = getCliEmbedder(process.argv);
  assert(
    embedder.model === config.model || embedder.mode === "deterministic",
    `Eval uses ${config.model}; embedder is ${embedder.model}. Use the same model for passages and questions.`,
  );
  const threshold = thresholdFor(embedder);

  let foundInTopThree = 0;
  let answerableCount = 0;
  let correctAbstentions = 0;
  let abstainCount = 0;
  let productsFound = 0;
  let productQuestionCount = 0;
  let codesFoundByWords = 0;
  const failures: string[] = [];

  for (const company of config.companies) {
    const fixture = POLICY_COMPANIES.find((candidate) => candidate.key === company.key);
    assert(fixture, `No policy fixture for company "${company.key}".`);

    const passages = fixture.documents.flatMap((document) =>
      splitPolicyIntoPassages(document.text).map((passage) => ({
        documentId: document.documentId,
        line: passage.line,
        content: passage.content,
      })),
    );
    assert(passages.length > 0, `No passages for company "${company.key}".`);

    for (const evalQuestion of company.questions) {
      const ranked = await rankPassages(embedder, passages, evalQuestion.question);
      const top = ranked[0];
      const expected = evalQuestion.expected;

      if (expected === "abstain") {
        abstainCount += 1;
        if (!top || top.similarity < threshold) {
          correctAbstentions += 1;
        } else {
          failures.push(
            `[${company.key}] expected abstain for "${evalQuestion.question}" but got ${top.documentId}:${top.line} (${top.similarity.toFixed(3)} >= ${threshold})`,
          );
        }
        continue;
      }

      // "Found in the top three" measures ranking quality, independent of the
      // abstain threshold. Whether a person would accept the answer is measured
      // separately (the top similarity against the threshold), so tuning one
      // number cannot hide a ranking regression.
      answerableCount += 1;
      const topThree = ranked.slice(0, config.topK);
      const hit = topThree.some(
        (candidate) =>
          candidate.documentId === expected.documentId && candidate.line === expected.line,
      );
      if (hit) {
        foundInTopThree += 1;
      } else {
        failures.push(
          `[${company.key}] "${evalQuestion.question}" expected ${expected.documentId}:${expected.line}, got ${topThree.map((r) => `${r.documentId}:${r.line}(${r.similarity.toFixed(3)})`).join(", ") || "nothing"}`,
        );
      }
    }

    const products = PRODUCT_CATALOG[company.key];
    assert(products.length > 0, `No products for company "${company.key}".`);
    const productVectors = await embedder.embed(products.map((product) => product.description));
    for (const productQuestion of company.productQuestions) {
      productQuestionCount += 1;
      const [questionVector] = await embedder.embed([productQuestion.question]);
      assert(questionVector, "Product question embedding was empty.");
      const ranked: RankedProduct[] = products
        .map((product, index) => ({
          sku: product.sku,
          similarity: cosineSimilarity(questionVector, productVectors[index]!),
        }))
        .sort((a, b) => b.similarity - a.similarity || a.sku.localeCompare(b.sku))
        .slice(0, config.topK);
      if (ranked.some((candidate) => candidate.sku === productQuestion.expectedSku)) {
        productsFound += 1;
      } else {
        failures.push(
          `[${company.key}] product "${productQuestion.question}" expected ${productQuestion.expectedSku}, got ${ranked.map((r) => `${r.sku}(${r.similarity.toFixed(3)})`).join(", ")}`,
        );
      }
    }
  }

  // Exact SKU lookup is the "search by words" half of hybrid search. The eval
  // extracts a code from the question the same way the tool does, so a change
  // that breaks code lookup fails here before a user sees it.
  const allSkus = new Set(
    Object.values(PRODUCT_CATALOG).flatMap((products) => products.map((product) => product.sku)),
  );
  for (const item of config.productCodeQuestions) {
    const extracted = extractProductCode(item.question);
    if (extracted === item.expectedSku && allSkus.has(item.expectedSku)) {
      codesFoundByWords += 1;
    } else {
      failures.push(
        `product code "${item.question}" extracted ${extracted ?? "nothing"}; expected ${item.expectedSku}`,
      );
    }
  }

  const foundRate = answerableCount > 0 ? foundInTopThree / answerableCount : 0;
  const abstainRate = abstainCount > 0 ? correctAbstentions / abstainCount : 0;
  const productRate = productQuestionCount > 0 ? productsFound / productQuestionCount : 0;
  const codeRate =
    config.productCodeQuestions.length > 0
      ? codesFoundByWords / config.productCodeQuestions.length
      : 0;

  console.log(
    `Retrieval eval (${embedder.model}, ${embedder.mode}, threshold ${threshold}, top ${config.topK})`,
  );
  console.log(
    `  policy found in top three: ${foundInTopThree}/${answerableCount} = ${(foundRate * 100).toFixed(1)}%`,
  );
  console.log(
    `  correct abstentions: ${correctAbstentions}/${abstainCount} = ${(abstainRate * 100).toFixed(1)}%`,
  );
  console.log(
    `  products found by meaning in top three: ${productsFound}/${productQuestionCount} = ${(productRate * 100).toFixed(1)}%`,
  );
  console.log(
    `  product codes found by word search: ${codesFoundByWords}/${config.productCodeQuestions.length} = ${(codeRate * 100).toFixed(1)}%`,
  );
  for (const failure of failures) {
    console.log(`  MISS ${failure}`);
  }

  assert(
    foundRate >= config.minFoundInTopThree,
    `policy found-in-top-three ${foundRate.toFixed(3)} is below required ${config.minFoundInTopThree}`,
  );
  assert(
    abstainRate >= config.minCorrectAbstentions,
    `correct abstentions ${abstainRate.toFixed(3)} is below required ${config.minCorrectAbstentions}`,
  );
  assert(
    productRate >= config.minProductMeaningFound,
    `products found by meaning ${productRate.toFixed(3)} is below required ${config.minProductMeaningFound}`,
  );
  assert(
    codeRate >= config.minProductCodesFound,
    `product codes found by word search ${codeRate.toFixed(3)} is below required ${config.minProductCodesFound}`,
  );
  console.log(`PASS: retrieval thresholds met at threshold ${threshold}.`);
}

main().catch((error) => {
  console.error(`FAIL: ${error instanceof Error ? error.message : error}`);
  process.exitCode = 1;
});
