import YAML from "yaml";
import { BuilderSettings } from "../../BuilderSettings";
import { gloasForkTime, GLOAS_MIN_VERSIONS } from "@/share/gloasFork";

const SETUP = "setup-1";
const service = (id, name, version, command, extra = {}) => ({
  id,
  service: name,
  imageVersion: version,
  command,
  volumes: [],
  dependencies: { consensusClients: [{ id: "bn" }], executionClients: [], mevboost: [], otherServices: [] },
  ...extra,
});

function setup({ lodestarVersion = "v2.0.0", running = ["lodestar"], beaconMev = [] } = {}) {
  const services = [
    { id: "bn", service: "LighthouseBeaconService", dependencies: { mevboost: beaconMev, consensusClients: [] } },
    service("lodestar", "LodestarValidatorService", lodestarVersion, ["--network=hoodi", "--builder"]),
    service("teku", "TekuValidatorService", "26.11.0", ["--network=hoodi"]),
    service("prysm", "PrysmValidatorService", "v7.2.1", ["--hoodi"]),
    service("dvt", "LodestarValidatorService", "v2.0.0", ["--builder.selection=builderalways"], {
      dependencies: { consensusClients: [{ id: "charon" }], executionClients: [], mevboost: [], otherServices: [] },
    }),
    {
      id: "charon",
      service: "CharonService",
      imageVersion: "v1.11.1",
      command: ["run", "--builder-api"],
      volumes: [{ servicePath: "/opt/charon", destinationPath: "/opt/stereum/charon-charon" }],
      dependencies: { mevboost: [], consensusClients: [] },
    },
  ];
  let multisetup = { [SETUP]: { name: "ethSetup1", network: "hoodi", services: services.map((s) => s.id) } };
  const subtasks = [];
  const serviceManager = {
    nodeConnection: {
      sshService: { exec: jest.fn(() => Promise.resolve({ rc: 0, stdout: "", stderr: "" })) },
      listServices: jest.fn(() => Promise.resolve(running.map((id) => ({ Names: `stereum-${id}` })))),
      taskManager: {
        otherTasksHandler: jest.fn((ref, name, ok, data) => name && typeof ok === "boolean" && subtasks.push({ name, ok, data })),
      },
    },
    configManager: {
      readMultiSetup: jest.fn(() => Promise.resolve(YAML.stringify(multisetup))),
      writeMultiSetup: jest.fn((obj) => Promise.resolve((multisetup = obj))),
    },
    readServiceConfigurations: jest.fn(() => Promise.resolve(services)),
    writeServiceConfigurationKeepingAutoupdate: jest.fn(() => Promise.resolve()),
    manageServiceState: jest.fn(() => Promise.resolve()),
  };
  return { bs: new BuilderSettings(serviceManager), serviceManager, services, subtasks, multisetup: () => multisetup };
}

const titan = {
  relays: [{ name: "Titan", url: "https://0xaa@hoodi.titanrelay.xyz" }],
  minBid: "0",
  maxExecutionPayment: "0",
  boostFactor: null,
};
const builders = { clients: Object.fromEntries(["lodestar", "teku", "prysm", "dvt"].map((id) => [id, titan])) };

// one day before the Hoodi fork, with a Prysm release for it
const prysmMinimum = GLOAS_MIN_VERSIONS.hoodi.PrysmValidatorService;
beforeAll(() => {
  jest.useFakeTimers().setSystemTime((gloasForkTime("hoodi") - 86400) * 1000);
  GLOAS_MIN_VERSIONS.hoodi.PrysmValidatorService = "7.2.1";
});
afterAll(() => {
  jest.useRealTimers();
  GLOAS_MIN_VERSIONS.hoodi.PrysmValidatorService = prysmMinimum;
});

