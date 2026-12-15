import fs from "fs";
import os from "os";
import path from "path";
import YAML from "yaml";
import { execFileSync } from "child_process";
import {
  charonBuilderFlags,
  applyCharonBuilderFlags,
  builderSection,
  withBuilderSection,
  clusterManagedBy,
  isLegacyProposerConfig,
  settingsFromProposerConfig,
  clusterSettingsProblems,
  dvtConfiguration,
  charonVersionOf,
  parseRemoteProposerConfig,
  remoteProposerConfigCopy,
  remoteBuilderApi,
  beaconUrlsOf,
} from "@/share/obolBuilders";
import { GLOAS_FORKS, GLOAS_MIN_VERSIONS } from "@/share/gloasFork";

const KEY = "0xb87f614580c8c94e9163afbc888815950c8430cc270cd541b8154a35728885a85563516d2d47fc63f562ac5f68a4ea8f";
// as Charon v2.0.0-rc4 and later writes it: the majority fee recipient as default, entries only for keys that differ
const charonConfig = {
  version: "v1.0.0",
  lock_hash: "0xabcd",
  revision: 0,
  revision_hash: "0x1234",
  proposer_config: { [KEY]: { fee_recipient: "0x2222222222222222222222222222222222222222" } },
  default_config: { fee_recipient: "0x1111111111111111111111111111111111111111", gas_limit: "200000000" },
};
const cluster = {
  relays: [{ url: "https://0xaa@hoodi.titanrelay.xyz" }, { url: "https://relay-hoodi.ultrasound.money/" }],
  minBid: "0.01",
  maxExecutionPayment: "0.05",
  boostFactor: 90,
};

test("the cluster settings become Charon's builder flags in gwei, without auth or relay keys", () => {
  expect(charonBuilderFlags(cluster)).toEqual([
    "--proposer-config-builder-urls=https://hoodi.titanrelay.xyz,https://relay-hoodi.ultrasound.money",
    "--proposer-config-builder-min-bid=10000000",
    "--proposer-config-builder-boost-factor=90",
    "--proposer-config-builder-max-execution-payment=50000000",
  ]);
  // Charon refuses the bid flags without builders
  expect(charonBuilderFlags({ ...cluster, relays: [] })).toEqual([]);
  // the names before v2.0.0-rc4 go too, a gas limit set by hand stays
  const command = [
    "run",
    "--builder-api",
    "--builder-urls=https://old.example",
    "--proposer-config-builder-urls=https://older.example",
    "--proposer-config-builder-min-bid=5",
    "--proposer-config-gas-limit=60000000",
  ];
  expect(applyCharonBuilderFlags(command, ["--proposer-config-builder-urls=https://new.example"])).toEqual([
    "run",
    "--builder-api",
    "--proposer-config-gas-limit=60000000",
    "--proposer-config-builder-urls=https://new.example",
  ]);
  // saving the same settings again changes nothing
  const once = applyCharonBuilderFlags(command, charonBuilderFlags(cluster));
  expect(applyCharonBuilderFlags(once, charonBuilderFlags(cluster))).toEqual(once);
  expect(clusterSettingsProblems({ boostFactor: 0 })).toHaveLength(1);
  expect(clusterSettingsProblems({ boostFactor: null })).toEqual([]);
});

test("the builder section matches what Charon writes for the same flags, and reads back into the dialog's settings", () => {
  expect(builderSection(cluster)).toEqual({
    min_bid: "10000000",
    builder_boost_factor: "90",
    max_execution_payment: "50000000",
    builders: [{ url: "https://hoodi.titanrelay.xyz" }, { url: "https://relay-hoodi.ultrasound.money" }],
  });
  // Charon's default boost factor is 100
  expect(builderSection({ ...cluster, boostFactor: null }).builder_boost_factor).toBe("100");
  const config = withBuilderSection(charonConfig, cluster);
  expect(config.proposer_config).toEqual(charonConfig.proposer_config);
  expect(settingsFromProposerConfig(config)).toMatchObject({ minBid: "0.01", maxExecutionPayment: "0.05", boostFactor: 90 });
  expect(withBuilderSection(config, { relays: [] }).default_config.builder).toBeUndefined();
  // a changed file loses its revision hash (Charon checks it only when present), an unchanged one keeps it
  expect(config.revision_hash).toBeUndefined();
  expect(withBuilderSection(charonConfig, { relays: [] })).toEqual(charonConfig);
});

