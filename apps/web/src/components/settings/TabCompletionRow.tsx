import {
  type EditPredictionModelLatency,
  type ProviderInstanceId,
  type TextGeneratorConfig,
} from "@t3tools/contracts";
import { Link } from "@tanstack/react-router";
import { TriangleAlertIcon } from "lucide-react";
import { T, useGT } from "gt-react";

import { editPredictionEnvironment } from "~/state/editPrediction";
import { useEnvironmentQuery } from "~/state/query";
import { useTextGeneratorModels } from "~/textGenerators";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { ScopedSwitch } from "./ScopedSwitch";
import { SettingsRow } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";
import { useScopedSettings, useUpdateScopedSettings } from "./useScopedSettings";
import { useSettingsScope } from "./SettingsScopeContext";

const LUNA = /^gpt-[\d.]+-luna$/;

/** The user's name for Luna at no reasoning; other models show their own id. */
const modelLabel = (id: string) => (LUNA.test(id) ? "Luna Fast" : id);

const seconds = (ms: number) => `${(ms / 1000).toFixed(1)} s`;

/** Settings → Labs → Tab completion: per server, off until someone chooses to send code to a model. */
export function TabCompletionRow() {
  const searchableSetting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const { scope, environment } = useSettingsScope();
  const gt = useGT();
  const environmentId = environment?.environmentId ?? null;
  const status = useEnvironmentQuery(
    environmentId === null ? null : editPredictionEnvironment.status({ environmentId, input: {} }),
  );
  const generators = settings.textGenerators;
  if (scope.kind === "project" || scope.kind === "checkout" || environmentId === null) return null;
  const tab = settings.tabCompletion;
  const known = status.data;
  const generator = known?.generator ?? null;
  const noModelApi = known !== null && generator === null;
  const latency = new Map<string, EditPredictionModelLatency>(
    (known?.latency ?? []).map((entry) => [entry.model, entry]),
  );
  const model = tab.model || known?.defaultModel || "";
  const turn = (checked: boolean) =>
    updateSettings({
      tabCompletion: {
        enabled: checked,
        // Turning it on writes the default once; it never changes the choice by itself.
        ...(checked && tab.model === "" && known?.defaultModel
          ? { model: known.defaultModel }
          : {}),
      },
    });
  const warning = noModelApi ? (
    <Tooltip>
      <TooltipTrigger
        render={
          <span
            className="inline-flex text-warning"
            aria-label={gt("This server has no model API to ask.")}
            data-tab-completion-warning
          />
        }
      >
        <TriangleAlertIcon className="size-3.5" />
      </TooltipTrigger>
      <TooltipPopup side="top">
        <T>
          This server has no model API to ask. Add an OpenAI-compatible one in{" "}
          <Link to="/settings/providers" className="underline underline-offset-2">
            Providers
          </Link>
          .
        </T>
      </TooltipPopup>
    </Tooltip>
  ) : null;

  return (
    <SettingsRow
      serverScoped
      {...searchableSetting("tab-completion")}
      settingKeys={["tabCompletion"]}
      description={gt(
        "Press Tab to accept suggestions in a TSP file or a ```tsp block in the composer. The model receives the code around the caret, your recent edits, outlines of recently opened files, this thread's last few messages and, for a block, where the current section is checked and which names are available there.",
      )}
      control={
        <span className="flex items-center gap-2">
          {warning}
          <ScopedSwitch
            settingKeys={["tabCompletion"]}
            checked={tab.enabled}
            disabled={noModelApi && !tab.enabled}
            onCheckedChange={(checked) => turn(Boolean(checked))}
            aria-label={gt("Tab completion")}
          />
        </span>
      }
    >
      {tab.enabled && generator !== null && generators?.[generator.id] !== undefined ? (
        <TabCompletionModel
          environmentId={environmentId}
          generatorId={generator.id}
          config={generators[generator.id]!}
          model={model}
          latency={latency}
          onModel={(next) => updateSettings({ tabCompletion: { model: next } })}
        />
      ) : null}
    </SettingsRow>
  );
}

function TabCompletionModel(props: {
  readonly environmentId: NonNullable<
    ReturnType<typeof useSettingsScope>["environment"]
  >["environmentId"];
  readonly generatorId: ProviderInstanceId;
  readonly config: TextGeneratorConfig;
  readonly model: string;
  readonly latency: ReadonlyMap<string, EditPredictionModelLatency>;
  readonly onModel: (model: string) => void;
}) {
  const gt = useGT();
  const models = useTextGeneratorModels(props.environmentId, props.generatorId, props.config);
  const ids =
    models._tag === "Success"
      ? models.value.map((entry) => entry.id)
      : props.model
        ? [props.model]
        : [];
  const chosen = props.latency.get(props.model);
  return (
    <div className="mt-2 mb-2 flex items-center justify-between gap-3 border-l-2 border-border/60 ps-3">
      <span className="text-xs">
        <T>Model</T>
      </span>
      <span className="flex items-center gap-2">
        {chosen ? (
          <Tooltip>
            <TooltipTrigger
              render={<span className="text-muted-foreground text-xs tabular-nums" />}
            >
              {seconds(chosen.p50Ms)}
            </TooltipTrigger>
            <TooltipPopup>
              {gt("Usually {p50}; slowest {p95}, over the last {count} predictions", {
                p50: seconds(chosen.p50Ms),
                p95: seconds(chosen.p95Ms),
                count: chosen.count,
              })}
            </TooltipPopup>
          </Tooltip>
        ) : null}
        <Select
          value={props.model}
          onValueChange={(value) => {
            if (typeof value === "string" && value !== "") props.onModel(value);
          }}
        >
          <SelectTrigger
            size="sm"
            className="w-auto min-w-0"
            aria-label={gt("Tab completion model")}
          >
            <SelectValue>{modelLabel(props.model)}</SelectValue>
          </SelectTrigger>
          <SelectPopup align="end" alignItemWithTrigger={false}>
            {ids.map((id) => {
              const measured = props.latency.get(id);
              return (
                <SelectItem key={id} hideIndicator value={id}>
                  <span className="flex w-full items-center justify-between gap-4">
                    <span>{modelLabel(id)}</span>
                    {measured ? (
                      <span className="text-muted-foreground tabular-nums">
                        {seconds(measured.p50Ms)}
                      </span>
                    ) : null}
                  </span>
                </SelectItem>
              );
            })}
          </SelectPopup>
        </Select>
      </span>
    </div>
  );
}
