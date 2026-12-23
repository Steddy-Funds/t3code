import { useAtomValue } from "@effect/atom-react";
import { formatPercent, formatProcessMemory } from "@t3tools/client-runtime/state/machineFormat";
import type { Claim, EnvironmentId, MachineBucket, ServerConfig } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { AsyncResult } from "effect/reactivity";
import { useGT } from "gt-react-native";
import { Pressable, View } from "react-native";

import { cn } from "../../lib/cn";
import { machineResources } from "../../state/machineResources";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { AppText as Text } from "../ui/AppText";
import { MachineCard, MachineCardTitle } from "./MachineCard";
import { bucketRulesText, type ProcessTotals, totalsBy } from "./machineSheetModel";
import { machineThreadTitlesAtom } from "./machineSheetState";

const OWNERSHIP_SAMPLE_MS = 5000;
const UNMEASURED = "-";
const BUCKET_DOTS = [
  "bg-adaptive-sky-600-400",
  "bg-adaptive-violet-600-400",
  "bg-adaptive-emerald-600-400",
  "bg-adaptive-fuchsia-600-300",
  "bg-adaptive-amber-700-300",
] as const;

const selectBuckets = (config: ServerConfig | null) => config?.settings.machineResources.buckets;
const selectOwnsMachines = (config: ServerConfig | null) =>
  config?.environment.capabilities.machineOwnership === true;

/**
 * Buckets and claims with what they use now. Their totals need the whole process table, so the
 * stream opens only on a machine that has any.
 */
export function MachineOwnership(props: {
  readonly environmentId: EnvironmentId;
  readonly claims: ReadonlyArray<Claim>;
}) {
  const config = serverEnvironment.configValueAtom(props.environmentId);
  const buckets = Object.values(useAtomValue(config, selectBuckets) ?? {}).sort((a, b) =>
    a.name.localeCompare(b.name),
  );
  if (buckets.length === 0 && props.claims.length === 0) return null;
  return <MeasuredOwnership {...props} buckets={buckets} />;
}

function MeasuredOwnership(props: {
  readonly environmentId: EnvironmentId;
  readonly buckets: ReadonlyArray<MachineBucket>;
  readonly claims: ReadonlyArray<Claim>;
}) {
  const table = Option.getOrNull(
    AsyncResult.value(
      useAtomValue(
        machineResources.machineProcesses(props.environmentId, {
          intervalMs: OWNERSHIP_SAMPLE_MS,
        }),
      ),
    ),
  );
  const titles = useAtomValue(machineThreadTitlesAtom(props.environmentId));
  // T3's own subtree can't show other host processes, so its totals would read as a false 0.
  const rows = table?.source === "host" ? table.rows : null;
  return (
    <>
      {props.buckets.length === 0 ? null : (
        <BucketsCard
          buckets={props.buckets}
          titles={titles}
          totals={
            rows &&
            totalsBy(rows, ({ owner }) => (owner?.type === "bucket" ? owner.bucketId : null))
          }
        />
      )}
      {props.claims.length === 0 ? null : (
        <ClaimsCard
          environmentId={props.environmentId}
          claims={props.claims}
          titles={titles}
          totals={
            rows &&
            totalsBy(rows, ({ owner }) => (owner?.type === "claimed" ? owner.claimId : null))
          }
        />
      )}
    </>
  );
}

/** Null totals mean unmeasured; a measured owner with no process reads as zeros. */
const NO_PROCESSES: ProcessTotals = { count: 0, cpu: 0, rss: 0 };