test("a signed or seeded proposer config is left to the cluster, and one from before Charon rc4 is told apart", () => {
  expect(clusterManagedBy(["run"], charonConfig)).toBeNull();
  expect(clusterManagedBy(["run"], { ...charonConfig, revision: 2 })).toBe("signed");
  expect(clusterManagedBy(["run", "--proposer-config-seed-file=/opt/charon/seed.json"], null)).toBe("seed-file");
  expect(clusterManagedBy(["run"], null)).toBeNull();
  expect(isLegacyProposerConfig({ ...charonConfig, version: 1 })).toBe(true);
  expect(isLegacyProposerConfig(charonConfig)).toBe(false);
  expect(isLegacyProposerConfig(null)).toBe(false);
});

test("each validator client of a cluster gets its proposer settings rendered as Obol's node setup does", () => {
  const config = withBuilderSection(charonConfig, cluster);

  const lodestar = dvtConfiguration("LodestarValidatorService", config, { network: "sepolia" });
  expect(lodestar.flags).toEqual([
    "--proposerSettingsFile=/opt/app/validator/proposer-settings.yml",
    "--allowDangerousTrustedPayments",
    "--distributed",
    "--payloadLocal=true",
  ]);
  expect(JSON.parse(lodestar.files[0].content)).toEqual({
    proposer_config: { [KEY]: { fee_recipient: "0x2222222222222222222222222222222222222222", builder: { gas_limit: "200000000" } } },
    default_config: {
      fee_recipient: "0x1111111111111111111111111111111111111111",
      builder: {
        gas_limit: "200000000",
        min_bid: "10000000",
        boost_factor: "90",
        max_execution_payment: "50000000",
        builders: config.default_config.builder.builders,
      },
    },
  });

  const prysm = dvtConfiguration("PrysmValidatorService", config, { network: "sepolia", builderApi: true });
  expect(prysm.flags).toEqual(["--proposer-settings-file=/opt/app/data/db/proposer-settings.json", "--distributed"]);
  expect(JSON.parse(prysm.files[0].content).default_config.builder).toEqual({
    enabled: true,
    gas_limit: "200000000",
    ...config.default_config.builder,
  });

  const teku = dvtConfiguration("TekuValidatorService", config, { network: "sepolia" });
  expect(teku.flags).toContain("--validators-proposer-config=/opt/app/data/proposer-config.json");
  expect(teku.flags).toContain("--Xbuilder-urls=https://hoodi.titanrelay.xyz,https://relay-hoodi.ultrasound.money");
  expect(teku.flags).toContain("--Xobol-dvt-integration-enabled=true");

  // Nimbus takes the first builder only
  const nimbus = dvtConfiguration("NimbusValidatorService", config, { network: "sepolia", version: "multiarch-v26.10.1" });
  expect(nimbus.flags).toContain("--payload-builder-url=https://hoodi.titanrelay.xyz");
  expect(nimbus.flags).toContain("--suggested-gas-limit=200000000");
  expect(nimbus.keySettings).toEqual([{ pubkey: KEY, feeRecipient: "0x2222222222222222222222222222222222222222", gasLimit: "200000000" }]);

  const lighthouse = dvtConfiguration("LighthouseValidatorService", config, { network: "sepolia" });
  expect(lighthouse.flags).toEqual([
    "--suggested-fee-recipient=0x1111111111111111111111111111111111111111",
    "--gas-limit=200000000",
    "--distributed",
  ]);
  expect(lighthouse.lighthouseFile).toMatchObject({ min_bid: 10000000, builder_boost_factor: 90 });

  // without builders only fee recipients and gas limits are set
  expect(
    dvtConfiguration("TekuValidatorService", charonConfig, { network: "sepolia" }).flags.some((f) => f.startsWith("--Xbuilder-urls="))
  ).toBe(false);
});

