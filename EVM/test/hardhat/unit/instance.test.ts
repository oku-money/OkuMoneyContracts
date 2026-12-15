import { expect } from "chai";
import {
  DEFAULT_INSTANCE,
  INSTANCE_ENV,
  deployInstance,
  instanceBookKey,
  instanceScopedPath,
  parseBookKey,
} from "../../../scripts/config/instance";
import { DEPLOYMENT_VERSION, saltPreimage } from "../../../scripts/config/deploymentVersion";

describe("scripts/config/instance", () => {
  let saved: string | undefined;
  beforeEach(() => {
    saved = process.env[INSTANCE_ENV];
    delete process.env[INSTANCE_ENV];
  });
  afterEach(() => {
    if (saved === undefined) delete process.env[INSTANCE_ENV];
    else process.env[INSTANCE_ENV] = saved;
  });

  it("defaults to the staging instance", () => {
    expect(deployInstance()).to.equal(DEFAULT_INSTANCE);
    expect(DEFAULT_INSTANCE).to.equal("staging");
  });

  it("reads and validates OKU_INSTANCE", () => {
    process.env[INSTANCE_ENV] = "dev";
    expect(deployInstance()).to.equal("dev");
    for (const bad of ["Dev", "dev:x", "1dev", "dev x", "a".repeat(33)]) {
      process.env[INSTANCE_ENV] = bad;
      expect(() => deployInstance(), bad).to.throw(/not a valid instance name/);
    }
  });

  it("keeps the default instance's book keys unchanged and scopes others", () => {
    expect(instanceBookKey("sepolia", "staging")).to.equal("sepolia");
    expect(instanceBookKey("sepolia", "dev")).to.equal("dev:sepolia");
    process.env[INSTANCE_ENV] = "dev";
    expect(instanceBookKey("bsc")).to.equal("dev:bsc");
  });

  it("parses every book-key shape", () => {
    expect(parseBookKey("sepolia")).to.deep.equal({ isFork: false, instance: "staging", chain: "sepolia" });
    expect(parseBookKey("fork:sepolia")).to.deep.equal({ isFork: true, instance: "staging", chain: "sepolia" });
    expect(parseBookKey("dev:bsc")).to.deep.equal({ isFork: false, instance: "dev", chain: "bsc" });
    expect(parseBookKey("fork:dev:bsc")).to.deep.equal({ isFork: true, instance: "dev", chain: "bsc" });
  });

  it("scopes local state paths for non-default instances only", () => {
    expect(instanceScopedPath("/a/b/carryLedger.json", "file", "staging")).to.equal("/a/b/carryLedger.json");
    expect(instanceScopedPath("/a/b/carryLedger.json", "file", "dev")).to.equal("/a/b/carryLedger.dev.json");
    expect(instanceScopedPath("/a/b/epochs", "dir", "dev")).to.equal("/a/b/epochs/dev");
  });

  it("leaves the default instance's CREATE2 salt preimage unchanged", () => {
    expect(saltPreimage("OkuMoney.proxy")).to.equal(`okumoney.${DEPLOYMENT_VERSION}.OkuMoney.proxy`);
    expect(saltPreimage("OkuMoney.proxy", "staging")).to.equal(`okumoney.${DEPLOYMENT_VERSION}.OkuMoney.proxy`);
    expect(saltPreimage("OkuMoney.proxy", "dev")).to.equal(`okumoney.${DEPLOYMENT_VERSION}.dev.OkuMoney.proxy`);
  });
});
