import { OneClickInstall } from "../../OneClickInstall";
import { LodestarBeaconService } from "../../ethereum-services/LodestarBeaconService";

const lodestar = () => LodestarBeaconService.buildByUserInput("mainnet", [], "/opt/stereum", [], [], "https://beaconstate.example");

function preset(name, beacon) {
  const install = new OneClickInstall();
  install.executionClient = [];
  install.beaconService = [beacon];
  install.handleArchiveTags(name);
  return beacon.command;
}

test("a Lodestar archive node syncs from genesis and keeps its history", () => {
  const command = preset("archive", lodestar());

  expect(command.some((c) => c.includes("--checkpointSyncUrl"))).toBe(false);
  expect(command.filter((c) => c === "--serveHistoricalState")).toHaveLength(1);
});

test("other presets leave Lodestar's pruning alone", () => {
  const command = preset("staking", lodestar());

  expect(command).toContain("--checkpointSyncUrl=https://beaconstate.example");
  expect(command).not.toContain("--serveHistoricalState");
});