test("Charon's default boost needs no flag, as the file holds 100 without it", () => {
  expect(charonBuilderFlags({ ...cluster, boostFactor: 100 })).not.toContain("--proposer-config-builder-boost-factor=100");
  expect(builderSection({ ...cluster, boostFactor: null }).builder_boost_factor).toBe("100");
});

// what Stereum renders when a validator client starts (manage-service, Python) and what the dialog previews (JS)
describe("the start-time rendering on the server matches the dialog's preview", () => {
  const script = path.resolve(__dirname, "../../../../../controls/roles/manage-service/library/obol_vc_config.py");
  const config = withBuilderSection(charonConfig, cluster);
  const clients = {
    LodestarValidatorService: ["/opt/app/validator"],
    PrysmValidatorService: ["/opt/app/data/db"],
    TekuValidatorService: ["/opt/app/data"],
    NimbusValidatorService: ["/opt/app/data", "/opt/app/validators"],
    LighthouseValidatorService: ["/opt/app/validator"],
  };
  test.each(Object.entries(clients))("%s", (service, dirs) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "obol-"));
    const volumes = dirs.map((d) => {
      fs.mkdirSync(root + d, { recursive: true });
      return `${root}${d}:${d}`;
    });
    if (service === "LighthouseValidatorService") {
      fs.mkdirSync(`${root}/opt/app/validator/validators`, { recursive: true });
      fs.writeFileSync(
        `${root}/opt/app/validator/validators/validator_definitions.yml`,
        `- enabled: true\n  voting_public_key: ${KEY}\n  type: local_keystore\n`
      );
    }
    if (service === "NimbusValidatorService") fs.mkdirSync(`${root}/opt/app/validators/${KEY}`, { recursive: true });
    const configPath = path.join(root, "proposer-config.json");
    fs.writeFileSync(configPath, JSON.stringify(config));
    const input = JSON.stringify({
      service,
      network: "sepolia",
      image: "client:multiarch-v26.10.1",
      command: ["start"],
      volumes,
      proposer_config_path: configPath,
      builder_api: true,
    });
    const out = JSON.parse(execFileSync("python3", [script], { input }).toString());

    const preview = dvtConfiguration(service, config, { network: "sepolia", builderApi: true, version: "multiarch-v26.10.1" });
    expect(out.command).toEqual(["start", ...(service === "NimbusValidatorService" ? ["--payload-builder"] : []), ...preview.flags]);
    for (const f of preview.files) expect(JSON.parse(fs.readFileSync(`${root}${f.dir}/${f.name}`, "utf8"))).toEqual(JSON.parse(f.content));
    if (preview.lighthouseFile) {
      expect(YAML.parse(fs.readFileSync(`${root}/opt/app/validator/validators/builder_definitions.yml`, "utf8"))).toEqual(
        preview.lighthouseFile
      );
      expect(fs.readFileSync(`${root}/opt/app/validator/validators/validator_definitions.yml`, "utf8")).toContain(
        `  voting_public_key: ${KEY}\n  type: local_keystore\n  suggested_fee_recipient: "0x2222222222222222222222222222222222222222"\n  gas_limit: 200000000`
      );
    }
    if (service === "NimbusValidatorService")
      expect(fs.readFileSync(`${root}/opt/app/validators/${KEY}/suggested_fee_recipient.hex`, "utf8").trim()).toBe(
        "0x2222222222222222222222222222222222222222"
      );
    // a second start changes nothing
    const again = JSON.parse(
      execFileSync("python3", [script], { input: JSON.stringify({ ...JSON.parse(input), command: out.command }) }).toString()
    );
    expect(again.changed).toBe(false);
    fs.rmSync(root, { recursive: true, force: true });
  });
});

