import {
  closestCenter,
  DndContext,
  type DragEndEvent,
  KeyboardSensor,
  PointerSensor,
  useSensor,
  useSensors,
} from "@dnd-kit/core";
import { restrictToParentElement, restrictToVerticalAxis } from "@dnd-kit/modifiers";
import {
  SortableContext,
  sortableKeyboardCoordinates,
  useSortable,
  verticalListSortingStrategy,
} from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import {
  PIN_TAG_DESCRIPTION_MAX_LENGTH,
  PIN_TAG_LABEL_MAX_LENGTH,
  type PinTagAlert,
  type PinTagAnimation,
  type PinTagCountMode,
  type PinTagDefinition,
  type PinTagRemind,
  type PinTagSound,
  DEFAULT_PIN_TAGS,
} from "@t3tools/contracts";
import { msg, T, useGT, useMessages, Var } from "gt-react";
import {
  ChevronDownIcon,
  ChevronUpIcon,
  CopyIcon,
  GripVerticalIcon,
  InfoIcon,
  PlayIcon,
  PlusIcon,
  Trash2Icon,
  TriangleAlertIcon,
  ZapIcon,
} from "lucide-react";
import { useId, useRef, useState, type ReactNode } from "react";

import { cn } from "~/lib/utils";
import { projectIconColorClassName } from "../../projectIconOptions";
import { usePinChips } from "../../state/pinChips";
import { playNotificationSound, unlockNotificationAudio } from "../../threadNotifications";
import { resolveThreadAlertSound } from "../ThreadNotificationCoordinator.logic";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Switch } from "../ui/switch";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import { IconColorSwatches, LucideIcon, LucideIconSearchGrid } from "./IconColorPicker";
import {
  canAddPinTag,
  canDeletePinTag,
  canRemind,
  isDefaultPinTagCatalog,
  movePinTag,
  newPinTagDefinition,
  pinTagScopeState,
  pinTagSlugProblem,
  replacePinTag,
  slugFromLabel,
} from "./PinTagsSettings.logic";
import { SettingsScopeNotice } from "./SettingsScopeNotice";
import { SettingResetButton, SettingsPageContainer, SettingsSection } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";
import { useSettingsScope } from "./SettingsScopeContext";
import { useScopedSettings, useUpdateScopedSettings } from "./useScopedSettings";

const COUNT_MODE_LABELS = {
  attention: msg("Waiting on me", { $context: "pin tag chip count mode" }),
  working: msg("Working", { $context: "pin tag chip count mode" }),
  total: msg("All", { $context: "pin tag chip count mode" }),
} satisfies Record<PinTagCountMode, string>;

const ALERT_LABELS = {
  quiet: msg("Quiet", { $context: "pin tag alert level" }),
  normal: msg("Normal", { $context: "pin tag alert level" }),
  urgent: msg("Urgent", { $context: "pin tag alert level" }),
} satisfies Record<PinTagAlert, string>;

const ANIMATION_LABELS = {
  none: msg("None", { $context: "pin tag chip animation" }),
  pop: msg("Pop", { $context: "pin tag chip animation" }),
  ring: msg("Ring", { $context: "pin tag chip animation" }),
} satisfies Record<PinTagAnimation, string>;

const SOUND_LABELS = {
  default: msg("Default", { $context: "pin tag alert sound" }),
  none: msg("None", { $context: "pin tag alert sound" }),
  chime: msg("Chime", { $context: "pin tag alert sound" }),
  bell: msg("Bell", { $context: "pin tag alert sound" }),
  alarm: msg("Alarm", { $context: "pin tag alert sound" }),
  knock: msg("Knock", { $context: "pin tag alert sound" }),
} satisfies Record<PinTagSound, string>;

const REMIND_LABELS = {
  off: msg("Off", { $context: "pin tag repeat alert" }),
  "2m": msg("Every 2 min", { $context: "pin tag repeat alert" }),
  "5m": msg("Every 5 min", { $context: "pin tag repeat alert" }),
  "10m": msg("Every 10 min", { $context: "pin tag repeat alert" }),
} satisfies Record<PinTagRemind, string>;

const PREVIEW_KEYFRAMES = {
  pop: [{ transform: "scale(1)" }, { transform: "scale(1.25)" }, { transform: "scale(1)" }],
  ring: [
    { transform: "rotate(0deg)" },
    { transform: "rotate(-14deg)" },
    { transform: "rotate(12deg)" },
    { transform: "rotate(-8deg)" },
    { transform: "rotate(0deg)" },
  ],
} satisfies Record<Exclude<PinTagAnimation, "none">, Keyframe[]>;

