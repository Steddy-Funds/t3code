import type { MessageResolver } from "~/i18n/messages";
import { mSource, msg } from "gt-react";
import {
  type BucketRule,
  MACHINE_BUCKET_MAX_RULES,
  MACHINE_BUCKET_RULE_VALUE_MAX,
  MachineBucketRuleField,
  MachineBucketRuleOp,
  type ThreadId,
} from "@t3tools/contracts";

export const BUCKET_MATCH_FIELDS = MachineBucketRuleField.literals;
export const BUCKET_MATCH_OPS = MachineBucketRuleOp.literals;
export type BucketMatchField = MachineBucketRuleField;
export type BucketMatchOp = MachineBucketRuleOp;
export type { BucketRule };

export type BucketRuleField = BucketRule["field"];
type MatchRule = Extract<BucketRule, { readonly op: BucketMatchOp }>;

export const MAX_BUCKET_RULES = MACHINE_BUCKET_MAX_RULES;
export const MAX_RULE_VALUE_LENGTH = MACHINE_BUCKET_RULE_VALUE_MAX;

export const FIELD_LABELS: Record<BucketRuleField, string> = {
  command: "command",
  exe: "exe",
  cwd: "cwd",
  user: "user",
  container: "container",
  parent: "parent",
  thread: "thread",
  pid: "PID",
};

export const OP_LABELS: Record<BucketMatchOp, string> = {
  equals: "=",
  contains: "contains",
  glob: "matches",
};

export const isMatchRule = (rule: BucketRule): rule is MatchRule => "op" in rule;

export const emptyMatchRule = (field: BucketMatchField = "exe"): MatchRule => ({
  field,
  op: "equals",
  value: "",
});

/**
 * The rule after the user picks another field. Match fields keep the op and value; switching to
 * `thread` needs a thread to point at, so it is `null` when there is none to offer.
 */
export function withField(
  rule: BucketRule,
  field: BucketMatchField | "thread",
  firstThread: ThreadId | undefined,
): BucketRule | null {
  if (field === "thread") {
    if (rule.field === "thread") return rule;
    return firstThread === undefined ? null : { field, threadId: firstThread };
  }
  return isMatchRule(rule) ? { ...rule, field } : emptyMatchRule(field);
}

/** Why the rule can't be saved, or null when it can. */
export function bucketRuleError(
  rule: BucketRule,
  resolve: MessageResolver = mSource,
): string | null {
  if (!isMatchRule(rule)) return null;
  const value = rule.value.trim();
  if (value.length === 0) return resolve(msg("Enter a value"));
  if (value.length > MAX_RULE_VALUE_LENGTH)
    return resolve(msg`At most ${{ MAX_RULE_VALUE_LENGTH }} characters`);
  return null;
}

const ruleKey = (rule: BucketRule) =>
  isMatchRule(rule)
    ? `${rule.field}:${rule.op}:${rule.value.trim()}`
    : rule.field === "thread"
      ? `thread:${rule.threadId}`
      : `pid:${rule.pid}:${rule.startTimeMs}`;

/** The first problem with a bucket's rules as a whole, or null. Per-rule problems come first. */
export function bucketRulesError(
  rules: ReadonlyArray<BucketRule>,
  resolve: MessageResolver = mSource,
): string | null {
  if (rules.length === 0) return resolve(msg("Add a rule"));
  if (rules.length > MAX_BUCKET_RULES) return resolve(msg`At most ${{ MAX_BUCKET_RULES }} rules`);
  for (const rule of rules) {
    const error = bucketRuleError(rule, resolve);
    if (error !== null) return error;
  }
  const keys = new Set(rules.map(ruleKey));
  return keys.size === rules.length ? null : resolve(msg("Remove the duplicate rule"));
}

/** Values are saved trimmed, so `exe = cargo ` and `exe = cargo` are one rule. */
export const normalizedRules = (rules: ReadonlyArray<BucketRule>): BucketRule[] =>
  rules.map((rule) => (isMatchRule(rule) ? { ...rule, value: rule.value.trim() } : rule));

/** A rule in one line: `exe = cargo`, `thread Native monitor v4`, `PID 48190`. */
export function formatBucketRule(
  rule: BucketRule,
  threadTitle: (threadId: ThreadId) => string | undefined,
): string {
  if (isMatchRule(rule)) return `${FIELD_LABELS[rule.field]} ${OP_LABELS[rule.op]} ${rule.value}`;
  if (rule.field === "thread") return `thread ${threadTitle(rule.threadId) ?? rule.threadId}`;
  return `PID ${rule.pid}`;
}