test("Teku 26.11.0 gets --builder-* on start, the same as the dialog, and loses old --Xbuilder-* flags", () => {
  const script = path.resolve(__dirname, "../../../../../controls/roles/manage-service/library/obol_vc_config.py");
  const config = withBuilderSection(charonConfig, cluster);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "obol-"));
  fs.mkdirSync(root + "/opt/app/data", { recursive: true });
  const configPath = path.join(root, "proposer-config.json");
  fs.writeFileSync(configPath, JSON.stringify(config));
  for (const version of ["26.10.3", "26.11.0"]) {
    const input = JSON.stringify({
      service: "TekuValidatorService",
      network: "sepolia",
      image: `consensys/teku:${version}`,
      command: ["validator-client", "--Xbuilder-urls=https://old.example", "--Xbuilder-boost-factor=100"],
      volumes: [`${root}/opt/app/data:/opt/app/data`],
      proposer_config_path: configPath,
      builder_api: true,
    });
    const out = JSON.parse(execFileSync("python3", [script], { input }).toString());
    const preview = dvtConfiguration("TekuValidatorService", config, { network: "sepolia", builderApi: true, version });
    expect(out.command).toEqual(["validator-client", ...preview.flags]);
    expect(out.command.some((f) => f.startsWith(version === "26.11.0" ? "--Xbuilder-" : "--builder-"))).toBe(false);
    expect(out.command).toContain("--Xobol-dvt-integration-enabled=true");
  }
  fs.rmSync(root, { recursive: true, force: true });
});

test("without a scheduled fork a cluster's validator clients get no builders, only Charon's proposer settings", () => {
  const script = path.resolve(__dirname, "../../../../../controls/roles/manage-service/library/obol_vc_config.py");
  const config = withBuilderSection(charonConfig, cluster);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "obol-"));
  for (const d of ["/opt/app/data/db", "/opt/app/validator/validators"]) fs.mkdirSync(root + d, { recursive: true });
  const configPath = path.join(root, "proposer-config.json");
  fs.writeFileSync(configPath, JSON.stringify(config));
  const run = (service, command, volumes, network = "mainnet") =>
    JSON.parse(
      execFileSync("python3", [script], {
        input: JSON.stringify({
          service,
          network,
          image: "client:26.11.0",
          command,
          volumes,
          proposer_config_path: configPath,
          builder_api: true,
        }),
      }).toString()
    ).command;

  // a Teku that got relay flags before is left with none (mainnet's fork is unscheduled)
  const teku = run(
    "TekuValidatorService",
    ["validator-client", "--Xbuilder-urls=https://old.example", "--Xbuilder-boost-factor=100"],
    [`${root}/opt/app/data:/opt/app/data`]
  );
  expect(teku.some((f) => /builder-/.test(f))).toBe(false);
  expect(teku).toContain("--Xobol-dvt-integration-enabled=true");
  expect(teku).toEqual([
    "validator-client",
    ...dvtConfiguration("TekuValidatorService", config, { network: "mainnet", version: "26.11.0" }).flags,
  ]);
  // an unknown network counts as unscheduled
  expect(run("TekuValidatorService", [], [`${root}/opt/app/data:/opt/app/data`], "").some((f) => /builder-/.test(f))).toBe(false);

  // Prysm keeps Charon's builder API, without the relays
  run("PrysmValidatorService", [], [`${root}/opt/app/data/db:/opt/app/data/db`]);
  expect(JSON.parse(fs.readFileSync(`${root}/opt/app/data/db/proposer-settings.json`, "utf8")).default_config.builder).toEqual({
    enabled: true,
    gas_limit: "200000000",
  });
  // Lodestar's file has no builders and it gets no trusted payments
  const lodestar = run("LodestarValidatorService", [], [`${root}/opt/app/validator:/opt/app/validator`]);
  expect(lodestar).not.toContain("--allowDangerousTrustedPayments");
  expect(JSON.parse(fs.readFileSync(`${root}/opt/app/validator/proposer-settings.yml`, "utf8")).default_config.builder).toEqual({
    gas_limit: "200000000",
  });
  // Lighthouse's builder file loses Stereum's builders
  fs.writeFileSync(
    `${root}/opt/app/validator/validators/builder_definitions.yml`,
    "min_bid: 0\nbuilders:\n  - enabled: true\n    url: https://old.example\n"
  );
  run("LighthouseValidatorService", [], [`${root}/opt/app/validator:/opt/app/validator`]);
  expect(fs.readFileSync(`${root}/opt/app/validator/validators/builder_definitions.yml`, "utf8")).toContain("builders: []");
  expect(dvtConfiguration("LighthouseValidatorService", config, { network: "mainnet" }).lighthouseFile).toBeNull();
  // Nimbus gets no builder URL
  expect(run("NimbusValidatorService", [], []).some((f) => f.startsWith("--payload-builder"))).toBe(false);
  fs.rmSync(root, { recursive: true, force: true });
});

