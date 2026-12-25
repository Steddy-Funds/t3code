// oxlint-disable effecttsgo/global-date -- Tests name times on the device's own calendar.
import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ProviderOutage,
  type ServerProvider,
} from "@t3tools/contracts";
import { mSource } from "gt-i18n";
import { describe, expect, it } from "vite-plus/test";

import {
  dismissOutages,
  machineNeedsAction,
  messageRoute,
  modelOutage,
  modelOutageLabel,
  outageAction,
  outageCauses,
  outageChecks,
  outageDetails,
  type OutageDismissals,
  type OutageMachine,
  outageNotices,
  outagePlace,
  outagesOfProvider,
  outageStatus,
  outageTimeText,
  outageTitle,
  outageTitleWithMachines,
  providerForMessage,
  providerOutageForMessage,
  providerOutageLabel,
  providerOutageTone,
  settleOutageDismissals,
  threadOutageText,
  withRefusedSignIn,
} from "./providerOutages.ts";

const at = (hour: number, minute = 0, day = 24) =>
  new Date(2026, 11, day, hour, minute).toISOString();
const format = {
  now: Date.parse(at(15)),
  locale: "en-US",
  language: "en",
  resolve: mSource,
  formatTime: (iso: string) =>
    new Date(iso).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" }),
};

const MODELS = { "gpt-6.1": "GPT-6.1", "gpt-6.1-mini": "GPT-6.1 mini", "opus-5": "Opus 5" };

const signIn: ProviderOutage = { kind: "sign_in", since: at(14, 20), message: "401 Unauthorized" };
const limit: ProviderOutage = { kind: "usage_limit", since: at(13, 10), message: "Limit reached" };

const provider = (
  outages: ReadonlyArray<ProviderOutage> | undefined,
  overrides: Partial<ServerProvider> = {},
): ServerProvider => ({
  instanceId: ProviderInstanceId.make("codex"),
  driver: ProviderDriverKind.make("codex"),
  setup: { canAuthenticate: true, canInstall: true },
  enabled: true,
  installed: true,
  version: "1.0.0",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: at(15),
  models: Object.entries(MODELS).map(([slug, name]) => ({
    slug,
    name,
    isCustom: false,
    capabilities: null,
  })),
  slashCommands: [],
  skills: [],
  ...(outages === undefined ? {} : { outages }),
  ...overrides,
});

const atEndpoint = { auth: { status: "unknown", endpoint: "https://gateway.example" } } as const;

const machine = (label: string, ...providers: ServerProvider[]): OutageMachine => ({
  environmentId: EnvironmentId.make(label),
  label,
  connected: true,
  providers,
});

const words = (machines: ReadonlyArray<OutageMachine>, dismissals: OutageDismissals = []) =>
  outageNotices(outageCauses(machines), dismissals).map((notice) => [
    mSource(outageTitle(notice, format)),
    mSource(outagePlace(notice)),
    mSource(outageTimeText(notice, format)),
  ]);

const statusWords = (...args: Parameters<typeof provider>) =>
  outagesOfProvider(
    { environmentId: EnvironmentId.make("studio"), label: "studio" },
    provider(...args),
  ).map((cause) => mSource(outageStatus(cause, format)));

