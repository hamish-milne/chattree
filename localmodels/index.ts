/** The local model host: the daemon over llama-server, its client, the model store and the settings schema. Other systems import from here and nowhere else in localmodels/ (ADR 45); add to this list when something else needs a name. */
export { catalog, resolveName, samplingSettings } from "./catalog.ts";
export { type ClientEvent, type DaemonClient, DaemonError, ensureDaemon, findDaemon, launchDetached, waitGone } from "./client.ts";
export { dialectChoice, localModelsSchema, type ModelEntry, modelSource, modeSampling, type Sampling } from "./config.ts";
export { type DaemonStatus } from "./control.ts";
export { logFile } from "./daemon-files.ts";
export { Daemon, DaemonRunning } from "./daemon.ts";
export { LocalModelHost } from "./host.ts";
export { type InstallPlan, latestTag } from "./install.ts";
export { inventory, type ModelInfo, pruneFiles } from "./inventory.ts";
export { Lock } from "./lock.ts";
export { dataDir } from "./plan.ts";
export { thisMachine } from "./release.ts";
export { type ResolvedSampling, resolveSampling, samplingYaml } from "./sampling.ts";
