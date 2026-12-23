import { type ComputeStartAccess, EnvironmentId } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";

import { computeAccessChoice, computeAccessOf } from "./computeStartAccess.ts";

const own = EnvironmentId.make("own");
const linked = EnvironmentId.make("linked");
const offer = {
  machines: [
    { environmentId: own, name: "Own", folder: "/home/user/app" },
    { environmentId: linked, name: "Linked", folder: "/home/user" },
  ],
  longestMs: 3_600_000,
};
const access = (environmentId: EnvironmentId): ComputeStartAccess => ({
  environmentId,
  level: "read",
  folders: ["/home/user/app"],
  durationMs: 3_600_000,
});

it("sends a chosen machine, even an unlinked one, unless the thread can't have any or runs there", () => {
  const given = (input: Partial<Parameters<typeof computeAccessChoice>[0]>) =>
    computeAccessChoice({
      environmentId: own,
      place: "sandbox",
      offer,
      chosen: access(own),
      ...input,
    })?.given;
  expect(given({})).toEqual(access(own));
  expect(given({ chosen: undefined })).toBeUndefined();
  expect(given({ place: "machine" })).toBeUndefined();
  expect(given({ place: "machine", chosen: access(linked) })).toEqual(access(linked));
  expect(given({ several: true })).toBeUndefined();
  expect(given({ offer: { ...offer, problem: { reason: "access_mode" } } })).toBeUndefined();
  expect(
    given({ offer: { ...offer, machines: [offer.machines[0]!] }, chosen: access(linked) }),
  ).toEqual(access(linked));
});

it("gives nothing for a folder without its full path", () => {
  const draft = { environmentId: own, level: "write", durationMs: 3_600_000 } as const;
  expect(computeAccessOf(offer, { ...draft, folders: "/home/user/app/\n\n" })?.folders).toEqual([
    "/home/user/app",
  ]);
  expect(computeAccessOf(offer, { ...draft, folders: "/home/user/app\nnotes" })).toBeNull();
});