describe("what the notice says", () => {
  it("counts the models of one dead login as one notice, over every machine", () => {
    const vendors = ["codex"];
    expect(
      words([
        machine(
          "studio",
          provider(
            [
              { ...signIn, model: "gpt-6.1", vendors },
              { ...signIn, model: "gpt-6.1-mini", vendors },
            ],
            atEndpoint,
          ),
        ),
        machine(
          "laptop",
          provider([{ ...signIn, model: "gpt-6.1", since: at(13, 52), vendors }], {
            ...atEndpoint,
            instanceId: ProviderInstanceId.make("codex_work"),
            displayName: "Codex (work)",
          }),
        ),
      ]),
    ).toEqual([
      ["Codex needs a sign-in at gateway.example", "2 models on studio, laptop", "Since 1:52 PM"],
    ]);
  });

  it("keeps different logins, vendors and kinds apart, those to act on first", () => {
    expect(
      words([
        machine(
          "studio",
          provider([limit]),
          provider(
            [
              { ...signIn, model: "gpt-6.1", vendors: ["codex"] },
              { ...signIn, model: "opus-5" },
            ],
            { ...atEndpoint, instanceId: ProviderInstanceId.make("gateway") },
          ),
          provider([{ ...signIn, since: at(14, 30) }], {
            instanceId: ProviderInstanceId.make("codex_work"),
            displayName: "Codex (work)",
          }),
        ),
      ]),
    ).toEqual([
      ["Codex (work) is signed out", "All models on studio", "Since 2:30 PM"],
      ["Codex needs a sign-in at gateway.example", "GPT-6.1 on studio", "Since 2:20 PM"],
      ["Sign in at gateway.example", "Opus 5 on studio", "Since 2:20 PM"],
      ["Codex is out of usage", "All models on studio", "Since 1:10 PM"],
    ]);
  });

  it("names an end only when every machine has the same one", () => {
    const until = (resetsAt: string) => provider([{ ...limit, resetsAt }]);
    const monday = at(9, 0, 28);
    const joined = [machine("studio", until(monday)), machine("laptop", until(monday))];
    expect(words(joined)[0]?.[2]).toBe("Until Mon 9:00 AM");

    const apart = [machine("studio", until(monday)), machine("laptop", until(at(18)))];
    expect(words(apart)[0]?.[2]).toBe("Since 1:10 PM");
    expect(
      outageDetails(outageCauses(apart)[0]!, format).map(({ machine: name, time }) => [
        name,
        mSource(time),
      ]),
    ).toEqual([
      ["studio", "Until Mon 9:00 AM"],
      ["laptop", "Until 6:00 PM"],
    ]);

    const passed = [machine("studio", until(at(14)))];
    expect(words(passed)[0]?.[2]).toBe("Since 1:10 PM");
  });

  it("says around for a time an endpoint gave", () => {
    expect(
      words([machine("studio", provider([{ ...limit, resetsAt: at(15, 40) }], atEndpoint))]),
    ).toEqual([
      ["Out of usage at gateway.example", "All models on studio", "Until around 3:40 PM"],
    ]);
  });

  it("names the model, and no vendor, for a usage limit whose endpoint names none", () => {
    const usedUp = { ...limit, model: "gpt-6.1" };
    const machines = (vendors?: ReadonlyArray<string>) => [
      machine("studio", provider([{ ...usedUp, ...(vendors && { vendors }) }], atEndpoint)),
    ];
    expect(words(machines())).toEqual([
      ["Out of usage at gateway.example", "GPT-6.1 on studio", "Since 1:10 PM"],
    ]);
    expect(outageCauses(machines())[0]?.driver).toBeNull();
    expect(words(machines(["codex"]))[0]?.[0]).toBe("Codex is out of usage at gateway.example");
  });

  it("names no reason when an endpoint has no login that works, and joins no sign-in", () => {
    const none = { ...signIn, kind: "no_usable_login", message: "503 auth_unavailable" } as const;
    const machines = [
      machine(
        "studio",
        provider(
          [
            { ...none, model: "gpt-6.1", vendors: ["codex"] },
            { ...none, model: "opus-5" },
            { ...signIn, model: "gpt-6.1-mini", vendors: ["codex"] },
          ],
          atEndpoint,
        ),
      ),
      machine("laptop", provider([{ ...none, model: "gpt-6.1", vendors: ["codex"] }], atEndpoint)),
    ];
    expect(words(machines).map(([title, place]) => [title, place])).toEqual([
      ["No Codex login works at gateway.example", "GPT-6.1 on studio, laptop"],
      ["No login works at gateway.example", "Opus 5 on studio"],
      ["Codex needs a sign-in at gateway.example", "GPT-6.1 mini on studio"],
    ]);
  });

  it("keeps two vendors out at one endpoint apart, and joins the names of one that is out for both", () => {
    const none = { ...signIn, kind: "no_usable_login", message: "503 auth_unavailable" } as const;
    const titles = (...outages: ProviderOutage[]) =>
      words([machine("studio", provider(outages, atEndpoint))]).map(([title]) => title);
    expect(
      titles(
        { ...none, model: "gpt-6.1", vendors: ["codex"] },
        { ...none, model: "opus-5", vendors: ["claude"] },
      ),
    ).toEqual([
      "No Codex login works at gateway.example",
      "No Claude login works at gateway.example",
    ]);
    expect(
      titles(
        { ...none, vendors: ["claude", "codex"] },
        { ...signIn, vendors: ["claude", "codex"] },
      ),
    ).toEqual([
      "No Claude or Codex login works at gateway.example",
      "Claude and Codex need a sign-in at gateway.example",
    ]);
  });

  it("stays quiet about a key's budget, a login switched off, waiting starts and what is off", () => {
    const quiet = [
      provider([{ ...signIn, kind: "key_budget" }], atEndpoint),
      provider([{ ...signIn, kind: "switched_off" }], atEndpoint),
      provider([{ ...limit, startsWait: true }]),
      provider([signIn], { enabled: false }),
      provider([]),
      provider(undefined),
    ];
    expect(words(quiet.map((entry, index) => machine(`machine-${index}`, entry)))).toEqual([]);
  });

  it("leaves out a machine that isn't connected", () => {
    expect(
      words([
        { ...machine("studio", provider([signIn])), connected: false },
        machine("laptop", provider([signIn])),
      ]),
    ).toEqual([["Codex is signed out", "All models on laptop", "Since 2:20 PM"]]);
  });

  it("fits one line that names the machine, or counts them", () => {
    const line = (...machines: OutageMachine[]) =>
      mSource(outageTitleWithMachines(outageNotices(outageCauses(machines), [])[0]!, format));
    const [studio, laptop, attic] = ["studio", "laptop", "attic"].map((label) =>
      machine(label, provider([signIn])),
    ) as [OutageMachine, OutageMachine, OutageMachine];
    expect(line(studio)).toBe("Codex is signed out on studio");
    expect(line(studio, laptop, attic)).toBe("Codex is signed out on 3 machines");
  });
});