function BucketsCard(props: {
  readonly buckets: ReadonlyArray<MachineBucket>;
  readonly titles: ReadonlyMap<string, string>;
  readonly totals: ReadonlyMap<string, ProcessTotals> | null;
}) {
  const gt = useGT();
  const count = props.buckets.length;
  return (
    <MachineCard>
      <MachineCardTitle title={gt`Buckets · ${{ count }}`} detail={gt`Proc · CPU · Mem`} />
      {props.buckets.map((bucket, index) => {
        const totals = props.totals && (props.totals.get(bucket.id) ?? NO_PROCESSES);
        return (
          <View
            key={bucket.id}
            className={cn("gap-0.5 pt-2.5", index > 0 && "mt-2.5 border-t border-border")}
          >
            <View className="flex-row flex-wrap items-center gap-x-2">
              <View
                className={cn("size-2 rounded-full", BUCKET_DOTS[index % BUCKET_DOTS.length])}
              />
              <Text className="min-w-0 flex-1 text-sm font-t3-medium text-foreground">
                {bucket.name}
              </Text>
              <Text className="text-xs tabular-nums text-foreground">
                {totals
                  ? `${totals.count} · ${formatPercent(totals.cpu)} · ${formatProcessMemory(totals.rss)}`
                  : `${UNMEASURED} · ${UNMEASURED} · ${UNMEASURED}`}
              </Text>
            </View>
            <Text className="font-mono text-xs text-foreground-muted" numberOfLines={2}>
              {bucketRulesText(bucket.rules, (threadId) => props.titles.get(threadId))}
            </Text>
          </View>
        );
      })}
    </MachineCard>
  );
}

function ClaimsCard(props: {
  readonly environmentId: EnvironmentId;
  readonly claims: ReadonlyArray<Claim>;
  readonly titles: ReadonlyMap<string, string>;
  readonly totals: ReadonlyMap<string, ProcessTotals> | null;
}) {
  const gt = useGT();
  const permitted = useAtomValue(machineResources.releaseClaim.permissionAtom(props.environmentId));
  // An older server lists claims but can't remove one.
  const supported = useAtomValue(
    serverEnvironment.configValueAtom(props.environmentId),
    selectOwnsMachines,
  );
  const releaseClaim = useAtomCommand(machineResources.releaseClaim);
  const canRemove = permitted && supported;
  const count = props.claims.length;
  return (
    <MachineCard>
      <MachineCardTitle title={gt`Claims · ${{ count }}`} detail={gt`Attached to threads`} />
      {props.claims.map((claim, index) => {
        const totals =
          claim.measurable === false || props.totals === null
            ? null
            : (props.totals.get(claim.id) ?? NO_PROCESSES);
        const cpu = totals ? formatPercent(totals.cpu) : UNMEASURED;
        const memory = totals ? formatProcessMemory(totals.rss) : UNMEASURED;
        const target =
          claim.target.type === "process"
            ? gt`PID ${{ pid: claim.target.pid }} + descendants`
            : claim.target.type === "container"
              ? claim.target.id
              : claim.target.path;
        const ends = {
          process: gt`process · ends when process exits`,
          container: gt`container · ends when container is removed`,
          cgroup: gt`cgroup · ends when cgroup is removed`,
        }[claim.target.type];
        return (
          <View key={claim.id} className={cn("pt-1", index > 0 && "mt-2.5 border-t border-border")}>
            <View className="min-h-[44px] flex-row items-center gap-3">
              <View className="min-w-0 flex-1">
                <Text className="font-mono text-sm text-foreground" numberOfLines={1}>
                  {target}
                </Text>
                <Text className="text-xs text-foreground-muted">{ends}</Text>
              </View>
              {canRemove ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={gt`Remove claim ${{ target }}`}
                  onPress={() =>
                    void releaseClaim({
                      environmentId: props.environmentId,
                      input: { claimId: claim.id },
                    })
                  }
                  className="min-h-[44px] min-w-[44px] items-end justify-center active:opacity-70"
                >
                  <Text className="text-sm font-t3-medium text-primary-text">{gt`Remove`}</Text>
                </Pressable>
              ) : null}
            </View>
            <View className="flex-row flex-wrap items-baseline gap-x-3">
              <Text className="min-w-0 flex-1 text-xs text-foreground" numberOfLines={1}>
                {props.titles.get(claim.threadId) ?? claim.threadId}
              </Text>
              <Text className="text-xs tabular-nums text-foreground-muted">
                {gt`CPU ${{ cpu }} · Mem ${{ memory }}`}
              </Text>
            </View>
          </View>
        );
      })}
      {canRemove ? (
        <Text className="pt-3 text-xs text-foreground-muted">
          {gt`Removing a claim returns its load to Other; it doesn't stop the process.`}
        </Text>
      ) : null}
    </MachineCard>
  );
}