function playPreviewAnimation(element: HTMLElement | null, animation: PinTagAnimation) {
  if (element === null || animation === "none") return;
  if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
  element.animate(PREVIEW_KEYFRAMES[animation], { duration: 450, easing: "ease-out" });
}

function previewSound(sound: PinTagSound) {
  const id = resolveThreadAlertSound("input", sound);
  if (id === null) return;
  unlockNotificationAudio();
  void playNotificationSound(id, () => true);
}

/** A chip as the sidebar draws it: the class icon in its colour, with its label or a count. */
function PinTagChip({
  definition,
  label = false,
  count,
  selected = false,
  iconRef,
}: {
  readonly definition: Pick<PinTagDefinition, "icon" | "color" | "label">;
  readonly label?: boolean;
  readonly count?: number;
  readonly selected?: boolean;
  readonly iconRef?: React.Ref<HTMLSpanElement>;
}) {
  return (
    <span
      className={cn(
        "inline-flex h-6 max-w-full min-w-0 items-center gap-1 rounded-md border px-1.5 text-xs font-semibold whitespace-nowrap",
        selected ? "border-current bg-current/10" : "border-border bg-background",
        projectIconColorClassName(definition.color),
      )}
    >
      <span ref={iconRef} className="inline-flex shrink-0">
        <LucideIcon name={definition.icon} className="size-3.5" />
      </span>
      {label ? <span className="truncate text-foreground">{definition.label}</span> : null}
      {count !== undefined ? <span>{count}</span> : null}
    </span>
  );
}

function InfoTip({ label }: { readonly label: string }) {
  return (
    <SharedTooltipTrigger
      render={
        <span
          tabIndex={0}
          aria-label={label}
          className="inline-flex text-muted-foreground outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        />
      }
      label={label}
    >
      <InfoIcon aria-hidden className="size-3.5" />
    </SharedTooltipTrigger>
  );
}

function Field({
  label,
  info,
  htmlFor,
  children,
  className,
}: {
  readonly label: string;
  readonly info?: string;
  readonly htmlFor?: string;
  readonly children: ReactNode;
  readonly className?: string;
}) {
  return (
    <div
      className={cn(
        "flex flex-col gap-1.5 sm:grid sm:grid-cols-[9.5rem_minmax(0,1fr)] sm:items-center sm:gap-3",
        className,
      )}
    >
      <div className="flex items-center gap-1 text-sm whitespace-nowrap text-muted-foreground">
        <label htmlFor={htmlFor}>{label}</label>
        {info ? <InfoTip label={info} /> : null}
      </div>
      <div className="flex min-w-0 flex-wrap items-center gap-2">{children}</div>
    </div>
  );
}

function OptionSelect<Value extends string>({
  value,
  labels,
  onChange,
  disabled,
  ariaLabel,
}: {
  readonly value: Value;
  readonly labels: Readonly<Record<Value, string>>;
  readonly onChange: (value: Value) => void;
  readonly disabled?: boolean;
  readonly ariaLabel: string;
}) {
  const m = useMessages();
  return (
    <Select
      value={value}
      disabled={disabled}
      onValueChange={(next) => {
        if (typeof next === "string" && next in labels) onChange(next as Value);
      }}
    >
      <SelectTrigger size="sm" className="w-36" aria-label={ariaLabel}>
        <SelectValue>{m(labels[value])}</SelectValue>
      </SelectTrigger>
      <SelectPopup align="start" alignItemWithTrigger={false}>
        {(Object.keys(labels) as Value[]).map((option) => (
          <SelectItem key={option} hideIndicator value={option}>
            {m(labels[option])}
          </SelectItem>
        ))}
      </SelectPopup>
    </Select>
  );
}

function Segmented<Value extends string>({
  value,
  labels,
  onChange,
  ariaLabel,
}: {
  readonly value: Value;
  readonly labels: Readonly<Record<Value, string>>;
  readonly onChange: (value: Value) => void;
  readonly ariaLabel: string;
}) {
  const m = useMessages();
  return (
    <ToggleGroup
      aria-label={ariaLabel}
      variant="segmented"
      value={[value]}
      onValueChange={(next) => {
        const picked = next[0];
        if (typeof picked === "string" && picked in labels) onChange(picked as Value);
      }}
    >
      {(Object.keys(labels) as Value[]).map((option) => (
        <Toggle key={option} value={option}>
          {m(labels[option])}
        </Toggle>
      ))}
    </ToggleGroup>
  );
}

