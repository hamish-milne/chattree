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