test("saving writes the setup's settings and the flags of the clients that can take them, and restarts the running ones", async () => {
  const { bs, serviceManager, services, subtasks, multisetup } = setup();

  const result = await bs.setBuilderSettings({ setupId: SETUP, builders });

  expect(result.code).toBe(0);
  expect(multisetup()[SETUP].builders.clients.lodestar.relays).toEqual([
    { name: "Titan", url: "https://hoodi.titanrelay.xyz", authData: "" },
  ]);
  expect(services[1].command).toEqual(["--network=hoodi", "--builder", "--builder.urls=https://hoodi.titanrelay.xyz"]);
  expect(serviceManager.writeServiceConfigurationKeepingAutoupdate).toHaveBeenCalledTimes(1);
  expect(serviceManager.manageServiceState).toHaveBeenCalledWith("lodestar", "restarted");
  // Teku has no Hoodi release yet, Prysm waits for the fork without MEV-Boost, the DVT client waits for Charon 2.0
  expect(services[2].command).toEqual(["--network=hoodi"]);
  expect(services[3].command).toEqual(["--hoodi"]);
  expect(services[4].command).toEqual(["--builder.selection=builderalways"]);
  expect(result.results).toEqual(
    expect.arrayContaining([
      { id: "teku", applied: false, reason: "update" },
      { id: "prysm", applied: false, reason: "after-fork" },
      { id: "dvt", applied: false, reason: "dvt-update" },
    ])
  );
  expect(subtasks.map((s) => s.name)).toEqual(
    expect.arrayContaining([
      "Saved settings",
      "Charon: update",
      "Lodestar: flags",
      "Lodestar: restarted",
      "Teku: update",
      "Prysm: after-fork",
      "Result",
    ])
  );
  expect(subtasks.every((s) => s.name.length <= 28)).toBe(true);
});

test("settings the clients already run with are not written again", async () => {
  const { bs, serviceManager } = setup();
  await bs.setBuilderSettings({ setupId: SETUP, builders });
  serviceManager.writeServiceConfigurationKeepingAutoupdate.mockClear();
  serviceManager.manageServiceState.mockClear();

  await bs.setBuilderSettings({ setupId: SETUP, builders });

  expect(serviceManager.writeServiceConfigurationKeepingAutoupdate).not.toHaveBeenCalled();
  expect(serviceManager.manageServiceState).not.toHaveBeenCalled();
});

test("a stopped client gets its flags but stays stopped, and Prysm takes them early while its beacon node has MEV-Boost", async () => {
  const { bs, serviceManager, services } = setup({ running: [], beaconMev: [{ id: "mev" }] });

  await bs.setBuilderSettings({ setupId: SETUP, builders });

  expect(services[1].command).toContain("--builder.urls=https://hoodi.titanrelay.xyz");
  expect(services[3].command).toContain("--builder-urls=https://hoodi.titanrelay.xyz");
  expect(serviceManager.manageServiceState).not.toHaveBeenCalled();
});

test("bad settings are refused before anything is written", async () => {
  const { bs, serviceManager } = setup();
  const result = await bs.setBuilderSettings({ setupId: SETUP, builders: { clients: { lodestar: { ...titan, minBid: "abc" } } } });
  expect(result).toEqual({ code: 1, info: "invalid minimum bid" });
  expect(serviceManager.configManager.writeMultiSetup).not.toHaveBeenCalled();
});

test("the dialog gets the setup's relays from MEV-Boost and what each client would get", async () => {
  const { bs, services } = setup();
  services.push({
    id: "mev",
    service: "FlashbotsMevBoostService",
    entrypoint: ["/app/mev-boost", "-relays", "https://0xaa@hoodi.titanrelay.xyz,https://0xbb@relay.example"],
  });
  bs.serviceManager.configManager.readMultiSetup = jest.fn(() =>
    Promise.resolve(YAML.stringify({ [SETUP]: { name: "ethSetup1", network: "hoodi", services: services.map((s) => s.id) } }))
  );

  const [entry] = await bs.getBuilderSettings();

  expect(entry).toMatchObject({ setupId: SETUP, network: "hoodi", saved: false, mevBoost: "mev" });
  expect(entry.mevBoostRelays).toEqual(["https://0xaa@hoodi.titanrelay.xyz", "https://0xbb@relay.example"]);
  expect(entry.clients.map((c) => [c.id, c.support.reason])).toEqual([
    ["lodestar", null],
    ["teku", "update"],
    ["prysm", "after-fork"],
    ["dvt", "dvt-update"],
  ]);
});