describe("dismissing", () => {
  const studio = (...outages: ProviderOutage[]) => machine("studio", provider(outages));
  const laptop = (...outages: ProviderOutage[]) => machine("laptop", provider(outages));
  const dismissed = (machines: ReadonlyArray<OutageMachine>) =>
    dismissOutages([], outageCauses(machines));
  const settle = (dismissals: OutageDismissals, machines: ReadonlyArray<OutageMachine>) =>
    settleOutageDismissals(dismissals, outageCauses(machines), machines);

  it("holds for machines and models that join, until it is over everywhere", () => {
    let dismissals = dismissed([studio(signIn), laptop()]);
    const later = { ...signIn, since: at(14, 40) };

    const joined = [studio(signIn), laptop(later)];
    expect(words(joined, dismissals)).toEqual([]);
    dismissals = settle(dismissals, joined);

    const firstOver = [studio(), laptop(later)];
    dismissals = settle(dismissals, firstOver);
    expect(words(firstOver, dismissals)).toEqual([]);

    dismissals = settle(dismissals, [studio(), laptop()]);
    expect(dismissals).toEqual([]);
    expect(words([studio({ ...signIn, since: at(14, 55) })], dismissals)).toHaveLength(1);
  });

  it("shows an outage that ended and came back while nobody looked", () => {
    const dismissals = dismissed([studio(signIn)]);
    const again = [studio({ ...signIn, since: at(14, 50) })];
    expect(words(again, dismissals)).toHaveLength(1);
    expect(settle(dismissals, again)).toEqual([]);
  });

  it("keeps a dismissal while its machine is away, and hides nothing else with it", () => {
    const dismissals = dismissed([studio(signIn)]);
    const away = [
      { ...studio(signIn), connected: false },
      laptop({ ...signIn, since: at(14, 50) }),
    ];
    expect(settle(dismissals, away)).toBe(dismissals);
    expect(words(away, dismissals)).toHaveLength(1);
    expect(words([studio(signIn), laptop()], settle(dismissals, away))).toEqual([]);
  });

  it("hides one cause and leaves the others", () => {
    const both = [studio(signIn), laptop(limit)];
    const [first] = outageNotices(outageCauses(both), []);
    expect(words(both, dismissOutages([], [first!])).map(([title]) => title)).toEqual([
      "Codex is out of usage",
    ]);
  });

  it("shows a start that began to wait and then stopped waiting only if it wasn't dismissed", () => {
    const waiting = [studio({ ...limit, startsWait: true })];
    expect(words(waiting)).toEqual([]);
    expect(words([studio(limit)], settle([], waiting))).toHaveLength(1);
    expect(words([studio(limit)], settle(dismissed([studio(limit)]), waiting))).toEqual([]);
  });
});