/** Commits on blur or Enter; remounts when the saved value changes elsewhere. */
function CommitInput({
  value,
  maxLength,
  required = false,
  className,
  ...props
}: {
  readonly value: string;
  readonly maxLength: number;
  readonly required?: boolean;
  readonly className?: string;
  readonly id?: string;
  readonly "aria-label"?: string;
  readonly onCommit: (value: string) => void;
}) {
  return (
    <Input
      key={value}
      id={props.id}
      size="sm"
      className={className}
      aria-label={props["aria-label"]}
      defaultValue={value}
      maxLength={maxLength}
      onKeyDown={(event) => {
        if (event.key === "Enter") event.currentTarget.blur();
      }}
      onBlur={(event) => {
        const next = event.currentTarget.value.trim();
        if (required && next === "") event.currentTarget.value = value;
        else if (next !== value) props.onCommit(next);
      }}
    />
  );
}

function IconPicker({
  definition,
  onChange,
}: {
  readonly definition: PinTagDefinition;
  readonly onChange: (next: Pick<PinTagDefinition, "icon" | "color">) => void;
}) {
  const gt = useGT();
  return (
    <Popover>
      <PopoverTrigger
        render={
          <Button
            variant="outline"
            size="sm"
            aria-label={gt("Icon and color for {label}", { label: definition.label })}
          />
        }
      >
        <span className={projectIconColorClassName(definition.color)}>
          <LucideIcon name={definition.icon} className="size-4" />
        </span>
        <ChevronDownIcon aria-hidden className="size-3.5" />
      </PopoverTrigger>
      <PopoverPopup side="bottom" align="start" className="w-[min(22rem,calc(100vw-2rem))]">
        <div className="flex flex-col gap-3">
          <LucideIconSearchGrid
            value={definition.icon}
            color={definition.color}
            className="h-48"
            onChange={(icon) => onChange({ icon, color: definition.color })}
          />
          <IconColorSwatches
            value={definition.color}
            onChange={(color) => onChange({ icon: definition.icon, color })}
          />
        </div>
      </PopoverPopup>
    </Popover>
  );
}