test("the start-time renderer knows the same fork schedule and validator client releases as the launcher", () => {
  const library = path.resolve(__dirname, "../../../../../controls/roles/manage-service/library");
  const tables = JSON.parse(
    execFileSync("python3", ["-c", "import json, obol_vc_config as m; print(json.dumps([m.GLOAS_FORKS, m.GLOAS_MIN_VERSIONS]))"], {
      cwd: library,
    }).toString()
  );
  expect(tables[0]).toEqual(
    Object.fromEntries(Object.entries(GLOAS_FORKS).map(([n, f]) => [n, { genesis_time: f.genesisTime, epoch: f.epoch }]))
  );
  const clients = [
    "LighthouseValidatorService",
    "PrysmValidatorService",
    "TekuValidatorService",
    "NimbusValidatorService",
    "LodestarValidatorService",
  ];
  expect(tables[1]).toEqual(
    Object.fromEntries(
      Object.entries(GLOAS_MIN_VERSIONS).map(([n, v]) => [n, Object.fromEntries(clients.filter((c) => c in v).map((c) => [c, v[c]]))])
    )
  );
});

test("on start Lighthouse's definitions get the per-key settings in place, without touching the rest of the file", () => {
  const script = path.resolve(__dirname, "../../../../../controls/roles/manage-service/library/obol_vc_config.py");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "obol-"));
  const validators = `${root}/opt/app/validator/validators`;
  fs.mkdirSync(validators, { recursive: true });
  const OTHER = "0xa1" + "0".repeat(94);
  fs.writeFileSync(
    `${validators}/validator_definitions.yml`,
    [
      "- enabled: true",
      `  voting_public_key: ${KEY}`,
      "  suggested_fee_recipient: 0x9999999999999999999999999999999999999999",
      "  gas_limit: 60000000",
      "  voting_keystore_password: secret",
      "- enabled: true",
      `  voting_public_key: ${OTHER}`,
      "  type: local_keystore",
      "",
    ].join("\n")
  );
  fs.writeFileSync(`${validators}/builder_definitions.yml`, 'min_bid: 0\nbuilders: []\nvalidator_configs:\n  "0xabc":\n    builders: []\n');
  const configPath = path.join(root, "proposer-config.json");
  fs.writeFileSync(configPath, JSON.stringify(withBuilderSection(charonConfig, cluster)));
  const input = {
    service: "LighthouseValidatorService",
    command: [],
    volumes: [`${root}/opt/app/validator:/opt/app/validator`],
    proposer_config_path: configPath,
  };
  execFileSync("python3", [script], { input: JSON.stringify(input) });

  const definitions = fs.readFileSync(`${validators}/validator_definitions.yml`, "utf8");
  // the unquoted key stays exactly as Lighthouse wrote it, and the values are replaced where they were
  expect(definitions).toContain(
    `  voting_public_key: ${KEY}\n  suggested_fee_recipient: "0x2222222222222222222222222222222222222222"\n  gas_limit: 200000000\n  voting_keystore_password: secret\n`
  );
  expect(definitions).toContain(`  voting_public_key: ${OTHER}\n  type: local_keystore\n`);
  expect(definitions.match(/gas_limit/g)).toHaveLength(1);
  // Lighthouse's own per-key builder settings stay in its builder file
  expect(fs.readFileSync(`${validators}/builder_definitions.yml`, "utf8")).toContain('validator_configs:\n  "0xabc":\n    builders: []');
  fs.rmSync(root, { recursive: true, force: true });
});

