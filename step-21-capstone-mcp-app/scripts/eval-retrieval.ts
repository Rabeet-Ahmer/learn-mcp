import { readFileSync } from "node:fs";
import path from "node:path";
import { cosineSimilarity } from "../src/retrieval/embeddings.ts";
import { splitDocumentIntoPassages } from "../src/retrieval/supplier-docs.ts";
import { getCliEmbedder } from "./workers-ai-embedder.ts";

interface EvalDoc {
  orgId: string;
  sourcePath: string;
  title: string;
  body: string;
}

interface EvalQuestion {
  orgId: string;
  question: string;
  expectedSourcePath: string | null;
  expectedLine: number | null;
}

interface EvalConfig {
  abstainThreshold: number;
  testAbstainThreshold: number;
  topK: number;
  documents: EvalDoc[];
  questions: EvalQuestion[];
}

const evalPath = path.resolve(import.meta.dirname, "..", "evals", "retrieval.json");
const config = JSON.parse(readFileSync(evalPath, "utf8")) as EvalConfig;

async function main(): Promise<void> {
  const isTest = process.argv.includes("--test");
  const embedder = getCliEmbedder(process.argv);
  const threshold = isTest ? config.testAbstainThreshold : config.abstainThreshold;

  const indexed: Array<{
    orgId: string;
    sourcePath: string;
    lineStart: number;
    content: string;
    vector: number[];
  }> = [];

  for (const doc of config.documents) {
    const passages = splitDocumentIntoPassages(doc.body);
    const vectors = await embedder.embed(passages.map((p) => p.content));
    for (let i = 0; i < passages.length; i++) {
      indexed.push({
        orgId: doc.orgId,
        sourcePath: doc.sourcePath,
        lineStart: passages[i].lineStart,
        content: passages[i].content,
        vector: vectors[i],
      });
    }
  }

  let passed = 0;
  for (const q of config.questions) {
    const [qVec] = await embedder.embed([q.question]);
    const scoped = indexed
      .filter((item) => item.orgId === q.orgId)
      .map((item) => ({
        ...item,
        score: cosineSimilarity(qVec, item.vector),
      }))
      .sort((a, b) => b.score - a.score)
      .slice(0, config.topK);

    const passing = scoped.filter((m) => m.score >= threshold);

    if (q.expectedSourcePath === null) {
      if (passing.length === 0) {
        passed++;
      } else {
        console.error(
          `FAIL (expected abstain) for "${q.question}": top match ${passing[0].sourcePath}:${passing[0].lineStart} (${passing[0].score.toFixed(3)})`,
        );
      }
    } else {
      const hit = passing.some(
        (m) => m.sourcePath === q.expectedSourcePath && m.lineStart === q.expectedLine,
      );
      if (hit) {
        passed++;
      } else {
        console.error(
          `FAIL (expected ${q.expectedSourcePath}:${q.expectedLine}) for "${q.question}"`,
        );
      }
    }
  }

  console.log(`Retrieval eval: ${passed}/${config.questions.length} passed (threshold=${threshold}).`);
  if (passed < config.questions.length) {
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