describe("what fixes it", () => {
  const action = (entry: ServerProvider) =>
    outageAction(outageCauses([machine("studio", entry)])[0]!)?.type ?? null;

  it("offers a sign-in only where T3 can do it", () => {
    expect(action(provider([signIn]))).toBe("sign_in");
    expect(action(provider([signIn], atEndpoint))).toBe("check");
    expect(action(provider([signIn], { setup: undefined }))).toBe("details");
    expect(action(provider([{ ...signIn, kind: "no_usable_login" }], atEndpoint))).toBe("check");
  });

  it("opens the billing page when there is one, and Settings when there isn't", () => {
    const billing: ProviderOutage = { ...signIn, kind: "billing" };
    expect(action(provider([billing]))).toBe("details");
    expect(action(provider([{ ...billing, fixUrl: "https://billing.example/pay" }]))).toBe(
      "billing",
    );
    expect(action(provider([limit]))).toBeNull();
  });

  it("looks again at each model that is out, on its own machine", () => {
    const [cause] = outageCauses([
      machine(
        "studio",
        provider([
          { ...signIn, model: "gpt-6.1" },
          { ...signIn, model: "opus-5" },
        ]),
      ),
      machine("laptop", provider([signIn])),
    ]);
    expect(outageChecks(cause!.standing)).toEqual([
      { environmentId: "studio", input: { instanceId: "codex", model: "gpt-6.1" } },
      { environmentId: "studio", input: { instanceId: "codex", model: "opus-5" } },
      { environmentId: "laptop", input: { instanceId: "codex" } },
    ]);
  });
});