function PinTagEditor({
  definition,
  onChange,
  notificationsOff,
}: {
  readonly definition: PinTagDefinition;
  readonly onChange: (next: PinTagDefinition) => void;
  readonly notificationsOff: boolean;
}) {
  const gt = useGT();
  const idPrefix = useId();
  const previewIcon = useRef<HTMLSpanElement>(null);
  const reminds = canRemind(definition);
  const set = (patch: Partial<PinTagDefinition>) => onChange({ ...definition, ...patch });
  return (
    <div className="flex flex-col gap-3 border-t border-dashed border-border px-3 pt-3 pb-4 sm:px-4 sm:pl-12">
      <div className="flex items-center gap-2 border-b border-dashed border-border pb-3 text-sm text-muted-foreground">
        <T>Preview</T>
        <PinTagChip definition={definition} iconRef={previewIcon} />
        <PinTagChip definition={definition} count={2} />
        <PinTagChip definition={definition} count={2} selected />
      </div>
      <div className="grid gap-3 lg:grid-cols-2 lg:gap-x-8">
        <div className="flex flex-col gap-3">
          <Field label={gt("Label")} htmlFor={`${idPrefix}-label`}>
            <CommitInput
              id={`${idPrefix}-label`}
              className="w-48"
              value={definition.label}
              maxLength={PIN_TAG_LABEL_MAX_LENGTH}
              required
              onCommit={(label) => set({ label })}
            />
          </Field>
          <Field
            label={gt("Slug")}
            info={gt(
              "Fixed once the tag exists: threads, agents and rules name the tag by its slug.",
            )}
          >
            <Input
              size="sm"
              font="mono"
              className="w-40"
              value={definition.slug}
              readOnly
              aria-label={gt("Slug")}
            />
            <Button
              variant="ghost-muted"
              size="icon-sm"
              aria-label={gt("Copy slug")}
              onClick={() => void navigator.clipboard?.writeText(definition.slug)}
            >
              <CopyIcon />
            </Button>
          </Field>
          <Field label={gt("Icon")}>
            <IconPicker definition={definition} onChange={set} />
          </Field>
          <Field label={gt("Chip counts")}>
            <Segmented
              ariaLabel={gt("Chip counts")}
              value={definition.countMode}
              labels={COUNT_MODE_LABELS}
              onChange={(countMode) => set({ countMode })}
            />
          </Field>
          <Field label={gt("Animation")}>
            <OptionSelect
              ariaLabel={gt("Animation")}
              value={definition.animation}
              labels={ANIMATION_LABELS}
              onChange={(animation) => set({ animation })}
            />
            <Button
              variant="ghost-muted"
              size="icon-sm"
              aria-label={gt("Play animation")}
              disabled={definition.animation === "none"}
              onClick={() => playPreviewAnimation(previewIcon.current, definition.animation)}
            >
              <PlayIcon />
            </Button>
          </Field>
        </div>
        <div className="flex flex-col gap-3">
          <Field
            label={gt("Alert")}
            info={gt(
              "Quiet: no sound or notification. Normal: as every thread alerts. Urgent: the toast and notification stay until you open the thread or answer it.",
            )}
          >
            <Segmented
              ariaLabel={gt("Alert")}
              value={definition.alert}
              labels={ALERT_LABELS}
              onChange={(alert) => set({ alert })}
            />
            {notificationsOff && definition.alert !== "quiet" ? (
              <SharedTooltipTrigger
                render={
                  <span
                    tabIndex={0}
                    className="inline-flex text-warning outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                  />
                }
                label={gt(
                  "Notifications are off on this device, so this tag is silent here. Change it in General.",
                )}
              >
                <TriangleAlertIcon
                  aria-label={gt("Notifications are off on this device")}
                  className="size-4"
                />
              </SharedTooltipTrigger>
            ) : null}
          </Field>
          <Field label={gt("Sound")}>
            <OptionSelect
              ariaLabel={gt("Sound")}
              value={definition.sound}
              labels={SOUND_LABELS}
              onChange={(sound) => set({ sound })}
            />
            <Button
              variant="ghost-muted"
              size="icon-sm"
              aria-label={gt("Play sound")}
              disabled={definition.sound === "none"}
              onClick={() => previewSound(definition.sound)}
            >
              <PlayIcon />
            </Button>
          </Field>
          <Field
            label={gt("Repeat alert")}
            info={
              reminds
                ? gt("Plays the sound again until no thread with this tag waits on you.")
                : gt("Needs an alert that is not Quiet and a sound.")
            }
          >
            <OptionSelect
              ariaLabel={gt("Repeat alert")}
              value={reminds ? definition.remind : "off"}
              labels={REMIND_LABELS}
              disabled={!reminds}
              onChange={(remind) => set({ remind })}
            />
          </Field>
          <Field
            label={gt("Auto-add to filter")}
            info={gt(
              "When a thread with this tag starts waiting on you, its chip joins the ones you picked in the sidebar.",
            )}
          >
            <Switch
              checked={definition.autoAdd}
              onCheckedChange={(autoAdd) => set({ autoAdd: Boolean(autoAdd) })}
              aria-label={gt("Auto-add to filter")}
            />
          </Field>
        </div>
      </div>
      <Field
        label={gt("Description")}
        htmlFor={`${idPrefix}-description`}
        info={gt("The chip's tooltip, and what agents read to pick this tag for a thread.")}
      >
        <CommitInput
          id={`${idPrefix}-description`}
          className="w-full max-w-xl"
          value={definition.description}
          maxLength={PIN_TAG_DESCRIPTION_MAX_LENGTH}
          onCommit={(description) => set({ description })}
        />
      </Field>
    </div>
  );
}

