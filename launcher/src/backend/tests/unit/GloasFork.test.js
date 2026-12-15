import { compareVersions, gloasForkTime, gloasReadiness, GLOAS_FORKS } from "@/share/gloasFork";

const SEPOLIA_FORK = 1791294816; // 2026-10-06, epoch 353024
const HOODI_FORK = 1797361944; // 2026-12-15 19:12:24 UTC, epoch 143616

const service = (service, network, imageVersion, name = service) => ({ service, name, config: { network, imageVersion } });

test("hoodi's fork is at epoch 143616, 15 Dec 2026 19:12:24 UTC", () => {
  expect(GLOAS_FORKS.hoodi.epoch).toBe(143616);
  expect(new Date(gloasForkTime("hoodi") * 1000).toISOString()).toBe("2026-12-15T19:12:24.000Z");
});

test("the fork time follows from genesis and epoch", () => {
  expect(gloasForkTime("sepolia")).toBe(SEPOLIA_FORK);
  expect(gloasForkTime("hoodi")).toBe(HOODI_FORK);
});

test("an unscheduled or unknown network has no fork time", () => {
  expect(GLOAS_FORKS.mainnet.epoch).toBeNull();
  expect(gloasForkTime("mainnet")).toBeNull();
  expect(gloasForkTime("gnosis")).toBeNull();
  expect(gloasForkTime(undefined)).toBeNull();
});

test.each([
  ["v8.2.2", "8.3.0-rc.0", -1],
  ["v8.3.0-rc.0", "8.3.0-rc.0", 0],
  ["v8.3.0-rc.1", "8.3.0-rc.0", 1],
  ["v8.3.0", "8.3.0-rc.0", 1],
  ["multiarch-v26.8.0", "26.10.0", -1],
  ["multiarch-v26.10.0", "26.10.0", 0],
  ["v1.17.10", "1.17.7", 1],
  ["1.12", "1.12.0", 0],
  ["v3.0.0-rc.10", "3.0.0-rc.9", 1],
])("compareVersions(%s, %s) = %d", (a, b, expected) => {
  expect(compareVersions(a, b)).toBe(expected);
});

test("tags that are not versions are not compared", () => {
  expect(compareVersions("latest", "1.0.0")).toBeNull();
  expect(compareVersions(undefined, "1.0.0")).toBeNull();
});

test("only services below the minimum are listed", () => {
  const result = gloasReadiness(
    [
      service("TekuBeaconService", "sepolia", "26.8.1", "Teku"),
      service("GethService", "sepolia", "v1.17.7", "Geth"),
      service("LighthouseValidatorService", "sepolia", "v8.3.0-rc.0", "Lighthouse"),
      service("NimbusBeaconService", "sepolia", "multiarch-v26.8.0", "Nimbus"),
    ],
    SEPOLIA_FORK - 86400
  );

  expect(result).toEqual([
    {
      network: "sepolia",
      forkTime: SEPOLIA_FORK,
      forked: false,
      outdated: [
        { name: "Teku", service: "TekuBeaconService", version: "26.8.1", minimum: "26.9.1" },
        { name: "Nimbus", service: "NimbusBeaconService", version: "multiarch-v26.8.0", minimum: "26.10.0" },
      ],
    },
  ]);
});

test("the result says when the fork has passed", () => {
  const [sepolia] = gloasReadiness([service("PrysmBeaconService", "sepolia", "v7.1.8")], SEPOLIA_FORK);

  expect(sepolia.forked).toBe(true);
});

test("networks without a schedule, unchecked services and unknown tags are skipped", () => {
  const result = gloasReadiness(
    [
      service("FlashbotsMevBoostService", "hoodi", "1.12"),
      service("TekuBeaconService", "mainnet", "26.8.1"),
      service("MetricsExporterService", "sepolia", "v1.0.0"),
      service("GethService", "sepolia", "latest"),
      { service: "GethService" },
    ],
    SEPOLIA_FORK
  );

  expect(result).toEqual([]);
});

