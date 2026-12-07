import { existsSync } from "node:fs";
import { registerHooks } from "node:module";
import { fileURLToPath } from "node:url";

/**
 * The Worker uses `.js` specifiers that esbuild resolves to `.ts` sources.
 * Node's built-in type stripping does not rewrite those specifiers, so the CLI
 * scripts use this hook to try the matching `.ts` file before Node's resolver.
 */
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (!specifier.startsWith(".") || !specifier.endsWith(".js") || !context.parentURL) {
      return nextResolve(specifier, context);
    }
    const candidate = new URL(`${specifier.slice(0, -3)}.ts`, context.parentURL);
    if (candidate.protocol === "file:" && existsSync(fileURLToPath(candidate))) {
      return { url: candidate.href, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
});