test("each client gets its own settings, and a client no longer in the setup is dropped", async () => {
  const { bs, services, multisetup } = setup({ beaconMev: [{ id: "mev" }] });

  await bs.setBuilderSettings({
    setupId: SETUP,
    builders: { clients: { lodestar: titan, prysm: { ...titan, relays: [] }, gone: titan } },
  });

  expect(services[1].command).toContain("--builder.urls=https://hoodi.titanrelay.xyz");
  expect(services[3].command.some((c) => c.startsWith("--builder-urls"))).toBe(false);
  expect(Object.keys(multisetup()[SETUP].builders.clients)).toEqual(["lodestar", "prysm"]);
});

test("a setup saved with a setup default is read as settings per client", async () => {
  const { bs, services } = setup();
  bs.serviceManager.configManager.readMultiSetup = jest.fn(() =>
    Promise.resolve(
      YAML.stringify({
        [SETUP]: {
          name: "ethSetup1",
          network: "hoodi",
          services: services.map((s) => s.id),
          builders: {
            ...titan,
            relays: [{ name: "Titan", url: "https://hoodi.titanrelay.xyz", authData: "" }],
            clients: { teku: { own: true, relays: [] } },
          },
        },
      })
    )
  );

  const [entry] = await bs.getBuilderSettings();

  expect(entry.saved).toBe(true);
  expect(entry.builders.clients.lodestar.relays).toHaveLength(1);
  expect(entry.builders.clients.teku.relays).toEqual([]);
});

test("without restart the flags are written and the running clients keep running until their next restart", async () => {
  const { bs, serviceManager, services, subtasks } = setup();

  const result = await bs.setBuilderSettings({ setupId: SETUP, builders, restart: false });

  expect(services[1].command).toContain("--builder.urls=https://hoodi.titanrelay.xyz");
  expect(serviceManager.manageServiceState).not.toHaveBeenCalled();
  expect(result.results).toEqual(expect.arrayContaining([{ id: "lodestar", applied: true, changed: true, restarted: false }]));
  expect(subtasks.map((s) => s.name)).toContain("Lodestar: not restarted");
});

test("the ePBS check asks every builder once from the server and reports each answer", async () => {
  const { bs, serviceManager, subtasks } = setup();
  // the bid route's answer, then the control route's
  const answers = {
    "hoodi.titanrelay.xyz": "missing field `message`\n400\n--- control\n\n404",
    "relay-hoodi.ultrasound.money": "\n404\n--- control\n\n404",
    "down.example": "\n000\n--- control\n\n000",
    // rejects every route alike
    "catchall.example": "bad request\n400\n--- control\nbad request\n400",
    // rejects unknown routes too, but differently
    "relay-filtered-hoodi.ultrasound.money": "malformed body\n400\n--- control\nHeader of type `x-auth-token` was missing\n400",
  };
  serviceManager.nodeConnection.sshService.exec.mockImplementation((cmd) => {
    const host = Object.keys(answers).find((h) => cmd.includes(h));
    return Promise.resolve({ rc: 0, stdout: answers[host], stderr: "" });
  });

  const result = await bs.probeBuilders({
    urls: [
      "https://0xaa@hoodi.titanrelay.xyz",
      "https://hoodi.titanrelay.xyz/",
      "https://relay-hoodi.ultrasound.money",
      "https://down.example",
      "https://catchall.example",
      "https://relay-filtered-hoodi.ultrasound.money",
      "not a url",
    ],
  });

  expect(result).toEqual([
    { url: "https://hoodi.titanrelay.xyz", status: 400, result: "ready" },
    { url: "https://relay-hoodi.ultrasound.money", status: 404, result: "no" },
    { url: "https://down.example", status: 0, result: "unreachable" },
    { url: "https://catchall.example", status: 400, result: "no" },
    { url: "https://relay-filtered-hoodi.ultrasound.money", status: 400, result: "ready" },
  ]);
  expect(serviceManager.nodeConnection.sshService.exec).toHaveBeenCalledTimes(5);
  const command = serviceManager.nodeConnection.sshService.exec.mock.calls[0][0];
  expect(command).toContain(
    `-X POST -H 'Content-Type: application/json' -H 'Eth-Consensus-Version: gloas' -H "Date-Milliseconds: $(date +%s%3N)" -H 'X-Timeout-Ms: 1000'`
  );
  expect(command).toContain('"https://hoodi.titanrelay.xyz/eth/v1/builder/stereum_unknown_route"');
  expect(subtasks.map((s) => [s.name, s.ok])).toEqual([
    ["hoodi.titanrelay.xyz", true],
    ["relay-hoodi.ultrasound.money", true],
    ["down.example", false],
    ["catchall.example", true],
    ["relay-filtered-hoodi.ultrasound.money", true],
    ["Result", true],
  ]);
  expect(subtasks[0].data).toContain(
    "HTTP 400: ready\nmissing field `message`\nPOST https://hoodi.titanrelay.xyz/eth/v1/builder/stereum_unknown_route\nHTTP 404"
  );
  expect(subtasks[5].data).toBe("2 of 5 answer ePBS");
});

