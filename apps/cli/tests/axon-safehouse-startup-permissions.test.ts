import { expect, mock, test } from "bun:test";
import { chmod, mkdir, mkdtemp, realpath, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { protectedFilesystemPaths } from "../src/axon-safehouse/filesystem.ts";
import type { AxonSafehousePolicy } from "../src/axon-safehouse/policy.ts";
import {
  AxonSafehouseProtectedPathPermissionError,
  prepareSafehouseWithPermissionRetry,
} from "../src/axon-safehouse/startup-permissions.ts";
import { LAUNCHER_EXIT_STATUS } from "../src/launcher/exit-status.ts";
import { resolveAxonPaths } from "../src/product/paths.ts";

const denial = new AxonSafehouseProtectedPathPermissionError(
  "/test/protected",
  Object.assign(new Error("Operation not permitted"), { code: "EPERM" }),
);

test.skipIf(process.getuid?.() === 0)(
  "retries an unreadable protected path after user confirmation and still protects its target",
  async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "axon-safehouse-permission-")));
    const parent = join(root, "restricted");
    const target = join(parent, "protected");
    const link = join(root, "protected-link");
    try {
      await mkdir(target, { recursive: true });
      await symlink(target, link);
      await chmod(parent, 0o000);
      const paths = resolveAxonPaths({ HOME: root });
      // Nothing is protected by default; a backend-protected path must still resolve.
      const policy = { protectedPaths: [link] } as unknown as AxonSafehousePolicy;
      const retry = mock(async (error: AxonSafehouseProtectedPathPermissionError) => {
        expect(error.exitStatus).toBe(LAUNCHER_EXIT_STATUS.profileFailure);
        expect(error.message).toContain(link);
        expect(error.remediation).toContain("stays protected from agents");
        // Simulate the user restoring metadata access outside Axon.
        await chmod(parent, 0o700);
        return true;
      });
      const resolved = await prepareSafehouseWithPermissionRetry(
        () => protectedFilesystemPaths(paths, policy),
        retry,
      );
      expect(resolved).toContain(target);
      expect(resolved).not.toContain(link);
      expect(retry).toHaveBeenCalledTimes(1);
    } finally {
      await chmod(parent, 0o700).catch(() => {});
      await rm(root, { recursive: true, force: true });
    }
  },
);

test("does not retry on cancellation or in a noninteractive launch", async () => {
  const prepare = mock(async () => {
    throw denial;
  });
  const cancel = mock(async () => false);
  await expect(prepareSafehouseWithPermissionRetry(prepare, cancel)).rejects.toBe(denial);
  expect(cancel).toHaveBeenCalledTimes(1);
  expect(prepare).toHaveBeenCalledTimes(1);
  await expect(prepareSafehouseWithPermissionRetry(prepare)).rejects.toBe(denial);
  expect(prepare).toHaveBeenCalledTimes(2);
});

test("fails closed if a protected path is still unreadable after one retry", async () => {
  const prepare = mock(async () => {
    throw denial;
  });
  const retry = mock(async () => true);
  await expect(prepareSafehouseWithPermissionRetry(prepare, retry)).rejects.toBe(denial);
  expect(retry).toHaveBeenCalledTimes(1);
  expect(prepare).toHaveBeenCalledTimes(2);
});

test("does not prompt for unrelated failures or a successful launch preparation", async () => {
  const retry = mock(async () => true);
  const unrelated = new Error("Invalid policy");
  await expect(
    prepareSafehouseWithPermissionRetry(async () => {
      throw unrelated;
    }, retry),
  ).rejects.toBe(unrelated);
  expect(await prepareSafehouseWithPermissionRetry(async () => "prepared", retry)).toBe("prepared");
  expect(retry).not.toHaveBeenCalled();
});
