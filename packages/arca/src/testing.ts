export type {
  FakeArca,
  FakeArcaClientOptions,
  FakeArcaIssue,
  LostRequest,
} from "./testing/fake-arca";
// biome-ignore lint/performance/noBarrelFile: package subpath re-exports the test double
export { createFakeArca } from "./testing/fake-arca";