test("a cluster's builders go to Charon and its proposer config, and its validator client restarts to render them", async () => {
  const { bs, serviceManager, services, subtasks } = setup({ running: ["lodestar", "charon", "dvt"] });
  const charon = services.find((s) => s.id === "charon");
  charon.imageVersion = "v2.0.0-rc5";
  const dvt = services.find((s) => s.id === "dvt");
  const configPath = "/opt/stereum/charon-charon/.charon/vc-config/proposer-config.json";
  const files = {
    [configPath]: JSON.stringify({
      version: "v1.0.0",
      lock_hash: "0xabcd",
      revision: 0,
      revision_hash: "0x1234",
      proposer_config: {},
      default_config: { fee_recipient: "0x1111111111111111111111111111111111111111", gas_limit: "200000000" },
    }),
  };
  // the file's change time and when the validator client started, in seconds
  const times = { mtime: 1000, started: 900 };
  serviceManager.nodeConnection.sshService.exec.mockImplementation((cmd) => {
    // paths and contents come double-quoted with ", $, ` and \\ escaped
    const unescape = (text) => text.replace(/\\(["$`\\])/g, "$1");
    if (cmd.startsWith("stat -c %Y"))
      return Promise.resolve({ rc: 0, stdout: `${times.mtime}\ntrue ${new Date(times.started * 1000).toISOString()}\n`, stderr: "" });
    const read = cmd.match(/^cat "([^"]+)"/);
    if (read) return Promise.resolve({ rc: 0, stdout: files[read[1]] ?? "", stderr: "" });
    const write = cmd.match(/echo "((?:[^"\\]|\\.)*)" > "([^"]+)\.tmp" && /);
    if (write) {
      files[write[2]] = unescape(write[1]);
      times.mtime = 2000;
    }
    return Promise.resolve({ rc: 0, stdout: "", stderr: "" });
  });
  const cluster = {
    relays: [{ name: "Titan", url: "https://hoodi.titanrelay.xyz" }],
    minBid: "0.01",
    maxExecutionPayment: "0",
    boostFactor: null,
  };

  const result = await bs.setBuilderSettings({ setupId: SETUP, builders: { clients: { ...builders.clients, charon: cluster } } });

  expect(result.code).toBe(0);
  expect(charon.command).toEqual([
    "run",
    "--builder-api",
    "--proposer-config-builder-urls=https://hoodi.titanrelay.xyz",
    "--proposer-config-builder-min-bid=10000000",
  ]);
  // the edit voids the revision hash, which Charon only checks when present
  expect(JSON.parse(files[configPath]).revision_hash).toBeUndefined();
  expect(JSON.parse(files[configPath]).default_config.builder).toEqual({
    min_bid: "10000000",
    builder_boost_factor: "100",
    max_execution_payment: "0",
    builders: [{ url: "https://hoodi.titanrelay.xyz" }],
  });
  // the validator client is left to manage-service, which renders the file into its settings on start
  expect(dvt.command).toEqual(["--builder.selection=builderalways"]);
  expect(serviceManager.manageServiceState).toHaveBeenCalledWith("charon", "restarted");
  expect(serviceManager.manageServiceState).toHaveBeenCalledWith("dvt", "restarted");
  expect(subtasks.map((s) => s.name)).toEqual(expect.arrayContaining(["Charon: flags", "Charon: proposer config", "Lodestar: restarted"]));
  expect(subtasks.every((s) => s.name.length <= 28)).toBe(true);

  // after its restart it runs with the file, and the dialog shows what the file holds
  times.started = 3000;
  const [entry] = await bs.getBuilderSettings();
  expect(entry.clusters).toEqual([expect.objectContaining({ id: "charon", inSync: true, hasProposerConfig: true, vcs: ["dvt"] })]);
  expect(entry.clusters[0].current).toMatchObject({ minBid: "0.01", relays: [{ url: "https://hoodi.titanrelay.xyz" }] });
  expect(entry.clients.find((c) => c.id === "dvt")).toMatchObject({ support: { apply: true }, inSync: true });

  // a builder changed in the file outside the dialog: Charon's flags differ, and the validator client hasn't loaded it
  files[configPath] = JSON.stringify({
    ...JSON.parse(files[configPath]),
    default_config: {
      ...JSON.parse(files[configPath]).default_config,
      builder: { ...JSON.parse(files[configPath]).default_config.builder, min_bid: "0" },
    },
  });
  times.mtime = 4000;
  const [changed] = await bs.getBuilderSettings();
  expect(changed.clusters[0]).toMatchObject({ inSync: false, current: { minBid: "0" } });
  expect(changed.clients.find((c) => c.id === "dvt").inSync).toBe(false);
});

test("a cluster's validator client waits until Charon 2.0 wrote its proposer config", async () => {
  const { bs, services } = setup();
  services.find((s) => s.id === "charon").imageVersion = "v2.0.0-rc5";
  const [entry] = await bs.getBuilderSettings();
  expect(entry.clients.find((c) => c.id === "dvt").support.reason).toBe("dvt-pending");
  expect(entry.clusters[0]).toMatchObject({ support: { apply: true }, hasProposerConfig: false });
});

describe("a proposer config Stereum doesn't edit", () => {
  const configPath = "/opt/stereum/charon-charon/.charon/vc-config/proposer-config.json";
  const base = {
    version: "v1.0.0",
    lock_hash: "0xabcd",
    revision: 0,
    proposer_config: {},
    default_config: { fee_recipient: "0x1111111111111111111111111111111111111111", gas_limit: "200000000" },
  };
  const cluster = {
    relays: [{ name: "Titan", url: "https://hoodi.titanrelay.xyz" }],
    minBid: "0",
    maxExecutionPayment: "0",
    boostFactor: null,
  };

  function charonSetup(config, command = ["run", "--builder-api"]) {
    const env = setup({ running: ["lodestar", "charon", "dvt"] });
    const charon = env.services.find((s) => s.id === "charon");
    charon.imageVersion = "v2.0.0-rc6";
    charon.command = command;
    const files = { [configPath]: JSON.stringify(config) };
    const commands = [];
    env.serviceManager.nodeConnection.sshService.exec.mockImplementation((cmd) => {
      commands.push(cmd);
      const read = cmd.match(/^cat "([^"]+)"/);
      if (read) return Promise.resolve({ rc: 0, stdout: files[read[1]] ?? "", stderr: "" });
      const remove = cmd.match(/^rm -f "([^"]+)"$/);
      if (remove) delete files[remove[1]];
      return Promise.resolve({ rc: 0, stdout: "", stderr: "" });
    });
    return { ...env, charon, files, commands };
  }

  test("a signed revision keeps Charon's flags and file, and the dialog shows it read-only", async () => {
    const signed = { ...base, revision: 3, revision_hash: "0x1234", signatures: [{ operator: 0, signature: "0x01" }] };
    const { bs, charon, files, commands, subtasks, serviceManager } = charonSetup(signed);

    const [entry] = await bs.getBuilderSettings();
    expect(entry.clusters[0]).toMatchObject({ managed: "signed", revision: 3, inSync: null, legacy: false });

    const result = await bs.setBuilderSettings({ setupId: SETUP, builders: { clients: { ...builders.clients, charon: cluster } } });
    expect(result.code).toBe(0);
    expect(charon.command).toEqual(["run", "--builder-api"]);
    expect(JSON.parse(files[configPath])).toEqual(signed);
    expect(commands.some((c) => c.includes(" mv "))).toBe(false);
    expect(serviceManager.manageServiceState).not.toHaveBeenCalledWith("charon", "restarted");
    expect(subtasks.find((s) => s.name === "Charon: signed").data).toContain("revision 3");
    // its validator client still renders the signed file
    expect(serviceManager.manageServiceState).toHaveBeenCalledWith("dvt", "restarted");
  });

  test("with a seed file Charon gets no builder flags", async () => {
    const command = ["run", "--builder-api", "--proposer-config-seed-file=/opt/charon/seed.json"];
    const { bs, charon, subtasks } = charonSetup(base, command);
    const result = await bs.setBuilderSettings({ setupId: SETUP, builders: { clients: { ...builders.clients, charon: cluster } } });
    expect(result.code).toBe(0);
    expect(charon.command).toEqual(command);
    expect(subtasks.map((s) => s.name)).toContain("Charon: seed-file");
  });

  test("one from before Charon rc4 is removed, and Charon restarts to write it from the new flags", async () => {
    const legacy = { version: 1, proposer_config: {}, default_config: base.default_config };
    const { bs, charon, files, subtasks, serviceManager } = charonSetup(legacy, [
      "run",
      "--builder-api",
      "--builder-urls=https://old.example",
    ]);

    const [entry] = await bs.getBuilderSettings();
    expect(entry.clusters[0]).toMatchObject({ legacy: true, managed: null });

    const result = await bs.setBuilderSettings({ setupId: SETUP, builders: { clients: { ...builders.clients, charon: cluster } } });
    expect(result.code).toBe(0);
    expect(charon.command).toEqual(["run", "--builder-api", "--proposer-config-builder-urls=https://hoodi.titanrelay.xyz"]);
    expect(files[configPath]).toBeUndefined();
    expect(serviceManager.manageServiceState).toHaveBeenCalledWith("charon", "restarted");
    expect(subtasks.map((s) => s.name)).toEqual(expect.arrayContaining(["Charon: old proposer config", "Charon: restarted"]));
    expect(subtasks.every((s) => s.name.length <= 28)).toBe(true);
    // its validator client waits for the new file
    expect(serviceManager.manageServiceState).not.toHaveBeenCalledWith("dvt", "restarted");
  });
});

