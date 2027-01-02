/**
 * The import rules (`pnpm deps`; see docs/adr/0045-import-structure-is-enforced.md). They say what docs/map/index.md says in
 * prose: dependencies point down the layers, and a cycle is never allowed between value imports. Known violations that are
 * waiting to be fixed are in `.dependency-cruiser-known-violations.json`; that list may only get shorter (`pnpm deps:baseline`
 * rewrites it, and a review should see it shrink).
 *
 * @type {import("dependency-cruiser").IConfiguration}
 */
export default {
  forbidden: [
    {
      name: "no-value-cycle",
      severity: "error",
      comment:
        "Files that import each other at run time load in an order that depends on who is loaded first. Break the cycle (move the shared part down).",
      from: {},
      to: { circular: true, viaOnly: { dependencyTypesNot: ["type-only"] } },
    },
    {
      name: "no-circular",
      severity: "error",
      comment:
        "A cycle of type imports does not fail at run time, but it ties the files together for every reader. Move the shared types to a file both import.",
      from: {},
      to: { circular: true },
    },
    {
      name: "src-is-the-bottom",
      severity: "error",
      comment: "src/ is the runtime-independent core: it imports nothing from the rest of the repository.",
      from: { path: "^src/" },
      to: { path: "^(hosts|localmodels|transcript|providers|harness|app|cli|ui|extensions)/" },
    },
    {
      name: "hosts-only-use-src",
      severity: "error",
      from: { path: "^hosts/" },
      to: { path: "^(localmodels|transcript|providers|harness|app|cli|ui|extensions)/" },
    },
    {
      name: "localmodels-is-below-the-harness",
      severity: "error",
      from: { path: "^localmodels/" },
      to: { path: "^(transcript|harness|app|cli|ui|extensions)/" },
    },
    {
      name: "providers-do-not-know-the-transcript",
      severity: "error",
      comment:
        "Adapters turn a request into a wire format. What they take of the transcript comes through the transcript model (ADR 45), not the harness.",
      from: { path: "^providers/" },
      to: { path: "^(harness|app|cli|ui|extensions)/" },
    },
    {
      name: "harness-does-not-know-hosts",
      severity: "error",
      from: { path: "^harness/" },
      to: { path: "^(app|cli|ui|extensions)/" },
    },
    {
      name: "app-does-not-know-hosts",
      severity: "error",
      comment: "app/ is what the terminal and the extension share; it cannot depend on either of them.",
      from: { path: "^app/" },
      to: { path: "^(cli|ui|extensions)/" },
    },
    {
      name: "hosts-do-not-know-each-other",
      severity: "error",
      comment: "The terminal (cli), the UI core (ui) and the extension are siblings; what they share goes down into app/.",
      from: { path: "^cli/" },
      to: { path: "^(ui|extensions)/" },
    },
    {
      name: "ui-does-not-know-the-terminal",
      severity: "error",
      from: { path: "^ui/" },
      to: { path: "^(cli|extensions)/" },
    },
    {
      name: "only-through-the-index",
      severity: "error",
      comment:
        "A system's `index.ts` is its public surface (ADR 45). Code outside it imports from there, never from one of its other files; if something is missing, add it to the index.",
      from: { path: "^([^/]+)/", pathNot: "^ui/model/" },
      to: {
        path: "^(src|transcript|hosts|localmodels|providers|harness|app)/",
        pathNot: ["^$1/", "^(src|transcript|hosts|localmodels|providers|harness|app)/index\\.ts$", "^src/(validate|nth)\\.ts$"],
      },
    },
    {
      name: "subsystems-only-through-the-index",
      severity: "error",
      comment:
        "Inside harness/, each subsystem directory is a seam of its own: a file in one subsystem imports another only through that subsystem's `index.ts` (ADR 45). If something is missing, add it to the index.",
      from: { path: "^harness/([^/]+)/" },
      to: { path: "^harness/[^/]+/", pathNot: ["^harness/$1/", "^harness/[^/]+/index\\.ts$"] },
    },
    {
      name: "ui-subsystems-only-through-the-index",
      severity: "error",
      comment:
        "Like harness/, ui/ is a tree: `model`, `host`, `controller` and `fixtures` each have an `index.ts`, and a file in another subsystem or in the extension imports from there (ADR 45). The webview, the browser preview and the web build are bundled separately and are not checked, and neither are `ui/fixtures` and `ui/host/web-host.ts`, which go into those bundles: they import `ui/model` and `ui/fixtures` one file at a time, because through the index the bundler keeps about twice as much (the webview goes from 364 KB to 790 KB).",
      from: { path: "^(ui/([^/]+)|extensions)/", pathNot: ["^ui/fixtures/", "^ui/host/web-host\\.ts$"] },
      to: { path: "^ui/[^/]+/", pathNot: ["^ui/$2/", "^ui/[^/]+/index\\.ts$"] },
    },
    {
      name: "harness-root-is-only-the-index",
      severity: "error",
      comment: "harness/index.ts is the public surface of the harness and holds nothing but re-exports from the subsystems' indexes.",
      from: { path: "^harness/index\\.ts$" },
      to: { path: "^harness/", pathNot: "^harness/[^/]+/index\\.ts$" },
    },
    {
      name: "ui-model-is-browser-safe",
      severity: "error",
      comment:
        "ui/model runs in the webview, which is a separate bundle. By value it may use only the two pure modules of src it already does (`validate`, `nth`); a barrel such as src/index.ts would bring the schemas, git and the file system into the page. Type imports cost nothing and are free.",
      from: { path: "^ui/model/" },
      to: {
        path: "^(src|transcript|hosts|localmodels|providers|harness|app|cli|ui|extensions)/",
        pathNot: ["^ui/model/", "^src/(validate|nth)\\.ts$"],
        dependencyTypesNot: ["type-only"],
      },
    },
    {
      name: "not-to-unresolvable",
      severity: "error",
      from: {},
      to: { couldNotResolve: true },
    },
  ],
  options: {
    doNotFollow: { path: "node_modules" },
    tsConfig: { fileName: "tsconfig.json" },
    // Without this the type-only imports are not seen, and neither is the difference between them and the others.
    tsPreCompilationDeps: true,
    enhancedResolveOptions: { exportsFields: ["exports"], conditionNames: ["import", "require", "node", "default", "types"] },
    skipAnalysisNotInRules: true,
  },
};