function PinTagRow({
  definition,
  open,
  onToggle,
  onChange,
  onDelete,
  notificationsOff,
}: {
  readonly definition: PinTagDefinition;
  readonly open: boolean;
  readonly onToggle: () => void;
  readonly onChange: (next: PinTagDefinition) => void;
  readonly onDelete: () => void;
  readonly notificationsOff: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const {
    attributes,
    listeners,
    setNodeRef,
    setActivatorNodeRef,
    transform,
    transition,
    isDragging,
  } = useSortable({ id: definition.slug });
  const deletable = canDeletePinTag(definition);
  return (
    <div
      ref={setNodeRef}
      style={{ transform: CSS.Translate.toString(transform), transition }}
      className={cn(
        "border-b border-border last:border-b-0",
        open && "bg-muted/40",
        isDragging && "relative z-10 bg-background shadow-md",
      )}
    >
      <div className="flex min-h-12 items-center gap-2 px-3 py-2 sm:px-4">
        <button
          ref={setActivatorNodeRef}
          type="button"
          className="flex size-6 shrink-0 cursor-grab touch-none items-center justify-center rounded text-muted-foreground outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring active:cursor-grabbing"
          aria-label={gt("Reorder {label}", { label: definition.label })}
          {...attributes}
          {...listeners}
        >
          <GripVerticalIcon aria-hidden className="size-4" />
        </button>
        <button
          type="button"
          className="flex min-w-0 flex-1 items-center gap-2 text-left outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          aria-expanded={open}
          onClick={onToggle}
        >
          <PinTagChip definition={definition} label />
          <span className="hidden truncate font-mono text-xs text-muted-foreground sm:inline">
            {definition.slug}
          </span>
        </button>
        <div className="flex shrink-0 items-center gap-1.5">
          <Badge variant="outline" className="hidden sm:inline-flex">
            {m(COUNT_MODE_LABELS[definition.countMode])}
          </Badge>
          {definition.alert === "urgent" ? (
            <Badge variant="default">{m(ALERT_LABELS.urgent)}</Badge>
          ) : definition.alert === "quiet" ? (
            <Badge variant="outline">{m(ALERT_LABELS.quiet)}</Badge>
          ) : null}
          {definition.autoAdd ? (
            <SharedTooltipTrigger
              render={<span className="hidden size-6 items-center justify-center sm:inline-flex" />}
              label={gt("Adds itself to the sidebar filter")}
            >
              <ZapIcon aria-label={gt("Auto-add to filter")} className="size-3.5" />
            </SharedTooltipTrigger>
          ) : null}
          <SharedTooltipTrigger
            render={<span className="inline-flex" />}
            label={
              deletable
                ? gt("Delete {label}", { label: definition.label })
                : gt("Pin is where every pinned thread starts")
            }
          >
            <Button
              variant="ghost-muted"
              size="icon-sm"
              aria-label={gt("Delete {label}", { label: definition.label })}
              disabled={!deletable}
              onClick={onDelete}
            >
              <Trash2Icon />
            </Button>
          </SharedTooltipTrigger>
          <Button
            variant="ghost-muted"
            size="icon-sm"
            aria-label={
              open
                ? gt("Close {label}", { label: definition.label })
                : gt("Edit {label}", { label: definition.label })
            }
            aria-expanded={open}
            onClick={onToggle}
          >
            {open ? <ChevronUpIcon /> : <ChevronDownIcon />}
          </Button>
        </div>
      </div>
      <div className="-mt-1 flex gap-2 pb-2 pl-11 text-xs text-muted-foreground sm:hidden">
        <span className="truncate font-mono">{definition.slug}</span>
        <span aria-hidden>·</span>
        <span className="shrink-0">{m(COUNT_MODE_LABELS[definition.countMode])}</span>
      </div>
      {open ? (
        <PinTagEditor
          definition={definition}
          onChange={onChange}
          notificationsOff={notificationsOff}
        />
      ) : null}
    </div>
  );
}

function NewPinTagRow({
  catalog,
  onAdd,
  onCancel,
}: {
  readonly catalog: ReadonlyArray<PinTagDefinition>;
  readonly onAdd: (definition: PinTagDefinition) => void;
  readonly onCancel: () => void;
}) {
  const gt = useGT();
  const idPrefix = useId();
  const [label, setLabel] = useState("");
  const [slug, setSlug] = useState("");
  const [slugEdited, setSlugEdited] = useState(false);
  const effectiveSlug = slugEdited ? slug : slugFromLabel(label);
  const problem = pinTagSlugProblem(effectiveSlug, catalog);
  const trimmedLabel = label.trim();
  const draft = newPinTagDefinition(trimmedLabel || gt("New tag"), effectiveSlug);
  const submit = () => {
    if (problem !== null || trimmedLabel === "") return;
    onAdd(newPinTagDefinition(trimmedLabel, effectiveSlug));
  };
  const problemText =
    problem === "taken"
      ? gt('"{slug}" is already a tag', { slug: effectiveSlug })
      : problem === "invalid"
        ? gt("Use lowercase letters, numbers and single dashes")
        : null;
  return (
    <div className="border-t border-border bg-muted/40">
      <div className="flex min-h-12 items-center gap-2 px-3 py-2 sm:px-4">
        <span className="size-6 shrink-0" />
        <PinTagChip definition={draft} label />
        <span className="flex-1" />
        <Button variant="outline" size="sm" onClick={onCancel}>
          <T>Cancel</T>
        </Button>
        <Button size="sm" disabled={problem !== null || trimmedLabel === ""} onClick={submit}>
          <T>Add tag</T>
        </Button>
      </div>
      <form
        className="flex flex-col gap-3 px-3 pb-4 sm:px-4 sm:pl-12"
        onSubmit={(event) => {
          event.preventDefault();
          submit();
        }}
      >
        <Field label={gt("Label")} htmlFor={`${idPrefix}-label`}>
          <Input
            id={`${idPrefix}-label`}
            size="sm"
            className="w-48"
            autoFocus
            value={label}
            maxLength={PIN_TAG_LABEL_MAX_LENGTH}
            onChange={(event) => setLabel(event.currentTarget.value)}
            onKeyDown={(event) => {
              if (event.key === "Escape") onCancel();
            }}
          />
        </Field>
        <Field
          label={gt("Slug")}
          htmlFor={`${idPrefix}-slug`}
          info={gt("Follows the label until you add the tag, then it is fixed.")}
        >
          <Input
            id={`${idPrefix}-slug`}
            size="sm"
            font="mono"
            className="w-40"
            value={effectiveSlug}
            aria-invalid={problemText !== null}
            aria-describedby={problemText ? `${idPrefix}-slug-problem` : undefined}
            onChange={(event) => {
              setSlugEdited(true);
              setSlug(event.currentTarget.value);
            }}
          />
          {problemText ? (
            <span id={`${idPrefix}-slug-problem`} className="text-xs text-destructive-foreground">
              {problemText}
            </span>
          ) : null}
        </Field>
        <button type="submit" hidden />
      </form>
    </div>
  );
}

export function PinTagsSettingsPanel() {
  const gt = useGT();
  const searchableSetting = useSearchableSetting();
  const { scope, connectedEnvironments, target } = useSettingsScope();
  const updateSettings = useUpdateScopedSettings();
  const notificationMode = useScopedSettings((settings) => settings.notificationMode);
  const chips = usePinChips();
  const [openSlug, setOpenSlug] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [pendingDelete, setPendingDelete] = useState<PinTagDefinition | null>(null);
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 4 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );
  const section = searchableSetting("pin-tags");

  if (scope.kind === "project" || scope.kind === "checkout") {
    return (
      <SettingsPageContainer>
        <SettingsSection title={section.title} id={section.id}>
          <SettingsScopeNotice inline target="all">
            {gt("Pin tags belong to an environment. Choose all environments or one to edit them.")}
          </SettingsScopeNotice>
        </SettingsSection>
      </SettingsPageContainer>
    );
  }

  const { catalog, differing, unsupported } = pinTagScopeState(
    connectedEnvironments.map((environment) => ({
      environmentId: environment.environmentId,
      label: environment.label,
      supportsPinTags: environment.serverConfig?.environment.capabilities.threadPinTags === true,
      catalog: environment.serverConfig?.settings.pinTags ?? DEFAULT_PIN_TAGS,
    })),
    target?.environmentId ?? null,
  );
  const editable = connectedEnvironments.length > unsupported.length;
  const save = (pinTags: ReadonlyArray<PinTagDefinition>) => updateSettings({ pinTags });
  const memberCount = (slug: string) =>
    chips.find((chip) => chip.slug === slug)?.members.length ?? 0;
  const requestDelete = (definition: PinTagDefinition) => {
    if (memberCount(definition.slug) > 0) setPendingDelete(definition);
    else save(catalog.filter((candidate) => candidate.slug !== definition.slug));
  };
  const onDragEnd = ({ active, over }: DragEndEvent) => {
    if (over === null || active.id === over.id) return;
    save(movePinTag(catalog, String(active.id), String(over.id)));
  };
  const addable = canAddPinTag(catalog);

  return (
    <SettingsPageContainer>
      <SettingsSection
        id={section.id}
        title={section.title}
        titleAction={
          <InfoTip
            label={gt(
              "Classes for pinned threads. The list's order is their priority: the top tag leads the sidebar's chips.",
            )}
          />
        }
        headerAction={
          editable ? (
            <div className="flex items-center gap-1">
              {isDefaultPinTagCatalog(catalog) && differing.length === 0 ? null : (
                <SettingResetButton
                  ariaLabel={gt("Reset pin tags to default")}
                  onClick={() => save(DEFAULT_PIN_TAGS)}
                />
              )}
              <SharedTooltipTrigger
                render={<span className="inline-flex" />}
                label={addable ? gt("Add a tag") : gt("12 tags is the limit")}
              >
                <Button
                  variant="ghost-muted"
                  size="icon-sm"
                  aria-label={gt("Add a tag")}
                  disabled={!addable || adding}
                  onClick={() => {
                    setAdding(true);
                    setOpenSlug(null);
                  }}
                >
                  <PlusIcon />
                </Button>
              </SharedTooltipTrigger>
            </div>
          ) : null
        }
      >
        {differing.length > 0 ? (
          <div
            role="status"
            className="flex flex-wrap items-center gap-2 border-b border-warning/30 bg-warning/10 px-3 py-2.5 text-sm sm:px-4"
          >
            <TriangleAlertIcon aria-hidden className="size-4 shrink-0 text-warning" />
            <span className="min-w-0 flex-1">
              <T>
                <Var>{differing.join(", ")}</Var> has different pin tags. Edits here replace its
                list with this one.
              </T>
            </span>
            <Button variant="outline" size="sm" onClick={() => save(catalog)}>
              <T>Use these everywhere</T>
            </Button>
          </div>
        ) : null}
        {unsupported.length > 0 ? (
          <div
            role="status"
            className="flex items-center gap-2 border-b border-border px-3 py-2.5 text-sm text-muted-foreground sm:px-4"
          >
            <InfoIcon aria-hidden className="size-4 shrink-0" />
            <span>
              <T>
                <Var>{unsupported.join(", ")}</Var> cannot store pin tags yet. Update it to use them
                there; its pinned threads stay plain pins.
              </T>
            </span>
          </div>
        ) : null}
        {editable ? (
          <DndContext
            sensors={sensors}
            collisionDetection={closestCenter}
            modifiers={[restrictToVerticalAxis, restrictToParentElement]}
            onDragEnd={onDragEnd}
          >
            <SortableContext
              items={catalog.map((definition) => definition.slug)}
              strategy={verticalListSortingStrategy}
            >
              <div>
                {catalog.map((definition) => (
                  <PinTagRow
                    key={definition.slug}
                    definition={definition}
                    open={openSlug === definition.slug}
                    onToggle={() =>
                      setOpenSlug((current) =>
                        current === definition.slug ? null : definition.slug,
                      )
                    }
                    onChange={(next) => save(replacePinTag(catalog, next))}
                    onDelete={() => requestDelete(definition)}
                    notificationsOff={notificationMode === "off"}
                  />
                ))}
              </div>
            </SortableContext>
          </DndContext>
        ) : null}
        {adding ? (
          <NewPinTagRow
            catalog={catalog}
            onCancel={() => setAdding(false)}
            onAdd={(definition) => {
              save([...catalog, definition]);
              setAdding(false);
              setOpenSlug(definition.slug);
            }}
          />
        ) : null}
      </SettingsSection>
      <AlertDialog
        open={pendingDelete !== null}
        onOpenChange={(open) => {
          if (!open) setPendingDelete(null);
        }}
      >
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>
              <T>
                Delete <Var>{pendingDelete?.label ?? ""}</Var>?
              </T>
            </AlertDialogTitle>
            <AlertDialogDescription>
              {gt(
                "{count, plural, one {{count} thread is pinned as {label}. It stays pinned, as plain Pin.} other {{count} threads are pinned as {label}. They stay pinned, as plain Pin.}}",
                {
                  count: pendingDelete === null ? 0 : memberCount(pendingDelete.slug),
                  label: pendingDelete?.label ?? "",
                },
              )}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose render={<Button variant="outline" />}>
              <T>Cancel</T>
            </AlertDialogClose>
            <Button
              variant="destructive"
              onClick={() => {
                if (pendingDelete !== null) {
                  save(catalog.filter((candidate) => candidate.slug !== pendingDelete.slug));
                }
                setPendingDelete(null);
              }}
            >
              <T>Delete tag</T>
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </SettingsPageContainer>
  );
}
