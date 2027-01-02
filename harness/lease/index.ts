/** The per-thread lease: who is driving a thread, and the reference a lease is recorded under. Other subsystems import from here and nowhere else in this directory (ADR 45). */
export { refLeaseBackend } from "./lease-ref.ts";
export { type LeaseBefore, type LeaseEnv, type LeaseOwner, type LeaseState, LeaseStore, sharedLeaseStore, ThreadBusy } from "./lease.ts";
