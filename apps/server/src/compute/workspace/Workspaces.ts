import type {
  ChatAttachment,
  ComputeBinding,
  ComputeCaptureInput,
  ComputeDigest,
  ComputeSkillBundle,
  ComputeSkillSource,
  ComputeSnapshotManifest,
  ComputeWorkspace,
  ComputeWorkspaceSource,
  ThreadId,
} from "@t3tools/contracts";
import { applyThreadToolOverrides } from "@t3tools/shared/agentTools";
import { normalizeGitRemoteUrl } from "@t3tools/shared/git";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";

import { resolveAttachmentPath } from "../../attachmentStore.ts";
import { ServerConfig } from "../../config.ts";
import { ProjectionStoreV2 } from "../../orchestration-v2/ProjectionStore.ts";
import { ProjectStoreV2 } from "../../orchestration-v2/ProjectStore.ts";
import { RepositoryIdentityResolver } from "../../project/RepositoryIdentityResolver.ts";
import { resolveExtractedTextPath } from "../../provider/DocumentText.ts";
import { ServerSettingsService } from "../../serverSettings.ts";
import type { ComputeWorkspaceAccess, ComputeWorkspacePort } from "../ComputePorts.ts";
import { ComputeStore } from "../ComputeStore.ts";
import { failure, fingerprint, required, written } from "../Core.ts";
import { buildSkillBundle, SkillBundleRefused, skillIndex } from "../skills/Bundle.ts";
import { hashFile, openBlobs } from "./Blobs.ts";
import { attempt, isFailure } from "./Failure.ts";
import { importCheckpoint, importRevision, readAuthor } from "./Import.ts";
import { readInstructions } from "./Instructions.ts";
import {
  baseBytes,
  checkSize,
  entryBlobs,
  manifestBytes,
  readBase,
  readManifest,
  withheldFields,
  type ManifestContent,
} from "./Manifest.ts";
import { removeUnused } from "./Retention.ts";
import { makeTransfer, send } from "./Transfer.ts";

const isRefused = Schema.is(SkillBundleRefused);

export class ComputeWorkspaces extends Context.Service<ComputeWorkspaces, ComputeWorkspacePort>()(
  "t3/compute/workspace/Workspaces/ComputeWorkspaces",
) {}