test("a remote Charon is told by its version answer, and a pasted copy is checked for what the validator client signs", () => {
  expect(charonVersionOf("obolnetwork/charon/v2.0.0-rc2-1a2b3c4/amd64-linux")).toBe("v2.0.0-rc2");
  expect(charonVersionOf("obolnetwork/charon/v1.11.1-abc/arm64-linux")).toBe("v1.11.1");
  expect(charonVersionOf("Lighthouse/v8.3.0-abc/x86_64-linux")).toBeNull();

  const copy = remoteProposerConfigCopy(withBuilderSection(charonConfig, cluster), false);
  const { config, error } = parseRemoteProposerConfig(copy);
  expect(error).toBeNull();
  expect(config.builder_api).toBe(false);
  expect(remoteBuilderApi(config)).toBe(false);
  // a copy from elsewhere, without the flag: the builder API is on when it has builders
  expect(remoteBuilderApi(withBuilderSection(charonConfig, cluster))).toBe(true);
  expect(remoteBuilderApi(charonConfig)).toBe(false);

  expect(parseRemoteProposerConfig("{").error).toBe("not JSON");
  expect(parseRemoteProposerConfig(JSON.stringify({ default_config: { fee_recipient: "0x12" } })).error).toMatch(/fee_recipient/);
  expect(
    parseRemoteProposerConfig(JSON.stringify({ ...charonConfig, proposer_config: { "0xabc": { fee_recipient: "0x1" } } })).error
  ).toMatch(/invalid key/);
});

test("rendered from a remote copy, the builder API comes from the copy", () => {
  const script = path.resolve(__dirname, "../../../../../controls/roles/manage-service/library/obol_vc_config.py");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "obol-"));
  fs.mkdirSync(`${root}/opt/app/data/db`, { recursive: true });
  const configPath = path.join(root, "proposer-config.json");
  const run = (config) => {
    fs.writeFileSync(configPath, JSON.stringify(config));
    const input = {
      service: "PrysmValidatorService",
      command: [],
      volumes: [`${root}/opt/app/data/db:/opt/app/data/db`],
      proposer_config_path: configPath,
    };
    execFileSync("python3", [script], { input: JSON.stringify(input) });
    return JSON.parse(fs.readFileSync(`${root}/opt/app/data/db/proposer-settings.json`, "utf8")).default_config.builder.enabled;
  };
  expect(run({ ...withBuilderSection(charonConfig, cluster), builder_api: false })).toBe(false);
  expect(run(withBuilderSection(charonConfig, cluster))).toBe(true);
  expect(run(charonConfig)).toBe(false);
  fs.rmSync(root, { recursive: true, force: true });
});

