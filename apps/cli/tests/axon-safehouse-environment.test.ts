import { describe, expect, test } from "bun:test";

import { axonSafehouseEnvironment } from "../src/axon-safehouse/environment.ts";

function provisioning(source: NodeJS.ProcessEnv) {
  // Provisioning (npm ci, pi install) does not inherit the application environment.
  return axonSafehouseEnvironment(source, "/home/user", undefined, false);
}

describe("Axon Safehouse npm registry environment", () => {
  test("keeps the registry chosen by the npm fallback for provisioning", () => {
    const environment = provisioning({
      PATH: "/usr/bin:/bin",
      npm_config_registry: "https://registry.yarnpkg.com/",
      "npm_config_@juicesharp:registry": "https://registry.yarnpkg.com/",
      NPM_CONFIG_REGISTRY: "https://registry.npmjs.org/",
    });
    expect(environment["npm_config_registry"]).toBe("https://registry.yarnpkg.com/");
    expect(environment["npm_config_@juicesharp:registry"]).toBe("https://registry.yarnpkg.com/");
    expect(environment["NPM_CONFIG_REGISTRY"]).toBe("https://registry.npmjs.org/");
  });

  test("never forwards npm auth settings or registries with embedded credentials", () => {
    const environment = provisioning({
      "npm_config_//registry.npmjs.org/:_authToken": "secret",
      npm_config__auth: "secret",
      npm_config_registry: "https://user:secret@registry.example/",
      "npm_config_@private:registry": "not a url",
      npm_config_allow_remote: "all",
    });
    for (const name of Object.keys(environment)) {
      expect(name.toLowerCase().startsWith("npm_config_") && name !== "npm_config_cache").toBe(
        false,
      );
    }
  });
});

describe("Axon Safehouse temp and cache locations", () => {
  const names = [
    "TMPDIR",
    "TMP",
    "TEMP",
    "XDG_CACHE_HOME",
    "npm_config_cache",
    "PIP_CACHE_DIR",
    "BUN_INSTALL_CACHE_DIR",
    "UV_CACHE_DIR",
    "UV_PYTHON_INSTALL_DIR",
  ];

  test.each([true, false])("never redirects them (application environment: %p)", (inherit) => {
    const defaults = axonSafehouseEnvironment({}, "/home/user", undefined, inherit);
    for (const name of names) expect(defaults[name]).toBeUndefined();
    expect(defaults["HOME"]).toBe("/home/user");

    const source = Object.fromEntries(names.map((name) => [name, `/custom/${name}`]));
    expect(axonSafehouseEnvironment(source, "/home/user", undefined, inherit)).toMatchObject(
      source,
    );
  });
});