const make = Effect.gen(function* () {
  const store = yield* ComputeStore;
  const { stateDir, attachmentsDir } = yield* ServerConfig;
  const path = yield* Path.Path;
  const fileSystem = yield* FileSystem.FileSystem;
  const projections = yield* ProjectionStoreV2;
  const projects = yield* ProjectStoreV2;
  const identities = yield* RepositoryIdentityResolver;
  const settings = yield* ServerSettingsService;
  const blobs = yield* Effect.promise(() => openBlobs(path.join(stateDir, "compute", "blobs")));
  const { download, upload } = yield* makeTransfer(blobs);

  yield* Clock.currentTimeMillis.pipe(
    // Anything newer may belong to a capture or move that is still under way.
    Effect.flatMap((now) => removeUnused(store, blobs, now - 60 * 60_000)),
    Effect.catch((error) => Effect.logWarning("Old snapshots were not removed", { error })),
    Effect.repeat(Schedule.spaced("1 hour")),
    Effect.forkScoped,
  );

  const storage = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(Effect.mapError(() => failure("unavailable", "storage")));

  /** Everything a manifest names besides itself. */
  const contents = Effect.fn("ComputeWorkspaces.contents")(function* (
    manifest: Pick<ManifestContent, "bases" | "entries">,
    fetch: (ids: Iterable<ComputeDigest>) => ReturnType<typeof download>,
  ) {
    yield* fetch(manifest.bases.map(({ treeDigest }) => treeDigest));
    const bases = yield* Effect.forEach(manifest.bases, ({ treeDigest, commit }) =>
      attempt(async () => {
        const base = readBase(await blobs.read(treeDigest));
        if (base.commit !== commit) throw failure("snapshot_mismatch", "digest");
        return base;
      }),
    );
    yield* attempt(async () => checkSize(manifest, bases));
    const packs = bases.flatMap(({ pack }) => (pack ? [pack.digest] : []));
    yield* fetch([...packs, ...entryBlobs(manifest)]);
  });

  const restore = Effect.fn("ComputeWorkspaces.restore")(function* (
    access: ComputeWorkspaceAccess,
    snapshot: ComputeSnapshotManifest,
  ): Effect.fn.Return<ComputeWorkspace, ReturnType<typeof failure>> {
    const { threadId, workspaceId, target, roots } = access;
    const { digest: snapshotDigest, revision } = snapshot;
    yield* contents(snapshot, (ids) => upload(access, ids));
    yield* upload(access, [snapshotDigest]);
    // Commits there need an author, but a project without one is no reason to refuse the files.
    const author = yield* projectFolder(threadId).pipe(
      Effect.flatMap((cwd) => attempt(() => readAuthor(cwd))),
      Effect.orElseSucceed(() => ({})),
    );
    const result = yield* access.request({
      kind: "restore",
      revision,
      manifest: snapshotDigest,
      author,
    });
    if (result.kind !== "ack") return yield* failure("snapshot_mismatch", "protocol");
    return { workspaceId, target, roots, revision, snapshotDigest };
  });

  const projectFolder = Effect.fn("ComputeWorkspaces.projectFolder")(function* (
    threadId: ThreadId,
  ) {
    const thread = yield* storage(projections.getThread(threadId));
    if (thread.worktreePath) return thread.worktreePath;
    const project = Option.getOrNull(yield* storage(projects.get(thread.projectId)));
    return project?.workspaceRoot ?? (yield* failure("not_found", "workspace"));
  });

  const checkpointSource = Effect.fn("ComputeWorkspaces.checkpointSource")(function* (
    threadId: ThreadId,
    { checkpointId }: Extract<ComputeWorkspaceSource, { kind: "checkpoint" }>,
  ) {
    const { checkpoints, checkpointScopes } = yield* storage(
      projections.getThreadRecords(threadId, ["checkpoints", "checkpointScopes"], {
        checkpointIds: [checkpointId],
      }),
    );
    const checkpoint = checkpoints.find(({ id }) => id === checkpointId);
    const scope = checkpointScopes.find(({ id }) => id === checkpoint?.scopeId);
    if (!checkpoint || !scope || checkpoint.status !== "ready" || checkpoint.conversationOnly)
      return yield* failure("not_found", "workspace");
    return { cwd: scope.cwd, ref: checkpoint.ref };
  });

  const prepare = Effect.fn("ComputeWorkspaces.prepare")(function* (
    access: ComputeWorkspaceAccess,
    source: ComputeWorkspaceSource,
  ): Effect.fn.Return<ComputeWorkspace, ReturnType<typeof failure>> {
    const { threadId, workspaceId, target, roots, policyRevision } = access;
    if (source.kind === "worker") {
      for (const root of roots) {
        const operation = { kind: "list", path: root } as const;
        const listed = yield* access.request({ kind: "dispatch", operation });
        if (listed.kind !== "entries") return yield* failure("unavailable", "protocol");
      }
      return { workspaceId, target, roots, revision: 1, snapshotDigest: null };
    }
    // A project has one tree to import, so there is nothing to say which other root gets what.
    const [root] = roots;
    if (!root || roots.length > 1) return yield* failure("unsupported_surface", "roots");
    const imported =
      source.kind === "revision"
        ? yield* projectFolder(threadId).pipe(
            Effect.flatMap((cwd) => attempt(() => importRevision(cwd, source.commit, blobs))),
          )
        : yield* checkpointSource(threadId, source).pipe(
            Effect.flatMap(({ cwd, ref }) => attempt(() => importCheckpoint(cwd, ref, blobs))),
          );
    const { base, entries, withheld } = imported;
    const treeDigest = yield* attempt(() => blobs.put(baseBytes(base)));
    const content: ManifestContent = {
      workspaceId,
      revision: 1,
      policyRevision,
      checkpointId: source.kind === "checkpoint" ? source.checkpointId : null,
      bases: [{ root, commit: base.commit, treeDigest }],
      entries,
      ...withheldFields([withheld]),
    };
    const snapshot: ComputeSnapshotManifest = {
      ...content,
      digest: yield* attempt(() => blobs.put(manifestBytes(content))),
      verifiedAtMs: yield* Clock.currentTimeMillis,
    };
    const workspace = yield* restore(access, snapshot);
    yield* written(yield* storage(store.snapshots.insert(snapshot)));
    return workspace;
  });

  const capture = Effect.fn("ComputeWorkspaces.capture")(function* (
    access: ComputeWorkspaceAccess,
    { exceptions }: ComputeCaptureInput,
  ) {
    const { workspaceId, roots, policyRevision } = access;
    const { value: workspace } = yield* required(
      yield* storage(store.workspaces.get(workspaceId)),
      "workspace",
    );
    const revision = workspace.revision + 1;
    const result = yield* access.request({
      kind: "capture",
      revision,
      ...(exceptions ? { exceptions } : {}),
    });
    if (result.kind === "approval") return result.exceptions;
    if (result.kind !== "manifest") return yield* failure("snapshot_mismatch", "protocol");
    yield* download(access, [result.digest]);
    const manifest = yield* attempt(async () => readManifest(await blobs.read(result.digest)));
    if (
      manifest.workspaceId !== workspaceId ||
      manifest.revision !== revision ||
      manifest.policyRevision !== policyRevision ||
      fingerprint(manifest.bases.map(({ root }) => root)) !== fingerprint(roots)
    )
      return yield* failure("snapshot_mismatch", "workspace");
    yield* contents(manifest, (ids) => download(access, ids));
    yield* attempt(async () => {
      for (const { value } of manifest.entries)
        if (value.kind === "file" && (await blobs.size(value.digest)) !== value.sizeBytes)
          throw failure("snapshot_mismatch", "digest");
    });
    return { ...manifest, digest: result.digest, verifiedAtMs: yield* Clock.currentTimeMillis };
  });

  /** The approved repository must already be a project here. Nothing is cloned or fetched. */
  const skillRepository = Effect.fn("ComputeWorkspaces.skillRepository")(function* (
    source: ComputeSkillSource,
  ) {
    const wanted = normalizeGitRemoteUrl(source.repository);
    for (const { workspaceRoot } of yield* storage(projects.list())) {
      const identity = yield* identities.resolve(workspaceRoot);
      if (identity && [identity.canonicalKey, identity.origin?.canonicalKey].includes(wanted))
        return workspaceRoot;
    }
    return yield* failure("not_found", "skill_bundle");
  });

  const disabledSkills = Effect.fn("ComputeWorkspaces.disabledSkills")(function* (
    threadId: ThreadId,
  ) {
    const thread = yield* storage(projections.getThread(threadId));
    const current = yield* storage(settings.getSettings);
    return applyThreadToolOverrides(
      resolveProjectSettings(current, thread.projectId).settings,
      thread.toolOverrides,
    ).disabledSkills;
  });

  const skillBundle = Effect.fn("ComputeWorkspaces.skillBundle")(function* (
    source: ComputeSkillSource,
    disabled: ReadonlyArray<string>,
    bound: ComputeDigest | null,
  ): Effect.fn.Return<ComputeSkillBundle, ReturnType<typeof failure>> {
    const sourceOf = ({ repository, commit, selection }: ComputeSkillSource) =>
      fingerprint({ repository, commit, selection });
    // A bound thread keeps its bundle until the grant or the binding changes.
    const current = bound ? yield* storage(store.skillBundles.get(bound)) : null;
    if (current && sourceOf(current.value) === sourceOf(source)) return current.value;
    const cwd = yield* skillRepository(source);
    const bundle = yield* Effect.tryPromise({
      try: () => buildSkillBundle(cwd, source, disabled, blobs),
      catch: (error) =>
        isFailure(error) || isRefused(error) ? error : failure("unavailable", "skill_bundle"),
    }).pipe(
      Effect.catchTags({
        SkillBundleRefused: ({ detail }) =>
          Effect.logWarning("Skill bundle refused", { detail }).pipe(
            Effect.andThen(Effect.fail(failure("invalid_request", "skill_bundle"))),
          ),
      }),
    );
    if (!(yield* storage(store.skillBundles.get(bundle.digest))))
      yield* storage(store.skillBundles.insert(bundle));
    return bundle;
  });

  const installSkills = Effect.fn("ComputeWorkspaces.installSkills")(function* (
    access: ComputeWorkspaceAccess,
    bundle: ComputeSkillBundle,
  ) {
    const install = access.request({ kind: "installSkills", manifest: bundle.digest });
    const result = yield* install.pipe(
      // The worker checks what it has installed first, and only then asks for content.
      Effect.catchIf(
        (error) => error.code === "snapshot_mismatch",
        () =>
          upload(access, [bundle.digest, ...bundle.files.map((file) => file.digest)]).pipe(
            Effect.andThen(install),
          ),
      ),
    );
    if (result.kind !== "ack") return yield* failure("snapshot_mismatch", "skill_bundle");
  });

  // Files stay for the life of a sandbox, so each is asked about once.
  const attached = new Set<string>();

  const attachFile = Effect.fn("ComputeWorkspaces.attachFile")(function* (
    access: ComputeWorkspaceAccess,
    file: string,
  ) {
    const name = path.basename(file);
    const key = [access.target.targetId, access.target.generation, name].join("/");
    if (attached.has(key)) return;
    const { size } = yield* fileSystem
      .stat(file)
      .pipe(Effect.mapError(() => failure("not_found", "digest")));
    const sizeBytes = Number(size);
    const digest = yield* attempt(() => hashFile(file));
    const place = access.request({ kind: "attach", name, digest, sizeBytes });
    const isMissing = (error: { readonly code: string }) => error.code === "snapshot_mismatch";
    yield* place.pipe(
      Effect.catchIf(isMissing, () =>
        send(access, digest, file, sizeBytes).pipe(Effect.andThen(place)),
      ),
      // A capture at the same time clears what is only half sent.
      Effect.retry({ times: 2, while: isMissing }),
    );
    attached.add(key);
  });

  const attach = Effect.fn("ComputeWorkspaces.attach")(function* (
    access: ComputeWorkspaceAccess,
    attachment: ChatAttachment,
  ) {
    const file = resolveAttachmentPath({ attachmentsDir, attachment });
    if (!file) return yield* failure("not_found", "digest");
    yield* attachFile(access, file);
    const extracted = yield* resolveExtractedTextPath(file).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
    );
    if (extracted) yield* attachFile(access, extracted);
  });

  const context = Effect.fn("ComputeWorkspaces.context")(function* (
    access: ComputeWorkspaceAccess,
    binding: ComputeBinding,
  ) {
    const instructions = yield* readInstructions(access);
    // A run record names these by digest, so the text has to outlive the worker.
    if (instructions) yield* attempt(() => blobs.put(Buffer.from(instructions, "utf8")));
    if (!access.skills) return { instructions, skillIndex: "", skillDigest: null };
    const disabled = yield* disabledSkills(access.threadId);
    const bundle = yield* skillBundle(access.skills, disabled, binding.skillDigest);
    yield* installSkills(access, bundle);
    const index = yield* attempt(() => skillIndex(bundle, disabled, blobs));
    return { instructions, skillIndex: index, skillDigest: bundle.digest };
  });

  return ComputeWorkspaces.of({ prepare, capture, restore, attach, context });
});

export const layer = Layer.effect(ComputeWorkspaces, make);