test("the beacon node URLs of a validator client set up by hand come from its command", () => {
  expect(beaconUrlsOf("LodestarValidatorService", ["validator", "--beaconNodes=http://10.12.7.1:3600/,http://b:3600"])).toEqual([
    "http://10.12.7.1:3600",
    "http://b:3600",
  ]);
  expect(beaconUrlsOf("NimbusValidatorService", ["--beacon-node=http://a:3600", "--beacon-node=http://b:3600"])).toEqual([
    "http://a:3600",
    "http://b:3600",
  ]);
  expect(beaconUrlsOf("TekuValidatorService", ["--beacon-node-api-endpoints=https://a:3600"])).toEqual(["https://a:3600"]);
  // Prysm's RPC provider has no scheme, its REST one does
  expect(beaconUrlsOf("PrysmValidatorService", ["--beacon-rpc-provider=a:4000", "--beacon-rest-api-provider=http://a:3600"])).toEqual([
    "http://a:3600",
  ]);
  expect(beaconUrlsOf("LighthouseValidatorService", ["--beacon-nodes=http://a:3600;rm -rf /"])).toEqual([]);
});

test("an older Nimbus behind Charon gets no minimum bid or max payment flags, which it doesn't know", () => {
  const script = path.resolve(__dirname, "../../../../../controls/roles/manage-service/library/obol_vc_config.py");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "obol-"));
  const configPath = path.join(root, "proposer-config.json");
  fs.writeFileSync(configPath, JSON.stringify(withBuilderSection(charonConfig, cluster)));
  const render = (image) =>
    JSON.parse(
      execFileSync("python3", [script], {
        input: JSON.stringify({
          service: "NimbusValidatorService",
          network: "sepolia",
          image,
          command: [],
          volumes: [],
          proposer_config_path: configPath,
        }),
      }).toString()
    ).command;
  const old = render("statusim/nimbus-validator-client:multiarch-v26.10.0");
  expect(old).toContain("--payload-builder-url=https://hoodi.titanrelay.xyz");
  expect(old.some((f) => /^--builder-(min-bid|max-execution-payment)=/.test(f))).toBe(false);
  // the same as the dialog's preview for that version
  const preview = dvtConfiguration("NimbusValidatorService", withBuilderSection(charonConfig, cluster), {
    network: "sepolia",
    version: "multiarch-v26.10.0",
  });
  expect(old).toEqual(["--payload-builder", ...preview.flags]);
  expect(render("statusim/nimbus-validator-client:multiarch-v26.10.1")).toContain("--builder-min-bid=10000000");
  fs.rmSync(root, { recursive: true, force: true });
});

test("Nimbus from 26.10.2 behind Charon gets all of Charon's builders, the same as the dialog's preview", () => {
  const script = path.resolve(__dirname, "../../../../../controls/roles/manage-service/library/obol_vc_config.py");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "obol-"));
  const configPath = path.join(root, "proposer-config.json");
  const config = withBuilderSection(charonConfig, cluster);
  fs.writeFileSync(configPath, JSON.stringify(config));
  const render = (version) =>
    JSON.parse(
      execFileSync("python3", [script], {
        input: JSON.stringify({
          service: "NimbusValidatorService",
          network: "sepolia",
          image: `statusim/nimbus-validator-client:${version}`,
          command: [],
          volumes: [],
          proposer_config_path: configPath,
        }),
      }).toString()
    ).command;
  for (const version of ["multiarch-v26.10.2", "multiarch-v26.10.1"]) {
    const preview = dvtConfiguration("NimbusValidatorService", config, { network: "sepolia", version });
    expect(render(version)).toEqual(["--payload-builder", ...preview.flags]);
  }
  expect(render("multiarch-v26.10.2").filter((f) => f.startsWith("--payload-builder-url="))).toEqual([
    "--payload-builder-url=https://hoodi.titanrelay.xyz",
    "--payload-builder-url=https://relay-hoodi.ultrasound.money",
  ]);
  expect(render("multiarch-v26.10.1").filter((f) => f.startsWith("--payload-builder-url="))).toHaveLength(1);
  fs.rmSync(root, { recursive: true, force: true });
});