describe("Settings", () => {
  it("says what is out and since when, for each kind", () => {
    expect(statusWords([signIn])).toEqual(["Signed out since 2:20 PM"]);
    expect(statusWords([{ ...signIn, model: "gpt-6.1" }], atEndpoint)).toEqual([
      "GPT-6.1 needs a sign-in at gateway.example, since 2:20 PM",
    ]);
    expect(
      statusWords(
        Object.keys(MODELS).map((model) => ({ ...signIn, model })),
        atEndpoint,
      ),
    ).toEqual(["3 models need a sign-in at gateway.example, since 2:20 PM"]);
    expect(statusWords([{ ...signIn, kind: "billing" }])).toEqual([
      "Needs a payment since 2:20 PM",
    ]);
    expect(statusWords([{ ...signIn, kind: "not_starting" }])).toEqual([
      "Doesn't start since 2:20 PM. The last 2 starts failed.",
    ]);
    expect(
      statusWords(
        [{ ...signIn, kind: "no_usable_login", model: "gpt-6.1", vendors: ["codex"] }],
        atEndpoint,
      ),
    ).toEqual(["No Codex login works at gateway.example for GPT-6.1, since 2:20 PM"]);
    expect(statusWords([limit])).toEqual(["Out of usage since 1:10 PM"]);
    expect(statusWords([{ ...limit, resetsAt: at(9, 0, 28) }])).toEqual([
      "Out of usage until Mon 9:00 AM",
    ]);
    expect(
      statusWords([{ ...limit, kind: "key_budget", resetsAt: at(15, 40) }], atEndpoint),
    ).toEqual(["This key's budget is used up. Opens again around 3:40 PM"]);
    expect(statusWords([{ ...signIn, kind: "switched_off" }], atEndpoint)).toEqual([
      "Login switched off at gateway.example",
    ]);
  });

  it("names the models whose budget at the key is used up", () => {
    const budget = (model: string, resetsAt?: string): ProviderOutage => ({
      ...signIn,
      kind: "key_budget",
      model,
      ...(resetsAt ? { resetsAt } : {}),
    });
    const end = at(15, 40);
    expect(statusWords([budget("gpt-6.1", end)], atEndpoint)).toEqual([
      "This key's budget for GPT-6.1 is used up. Opens again around 3:40 PM",
    ]);
    expect(statusWords([budget("gpt-6.1", end)])).toEqual([
      "This key's budget for GPT-6.1 is used up. Opens again 3:40 PM",
    ]);
    expect(statusWords([budget("gpt-6.1")], atEndpoint)).toEqual([
      "This key's budget for GPT-6.1 is used up since 2:20 PM",
    ]);
    const several = Object.keys(MODELS);
    expect(
      statusWords(
        several.map((model) => budget(model, end)),
        atEndpoint,
      ),
    ).toEqual(["This key's budget for 3 models is used up. Opens again around 3:40 PM"]);
    expect(statusWords(several.map((model) => budget(model, end)))).toEqual([
      "This key's budget for 3 models is used up. Opens again 3:40 PM",
    ]);
    expect(
      statusWords(
        several.map((model) => budget(model)),
        atEndpoint,
      ),
    ).toEqual(["This key's budget for 3 models is used up since 2:20 PM"]);
    expect(words([machine("studio", provider([budget("gpt-6.1", end)], atEndpoint))])).toEqual([]);
  });

  it("puts one line under the provider's name", () => {
    const label = (...args: Parameters<typeof provider>) => {
      const message = providerOutageLabel(provider(...args));
      return message === null ? null : mSource(message);
    };
    expect(label([signIn])).toBe("Signed out");
    expect(label([signIn], atEndpoint)).toBe("Needs a sign-in");
    expect(label([{ ...signIn, model: "gpt-6.1" }])).toBe("1 model out");
    expect(
      label([
        { ...signIn, model: "gpt-6.1" },
        { ...limit, model: "opus-5" },
      ]),
    ).toBe("2 models out");
    expect(label([{ ...signIn, kind: "not_starting" }])).toBe("Doesn't start");
    expect(label([{ ...signIn, kind: "key_budget" }])).toBe("Key budget used up");
    expect(label([{ ...signIn, kind: "key_budget", model: "gpt-6.1" }])).toBe("1 model out");
    expect(label(undefined)).toBeNull();
  });

  it("marks a machine only when someone has to act there", () => {
    expect(machineNeedsAction([provider([signIn])])).toBe(true);
    expect(machineNeedsAction([provider([limit])])).toBe(false);
    expect(machineNeedsAction([provider([signIn], { enabled: false })])).toBe(false);
  });
});