test("a validator client behind Charon on another server signs with a pasted copy of Charon's proposer config", async () => {
  const { bs, serviceManager, services, subtasks, multisetup } = setup({ running: ["lodestar", "remote-vc", "url-vc"] });
  multisetup()[SETUP].services.push("ext", "remote-vc", "url-vc", "ext2", "plain-vc");
  const vcVolume = (dir) => [{ servicePath: "/opt/app/validator", destinationPath: `/opt/stereum/${dir}/validator` }];
  services.push(
    {
      id: "ext",
      service: "ExternalConsensusService",
      env: { link: "http://10.0.0.5:3600/" },
      volumes: [{ servicePath: "", destinationPath: "/opt/stereum/ext-ext/link.txt" }],
      dependencies: { mevboost: [], consensusClients: [] },
    },
    // behind an external beacon node
    service("remote-vc", "LighthouseValidatorService", "v8.4.0-rc.1", ["lighthouse", "vc"], {
      volumes: vcVolume("lighthouse-remote"),
      dependencies: { consensusClients: [{ id: "ext" }], executionClients: [], mevboost: [], otherServices: [] },
    }),
    // with Charon's URL in its command, as set up by hand
    service("url-vc", "LodestarValidatorService", "v2.0.0", ["validator", "--beaconNodes=http://10.0.0.5:3600", "--distributed"], {
      volumes: vcVolume("lodestar-url"),
      dependencies: { consensusClients: [], executionClients: [], mevboost: [], otherServices: [] },
    }),
    // another external beacon node, which is no Charon
    { id: "ext2", service: "ExternalConsensusService", env: { link: "http://10.0.0.6:5052" }, volumes: [], dependencies: {} },
    service("plain-vc", "TekuValidatorService", "26.11.1", ["--network=hoodi"], {
      dependencies: { consensusClients: [{ id: "ext2" }], executionClients: [], mevboost: [], otherServices: [] },
    })
  );
  const copies = ["/opt/stereum/lighthouse-remote/charon-proposer-config.json", "/opt/stereum/lodestar-url/charon-proposer-config.json"];
  const files = {};
  const times = { mtime: 1000, started: 900 };
  const asked = [];
  serviceManager.nodeConnection.sshService.exec.mockImplementation((cmd) => {
    const unescape = (text) => text.replace(/\\(["$`\\])/g, "$1");
    if (cmd.startsWith("curl -s -m 3")) {
      asked.push(cmd);
      return Promise.resolve({
        rc: 0,
        stdout: cmd.includes("10.0.0.5")
          ? JSON.stringify({ data: { version: "obolnetwork/charon/v2.0.0-rc5-1a2b3c4/amd64-linux" } })
          : JSON.stringify({ data: { version: "Teku/v26.11.1/linux-x86_64" } }),
        stderr: "",
      });
    }
    if (cmd.startsWith("stat -c %Y"))
      return Promise.resolve({ rc: 0, stdout: `${times.mtime}\ntrue ${new Date(times.started * 1000).toISOString()}\n`, stderr: "" });
    const read = cmd.match(/^cat "([^"]+)"/);
    if (read) return Promise.resolve({ rc: 0, stdout: files[read[1]] ?? "", stderr: "" });
    const write = cmd.match(/echo "((?:[^"\\]|\\.)*)" > "([^"]+)\.tmp" && /);
    if (write) {
      files[write[2]] = unescape(write[1]);
      times.mtime = 2000;
    }
    return Promise.resolve({ rc: 0, stdout: "", stderr: "" });
  });

  // found by Charon's version answer, one cluster for both, asked once per URL; waiting for a copy
  let [entry] = await bs.getBuilderSettings();
  expect(asked.filter((c) => c.includes("10.0.0.5"))).toHaveLength(1);
  const remote = entry.clusters.find((c) => c.remote);
  expect(remote).toMatchObject({
    id: "charon@http://10.0.0.5:3600",
    version: "v2.0.0-rc5",
    support: { apply: true },
    vcs: ["remote-vc", "url-vc"],
  });
  for (const id of ["remote-vc", "url-vc"])
    expect(entry.clients.find((c) => c.id === id)).toMatchObject({ clusterId: remote.id, support: { reason: "remote-pending" } });
  expect(entry.clients.find((c) => c.id === "plain-vc").clusterId).toBeNull();

  const copy = {
    version: 1,
    builder_api: true,
    proposer_config: {},
    default_config: {
      fee_recipient: "0x1111111111111111111111111111111111111111",
      gas_limit: "200000000",
      builder: {
        min_bid: "0",
        builder_boost_factor: "100",
        max_execution_payment: "0",
        builders: [{ url: "https://hoodi.titanrelay.xyz" }],
      },
    },
  };
  // a broken copy is refused before anything is written
  const refused = await bs.setBuilderSettings({
    setupId: SETUP,
    builders: { ...builders, proposerConfigs: { [remote.id]: { version: 1 } } },
  });
  expect(refused.code).toBe(1);
  expect(Object.keys(files)).toHaveLength(0);

  const result = await bs.setBuilderSettings({ setupId: SETUP, builders: { ...builders, proposerConfigs: { [remote.id]: copy } } });
  expect(result.code).toBe(0);
  for (const path of copies) expect(JSON.parse(files[path])).toEqual(copy);
  // its clients restart to render the copy, the setup file keeps no copy
  expect(serviceManager.manageServiceState).toHaveBeenCalledWith("remote-vc", "restarted");
  expect(serviceManager.manageServiceState).toHaveBeenCalledWith("url-vc", "restarted");
  expect(subtasks.map((s) => s.name)).toEqual(expect.arrayContaining(["Charon copy: stored", "Lighthouse: restarted"]));
  expect(subtasks.every((s) => s.name.length <= 28)).toBe(true);

  times.started = 3000;
  [entry] = await bs.getBuilderSettings();
  expect(entry.clusters.find((c) => c.remote)).toMatchObject({
    hasProposerConfig: true,
    builderApi: true,
    link: "http://10.0.0.5:3600",
    current: { relays: [{ url: "https://hoodi.titanrelay.xyz" }] },
  });
  expect(entry.clients.find((c) => c.id === "url-vc")).toMatchObject({ support: { apply: true }, inSync: true });
});

test("a Charon without a validator client on its server shows as a client, to set the builders for the ones elsewhere", async () => {
  const { bs, serviceManager, services, subtasks, multisetup } = setup({ running: ["charon"] });
  multisetup()[SETUP].services = ["charon"];
  const charon = services.find((s) => s.id === "charon");
  charon.imageVersion = "v2.0.0-rc5";
  const configPath = "/opt/stereum/charon-charon/.charon/vc-config/proposer-config.json";
  const files = {
    [configPath]: JSON.stringify({
      version: "v1.0.0",
      lock_hash: "0xabcd",
      revision: 0,
      revision_hash: "0x1234",
      proposer_config: {},
      default_config: { fee_recipient: "0x1111111111111111111111111111111111111111", gas_limit: "200000000" },
    }),
  };
  serviceManager.nodeConnection.sshService.exec.mockImplementation((cmd) => {
    const read = cmd.match(/^cat "([^"]+)"/);
    if (read) return Promise.resolve({ rc: 0, stdout: files[read[1]] ?? "", stderr: "" });
    const write = cmd.match(/echo "((?:[^"\\]|\\.)*)" > "([^"]+)\.tmp" && /);
    if (write) files[write[2]] = write[1].replace(/\\(["$`\\])/g, "$1");
    return Promise.resolve({ rc: 0, stdout: "", stderr: "" });
  });

  const [entry] = await bs.getBuilderSettings();
  expect(entry.clients).toEqual([
    expect.objectContaining({ id: "charon", service: "CharonService", middleware: true, clusterId: "charon" }),
  ]);
  expect(entry.clusters).toEqual([expect.objectContaining({ id: "charon", vcs: [], hasProposerConfig: true })]);

  const cluster = {
    relays: [{ name: "Titan", url: "https://hoodi.titanrelay.xyz" }],
    minBid: "0",
    maxExecutionPayment: "0",
    boostFactor: null,
  };
  const result = await bs.setBuilderSettings({ setupId: SETUP, builders: { clients: { charon: cluster } } });
  expect(result.code).toBe(0);
  expect(charon.command).toEqual(["run", "--builder-api", "--proposer-config-builder-urls=https://hoodi.titanrelay.xyz"]);
  expect(JSON.parse(files[configPath]).default_config.builder.builders).toEqual([{ url: "https://hoodi.titanrelay.xyz" }]);
  expect(serviceManager.manageServiceState).toHaveBeenCalledWith("charon", "restarted");
  expect(subtasks.map((s) => s.name)).toEqual(expect.arrayContaining(["Charon: flags", "Charon: proposer config", "Charon: restarted"]));
});
