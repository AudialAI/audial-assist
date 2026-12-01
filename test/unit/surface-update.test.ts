import { expect, test } from "vitest";
import { bundledVersion, updateSurface } from "../../src/main/live/update";

/** A Live whose control surface runs `running`; installing may reload it in place (as audial-live's CLI does). */
function deps(running: string | null, opts: { bundled?: string | null; installOk?: boolean; installReloads?: boolean;
  reloadTakes?: boolean; reloadThrows?: boolean; statsFail?: boolean } = {}) {
  const calls: string[] = [];
  const bundled = opts.bundled === undefined ? "0.1.2" : opts.bundled;
  let now = running;
  return {
    calls,
    bundled,
    install: async () => {
      calls.push("install");
      if (opts.installReloads) now = bundled;
      return { ok: opts.installOk ?? true, output: "" };
    },
    call: async (op: string) => {
      if (op === "dev.stats") {
        if (opts.statsFail) throw new Error("unknown op");
        return { script_version: now };
      }
      calls.push(op);
      if (op === "dev.reload") {
        if (opts.reloadThrows) throw new Error("unknown op");
        if (opts.reloadTakes ?? true) now = bundled;
        return { reloading: true };
      }
      return {};
    },
    sleep: async () => {},
  };
}

test("the bundled version comes from the bundled audial-live package's file name", () => {
  expect(bundledVersion("/x/resources/python/audial_live-0.1.2-py3-none-any.whl")).toBe("0.1.2");
  expect(bundledVersion("/x/other.whl")).toBeNull();
});

test("an older control surface running in Live is installed, and checked once Live runs the new one", async () => {
  const d = deps("0.1.0", { installReloads: true }); // the CLI reloads Live in place
  expect(await updateSurface(d)).toBe("updated");
  expect(d.calls).toEqual(["install"]);
});

test("when the install doesn't reload Live itself, the app asks Live to", async () => {
  const d = deps("0.1.1");
  expect(await updateSurface(d)).toBe("updated");
  expect(d.calls).toEqual(["install", "dev.reload"]);
});

test("the same or a newer version (a developer build) is left alone", async () => {
  for (const v of ["0.1.2", "0.1.10", "0.2.0"]) {
    const d = deps(v);
    expect(await updateSurface(d)).toBe("current");
    expect(d.calls).toEqual([]);
  }
});

test("without a version on either side nothing is touched", async () => {
  expect(await updateSurface(deps("0.1.0", { bundled: null }))).toBe("unknown");
  expect(await updateSurface(deps("0.1.0", { statsFail: true }))).toBe("unknown");
  expect(await updateSurface(deps(null))).toBe("unknown");
});

test("a reload that doesn't take, or isn't offered, asks for a Live restart", async () => {
  expect(await updateSurface(deps("0.1.0", { reloadTakes: false }), 1000)).toBe("restart-live");
  expect(await updateSurface(deps("0.1.0", { reloadThrows: true }))).toBe("restart-live");
});

test("a failed install doesn't ask Live to reload", async () => {
  const d = deps("0.1.0", { installOk: false });
  expect(await updateSurface(d)).toBe("install-failed");
  expect(d.calls).toEqual(["install"]);
});