test("a service without a compatible release is always listed", () => {
  const [sepolia] = gloasReadiness([service("CharonService", "sepolia", "v1.11.0", "Obol Charon")], SEPOLIA_FORK);

  expect(sepolia.outdated).toEqual([{ name: "Obol Charon", service: "CharonService", version: "v1.11.0", minimum: null }]);
  // SSV 2.x can't follow the fork, v3 from unstable.0 on can
  const [ssv] = gloasReadiness(
    [
      service("SSVNetworkService", "sepolia", "v2.5.2", "SSV"),
      service("SSVNetworkService", "sepolia", "v3.0.0-unstable.0", "SSV v3"),
      service("SSVDKGService", "sepolia", "v3.1.1", "SSV DKG"),
    ],
    SEPOLIA_FORK
  );
  expect(ssv.outdated).toEqual([
    { name: "SSV", service: "SSVNetworkService", version: "v2.5.2", minimum: "3.0.0-unstable.0" },
    { name: "SSV DKG", service: "SSVDKGService", version: "v3.1.1", minimum: null },
  ]);
});

test("on hoodi every client is checked against the first release that follows its fork", () => {
  const result = gloasReadiness(
    [
      service("NethermindService", "hoodi", "2.2.0", "Nethermind"),
      service("NethermindService", "hoodi", "2.3.0", "Nethermind new"),
      service("LodestarBeaconService", "hoodi", "v1.51.0", "Lodestar"),
      service("LodestarBeaconService", "hoodi", "v2.0.0-rc.2", "Lodestar rc"),
      service("LodestarValidatorService", "hoodi", "v2.0.0", "Lodestar VC"),
      service("TekuBeaconService", "hoodi", "26.11.0", "Teku"),
      service("NimbusBeaconService", "hoodi", "multiarch-v26.11.2", "Nimbus"),
      service("PrysmBeaconService", "hoodi", "v7.3.3", "Prysm"),
      service("LighthouseBeaconService", "hoodi", "v8.4.0-rc.1", "Lighthouse"),
      service("BesuService", "hoodi", "26.11.2", "Besu"),
      service("GethService", "hoodi", "v1.17.10", "Geth"),
      service("RethService", "hoodi", "v2.11.0", "Reth"),
      service("RethService", "hoodi", "v2.12.0", "Reth new"),
      service("CharonService", "hoodi", "v2.0.0-rc2", "Obol Charon"),
      service("CharonService", "hoodi", "v2.0.0-rc5", "Obol Charon new"),
      service("PlutoService", "hoodi", "v1.7.1", "Obol Pluto"),
      service("EthrexService", "hoodi", "v33.0.0", "Ethrex"),
      service("EthrexService", "hoodi", "v32.0.0", "Ethrex old"),
      service("SSVNetworkService", "hoodi", "v2.5.2", "SSV"),
      service("SSVNetworkService", "hoodi", "v3.0.0-unstable.0", "SSV old contract"),
      service("SSVNetworkService", "hoodi", "v3.0.0-unstable.1", "SSV new"),
      service("SSVDKGService", "hoodi", "v3.1.1", "SSV DKG"),
    ],
    HOODI_FORK - 86400
  );

  expect(result).toEqual([
    {
      network: "hoodi",
      forkTime: HOODI_FORK,
      forked: false,
      outdated: [
        { name: "Nethermind", service: "NethermindService", version: "2.2.0", minimum: "2.3.0" },
        { name: "Lodestar", service: "LodestarBeaconService", version: "v1.51.0", minimum: "2.0.0" },
        { name: "Lodestar rc", service: "LodestarBeaconService", version: "v2.0.0-rc.2", minimum: "2.0.0" },
        { name: "Teku", service: "TekuBeaconService", version: "26.11.0", minimum: "26.11.1" },
        { name: "Prysm", service: "PrysmBeaconService", version: "v7.3.3", minimum: "7.4.0" },
        { name: "Besu", service: "BesuService", version: "26.11.2", minimum: "26.11.3" },
        { name: "Geth", service: "GethService", version: "v1.17.10", minimum: "1.17.11" },
        { name: "Reth", service: "RethService", version: "v2.11.0", minimum: "2.12.0" },
        { name: "Obol Charon", service: "CharonService", version: "v2.0.0-rc2", minimum: "2.0.0-rc5" },
        { name: "Obol Pluto", service: "PlutoService", version: "v1.7.1", minimum: null },
        { name: "Ethrex old", service: "EthrexService", version: "v32.0.0", minimum: "33.0.0" },
        { name: "SSV", service: "SSVNetworkService", version: "v2.5.2", minimum: "3.0.0-unstable.1" },
        { name: "SSV old contract", service: "SSVNetworkService", version: "v3.0.0-unstable.0", minimum: "3.0.0-unstable.1" },
        { name: "SSV DKG", service: "SSVDKGService", version: "v3.1.1", minimum: null },
      ],
    },
  ]);
});
