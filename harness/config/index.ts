/** The harness configuration: the config file's schema and defaults, trust in a repository's config, secrets from the environment and instruction-file paths. Other subsystems import from here and nowhere else in this directory (ADR 45). */
export { configJsonSchema, SCHEMA_COMMENT, SCHEMA_PATH } from "./config-schema.ts";
export { harnessConfig, type HarnessConfig } from "./config.ts";
export {
  canonicalInstructionPath,
  changedFiles,
  fileUpdates,
  instructionText,
  isRepoPath,
  loadInstructionFiles,
  withFiles,
} from "./instruction-files.ts";
export { envSource, redactionPatterns, type SecretSource } from "./secrets.ts";
export { configHash, ConfigNotTrusted, type ConfigTrust, judge, NO_CONFIG, TrustStore } from "./trust.ts";
