import {
  createAxonSafehouseLaunchSpec,
  createAxonSafehouseResources,
} from "../../src/axon-safehouse/launch.ts";
import type { AxonSafehouseAuthorization } from "../../src/axon-safehouse/policy.ts";
import type { LaunchSpec } from "../../src/launcher/contracts.ts";
import type { AxonPaths } from "../../src/product/paths.ts";

export type SafehouseHomeFixture = { readonly paths: AxonPaths } & (
  | { readonly kind: "resources" }
  | {
      readonly kind: "launch";
      readonly spec: LaunchSpec;
      readonly authorization: AxonSafehouseAuthorization;
    }
);

// Bun reads os.homedir() from the environment at process startup.
const input = JSON.parse(await Bun.stdin.text()) as SafehouseHomeFixture;
if (input.kind === "resources") {
  (await createAxonSafehouseResources(input.paths, {})).dispose();
} else {
  const wrapped = await createAxonSafehouseLaunchSpec(input.spec, input.paths, input.authorization);
  try {
    const result = Bun.spawnSync([wrapped.executable, ...wrapped.arguments], {
      cwd: wrapped.cwd,
      env: wrapped.environment,
      stdout: "inherit",
      stderr: "inherit",
      timeout: 5_000,
    });
    process.exitCode = result.exitCode ?? 1;
  } finally {
    wrapped.dispose?.();
  }
}