describe("the picker and the thread", () => {
  const label = (slug: string, ...args: Parameters<typeof provider>) => {
    const entry = provider(...args);
    const outage = modelOutage(entry, slug);
    return outage === null ? null : mSource(modelOutageLabel(entry, outage, format));
  };

  it("labels the model that is out and no other", () => {
    const one = [{ ...signIn, model: "gpt-6.1" }];
    expect(label("gpt-6.1", one, atEndpoint)).toBe("Needs a sign-in");
    expect(label("opus-5", one, atEndpoint)).toBeNull();
    expect(label("opus-5", [signIn])).toBe("Signed out");
    expect(label("opus-5", [{ ...limit, resetsAt: at(9, 0, 28) }])).toBe("Until Mon 9:00 AM");
    expect(label("opus-5", [{ ...signIn, kind: "switched_off" }], atEndpoint)).toBe("Switched off");
    expect(label("opus-5", [{ ...signIn, kind: "no_usable_login" }], atEndpoint)).toBe(
      "No working login",
    );
    expect(label("opus-5", undefined)).toBeNull();
    const budget = [{ ...signIn, kind: "key_budget" as const, model: "gpt-6.1" }];
    expect(Object.keys(MODELS).map((slug) => label(slug, budget, atEndpoint))).toEqual([
      "Key budget used up",
      null,
      null,
    ]);
  });

  it("finds a model by the other name an outage uses for it", () => {
    const models = [
      { slug: "opus-5", name: "Opus 5", aliases: ["opus"], isCustom: false, capabilities: null },
    ];
    expect(label("opus-5", [{ ...signIn, model: "opus" }], { models })).toBe("Signed out");
    expect(statusWords([{ ...signIn, model: "opus" }], { models })).toEqual([
      "Opus 5 needs a sign-in, since 2:20 PM",
    ]);
  });

  it("marks the provider only when every model of it is out", () => {
    expect(providerOutageTone(provider([{ ...signIn, model: "gpt-6.1" }]))).toBeNull();
    expect(
      providerOutageTone(provider(Object.keys(MODELS).map((model) => ({ ...limit, model })))),
    ).toBe("wait");
    expect(providerOutageTone(provider([signIn]))).toBe("act");
    expect(providerOutageTone(provider(undefined))).toBeNull();
  });

  it("says why on the thread's model button", () => {
    const why = (outage: ProviderOutage, overrides?: Partial<ServerProvider>) =>
      mSource(
        threadOutageText(
          { provider: provider([outage], overrides), machine: "studio", outage },
          format,
        ),
      );
    expect(why(signIn)).toBe("Codex is signed out on studio since 2:20 PM");
    expect(why({ ...signIn, model: "gpt-6.1" }, atEndpoint)).toBe(
      "GPT-6.1 needs a sign-in at gateway.example, since 2:20 PM",
    );
  });
});

describe("the instance a user's message runs on", () => {
  const second = ProviderInstanceId.make("codex-two");
  const settings = {
    ...DEFAULT_SERVER_SETTINGS,
    providerInstances: {
      codex: { driver: ProviderDriverKind.make("codex"), userInstanceId: second },
      [second]: { driver: ProviderDriverKind.make("codex") },
    },
  };
  const marks = (
    own: ServerProvider,
    named: ServerProvider,
    { startedByUser = true }: { readonly startedByUser?: boolean } = {},
  ) => {
    const route = messageRoute({ settings, providers: [own, named] }, null, startedByUser);
    const whole = providerOutageForMessage(own, route);
    return {
      rail: whole && mSource(whole.label),
      models: own.models.flatMap(({ slug }) =>
        modelOutage(providerForMessage(own, slug, route), slug) ? [slug] : [],
      ),
    };
  };
  const all = Object.keys(MODELS);
  const works = provider(undefined, { instanceId: second });

  it("gives the mark, not the one in the list", () => {
    expect(marks(provider([limit]), works)).toEqual({ rail: null, models: [] });
    expect(marks(provider(undefined), provider([limit], { instanceId: second }))).toEqual({
      rail: "Out of usage",
      models: all,
    });
  });

  it("is the listed one in a thread an agent started", () => {
    expect(marks(provider([limit]), works, { startedByUser: false })).toEqual({
      rail: "Out of usage",
      models: all,
    });
  });

  it("is the listed one for a model the named instance doesn't offer", () => {
    const offersOne = { ...works, models: works.models.slice(0, 1) };
    expect(marks(provider([limit]), offersOne)).toEqual({ rail: null, models: all.slice(1) });
    const signedOut = { ...offersOne, outages: [signIn] };
    expect(marks(provider([limit]), signedOut).rail).toBe("Signed out");
    expect(marks(provider([signIn]), { ...signedOut, outages: [limit] }).rail).toBe("Signed out");
  });
});

it("offers a sign-in for a login the provider refused, though the machine still has it", () => {
  const refused = provider([signIn], { auth: { status: "authenticated" } });
  expect(withRefusedSignIn(refused).auth.status).toBe("unauthenticated");
  for (const other of [
    provider([{ ...signIn, model: "gpt-6.1" }], { auth: { status: "authenticated" } }),
    provider([limit], { auth: { status: "authenticated" } }),
    provider([signIn], atEndpoint),
  ]) {
    expect(withRefusedSignIn(other)).toBe(other);
  }
});
