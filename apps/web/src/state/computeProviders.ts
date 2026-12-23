import { computeStartsInSandbox } from "@t3tools/client-runtime/state/compute-providers";
import type { EnvironmentId } from "@t3tools/contracts";

import { computeEnvironment, useComputeProvidersSupported } from "./compute";
import { useEnvironmentQuery } from "./query";
import { useAtomCommand } from "./use-atom-command";

export const useComputeProviders = (environmentId: EnvironmentId | null) =>
  useEnvironmentQuery(environmentId && computeEnvironment.providers(environmentId));

/** Whether new threads on a machine start in a sandbox, as far as its administrators can see. */
export function useStartsInSandbox(environmentId: EnvironmentId | null): boolean {
  const supported = useComputeProvidersSupported(environmentId);
  const { data } = useComputeProviders(supported ? environmentId : null);
  return data !== null && computeStartsInSandbox(data);
}

const quiet = { reportFailure: false } as const;

/** What the compute settings ask of one machine. The view that asks shows why a request failed. */
export function useComputeProviderRequests(environmentId: EnvironmentId) {
  const test = useAtomCommand(computeEnvironment.testProvider, quiet);
  const save = useAtomCommand(computeEnvironment.saveProvider, quiet);
  const setUp = useAtomCommand(computeEnvironment.setUpProvider, quiet);
  const cancel = useAtomCommand(computeEnvironment.cancelSetUp, quiet);
  const remove = useAtomCommand(computeEnvironment.removeProvider, quiet);
  const order = useAtomCommand(computeEnvironment.orderProviders, quiet);
  const setBudget = useAtomCommand(computeEnvironment.setBudget, quiet);
  const allow = useAtomCommand(computeEnvironment.allowLink, quiet);
  type Input<Send extends (target: never) => unknown> = Parameters<Send>[0]["input"];
  return {
    testProvider: (input: Input<typeof test>) => test({ environmentId, input }),
    saveProvider: (input: Input<typeof save>) => save({ environmentId, input }),
    /** Without `save` it goes on with what was asked for before. */
    setUpProvider: (save?: NonNullable<Input<typeof setUp>["save"]>) =>
      setUp({ environmentId, input: save ? { save } : {} }),
    cancelSetUp: () => cancel({ environmentId, input: {} }),
    removeProvider: (input: Input<typeof remove>) => remove({ environmentId, input }),
    orderProviders: (input: Input<typeof order>) => order({ environmentId, input }),
    setBudget: (input: Input<typeof setBudget>) => setBudget({ environmentId, input }),
    allowLink: (input: Input<typeof allow>) => allow({ environmentId, input }),
  };
}
