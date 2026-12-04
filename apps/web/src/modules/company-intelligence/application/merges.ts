import { createHash } from "node:crypto";
import { z } from "zod";
import type {
  MergeDependencies,
  MergeManifest,
  MergePreview,
  MergeState,
  MergeTransaction,
} from "../domain/merge-types";
import { dateBounds } from "../domain/signal-policy";
import type { FinancingRow, SignalDetail } from "../domain/signal-types";
import { type Actor, CompanyError, fields } from "../domain/types";

const uuid = z.uuid().transform((value) => value.toLowerCase());
const reason = z.string().trim().min(1).max(1000);
const version = z.number().int().positive();
const companies = { sourceCompanyId: uuid, survivorCompanyId: uuid };
const previewSchema = z.object(companies).strict();
const mergeSchema = z
  .object({
    ...companies,
    requestId: uuid,
    expectedSourceVersion: version,
    expectedSurvivorVersion: version,
    digest: z.string().regex(/^[a-f0-9]{64}$/),
    reason,
    decisions: z
      .array(
        z
          .object({ field: z.enum(fields), overrideId: uuid.nullable() })
          .strict(),
      )
      .max(fields.length),
    duplicateReason: reason.optional(),
  })
  .strict();
function parse<T>(schema: z.ZodType<T>, raw: unknown): T {
  const parsed = schema.safeParse(raw);
  if (!parsed.success)
    throw new CompanyError(
      "invalid",
      parsed.error.issues
        .map((issue) => `${issue.path.join(".")}: ${issue.message}`)
        .join("; "),
    );
  return parsed.data;
}
function admin(actor: Actor) {
  if (actor.role !== "admin")
    throw new CompanyError(
      "forbidden",
      "Administrator membership is required to merge companies",
    );
}
// Record order is not identity. Stable encoding also covers reports and other children
// whose changes do not increment the company version.
function canonical(value: unknown): unknown {
  if (Array.isArray(value))
    return value
      .map(canonical)
      .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, item]) => [key, canonical(item)]),
    );
  return value;
}
function latest(detail: SignalDetail) {
  const revision = [...detail.revisions].sort(
    (a, b) => b.revision - a.revision,
  )[0];
  if (!revision || revision.revision !== detail.signal.version)
    throw new CompanyError(
      "conflict",
      "Signal revision history is unavailable",
    );
  return revision;
}
function activePins(state: MergeState) {
  const result = new Map(
    state.overrides.filter((pin) => pin.active).map((pin) => [pin.field, pin]),
  );
  if (result.size !== state.overrides.filter((pin) => pin.active).length)
    throw new CompanyError(
      "conflict",
      "Company has conflicting active overrides; resolve them before merging",
    );
  return result;
}
async function load(
  tx: MergeTransaction,
  actor: Actor,
  sourceId: string,
  survivorId: string,
) {
  if (sourceId === survivorId)
    throw new CompanyError("invalid", "Choose two different companies");
  const source = await tx.mergeState(sourceId);
  const survivor = await tx.mergeState(survivorId);
  if (
    !source ||
    !survivor ||
    source.company.firmId !== actor.firmId ||
    survivor.company.firmId !== actor.firmId
  )
    throw new CompanyError("not_found", "Active companies not found");
  const sourceSignals = await tx.listSignals(sourceId);
  const survivorSignals = await tx.listSignals(survivorId);
  const sourceFinancing = await tx.financingHistory(sourceId, {});
  const survivorFinancing = await tx.financingHistory(survivorId, {});
  for (const detail of [...sourceSignals, ...survivorSignals]) latest(detail);
  const before = {
    source: {
      state: source,
      signals: sourceSignals,
      financing: sourceFinancing,
    },
    survivor: {
      state: survivor,
      signals: survivorSignals,
      financing: survivorFinancing,
    },
  };
  const sourcePins = activePins(source);
  const survivorPins = activePins(survivor);
  const overrideConflicts: MergePreview["overrideConflicts"] = [];
  for (const field of fields) {
    const sourcePin = sourcePins.get(field);
    const survivorPin = survivorPins.get(field);
    if (sourcePin && survivorPin)
      overrideConflicts.push({
        field,
        source: sourcePin,
        survivor: survivorPin,
        sourceValue:
          source.assertions.find((fact) => fact.id === sourcePin.assertionId)
            ?.value ?? null,
        survivorValue:
          survivor.assertions.find(
            (fact) => fact.id === survivorPin.assertionId,
          )?.value ?? null,
        sourceAssertion:
          source.assertions.find((fact) => fact.id === sourcePin.assertionId) ??
          null,
        survivorAssertion:
          survivor.assertions.find(
            (fact) => fact.id === survivorPin.assertionId,
          ) ?? null,
      });
  }
  const duplicateSignals = sourceSignals.flatMap((detail) =>
    survivorSignals
      .filter(
        (candidate) =>
          detail.signal.duplicateKey === candidate.signal.duplicateKey,
      )
      .map((candidate) => ({
        sourceSignalId: detail.signal.id,
        survivorSignalId: candidate.signal.id,
        title: latest(detail).payload.title,
      })),
  );
  const preview: MergePreview = {
    source: source.company,
    survivor: survivor.company,
    digest: createHash("sha256")
      .update(JSON.stringify(canonical(before)))
      .digest("hex"),
    counts: {
      assertions: source.assertions.length,
      overrides: source.overrides.length,
      signals: sourceSignals.length,
      revisions: sourceSignals.reduce(
        (count, detail) => count + detail.revisions.length,
        0,
      ),
      financing: sourceFinancing.length,
      reports: source.reports.length,
      transfers: source.transfers.length,
      auditEvents: source.audits.length,
      redirects: source.redirects.length,
      jobs: source.durable?.jobs.length ?? 0,
      ingestionOutcomes: source.durable?.outcomes.length ?? 0,
      publications: source.durable?.publications.length ?? 0,
    },
    overrideConflicts,
    duplicateSignals,
  };
  return { preview, before, sourceSignals, sourcePins, survivorPins };
}
export function createCompanyMergesService({
  repository,
  clock,
}: MergeDependencies) {
  return {
    async preview(actor: Actor, raw: unknown): Promise<MergePreview> {
      admin(actor);
      const input = parse(previewSchema, raw);
      return repository.read(
        actor,
        async (tx) =>
          (
            await load(
              tx,
              actor,
              input.sourceCompanyId,
              input.survivorCompanyId,
            )
          ).preview,
      );
    },
    async merge(
      actor: Actor,
      raw: unknown,
    ): Promise<{ survivorCompanyId: string; mergeId: string }> {
      admin(actor);
      const input = parse(mergeSchema, raw);
      return repository.write(
        actor,
        input.requestId,
        JSON.stringify({ action: "mergeCompanies", ...input }),
        async (tx) => {
          const loaded = await load(
            tx,
            actor,
            input.sourceCompanyId,
            input.survivorCompanyId,
          );
          const { preview } = loaded;
          if (
            input.expectedSourceVersion !== preview.source.version ||
            input.expectedSurvivorVersion !== preview.survivor.version ||
            input.digest !== preview.digest
          )
            throw new CompanyError(
              "conflict",
              "Company records have changed; review a fresh merge preview",
            );
          const decisions = new Map(
            input.decisions.map((decision) => [decision.field, decision]),
          );
          if (
            decisions.size !== input.decisions.length ||
            decisions.size !== preview.overrideConflicts.length
          )
            throw new CompanyError(
              "invalid",
              "Choose exactly one decision for each conflicting override field",
            );
          for (const conflict of preview.overrideConflicts) {
            const decision = decisions.get(conflict.field);
            if (
              !decision ||
              (decision.overrideId !== null &&
                decision.overrideId !== conflict.source.id &&
                decision.overrideId !== conflict.survivor.id)
            )
              throw new CompanyError(
                "invalid",
                "Choose an override from the preview, or release both overrides",
              );
          }
          if (preview.duplicateSignals.length && !input.duplicateReason)
            throw new CompanyError(
              "conflict",
              "Matching signals will remain distinct; provide a duplicate reason acknowledging these candidates",
            );
          const now = clock.now();
          const mergeId = clock.id().toLowerCase();
          await tx.mergeFacts(
            input.sourceCompanyId,
            input.survivorCompanyId,
            input.decisions,
          );
          const signalRevisions: {
            signalId: string;
            previousRevisionId: string;
            revisionId: string;
            version: number;
          }[] = [];
          for (const detail of loaded.sourceSignals) {
            const previous = latest(detail);
            const revision = {
              ...previous,
              id: clock.id().toLowerCase(),
              companyId: input.survivorCompanyId,
              revision: detail.signal.version + 1,
              material: true,
              reason: input.reason,
              createdBy: actor.userId,
              createdAt: now,
            };
            await tx.replaceFinancing(
              input.sourceCompanyId,
              detail.signal.id,
              null,
            );
            await tx.moveSignal(
              input.sourceCompanyId,
              {
                ...detail.signal,
                companyId: input.survivorCompanyId,
                version: revision.revision,
                updatedAt: now,
              },
              input.survivorCompanyId,
              detail.signal.version,
            );
            await tx.appendRevision(revision);
            const { payload } = revision;
            let row: FinancingRow | null = null;
            if (
              payload.financing &&
              (payload.status === "unreviewed" || payload.status === "verified")
            )
              row = {
                firmId: actor.firmId,
                companyId: input.survivorCompanyId,
                signalId: detail.signal.id,
                revisionId: revision.id,
                title: payload.title,
                ...payload.financing,
                ...dateBounds(payload.eventDate),
                eventDate: payload.eventDate,
                status: payload.status,
                createdAt: now,
              };
            await tx.replaceFinancing(
              input.survivorCompanyId,
              detail.signal.id,
              row,
            );
            await tx.insertTransfer({
              id: clock.id().toLowerCase(),
              firmId: actor.firmId,
              signalId: detail.signal.id,
              title: payload.title,
              fromCompanyId: input.sourceCompanyId,
              toCompanyId: input.survivorCompanyId,
              fromCompanyName: preview.source.name,
              toCompanyName: preview.survivor.name,
              reason: input.reason,
              createdBy: actor.userId,
              createdAt: now,
            });
            signalRevisions.push({
              signalId: detail.signal.id,
              previousRevisionId: previous.id,
              revisionId: revision.id,
              version: revision.revision,
            });
          }
          await tx.bumpVersion(
            input.sourceCompanyId,
            input.expectedSourceVersion,
            now,
          );
          await tx.bumpVersion(
            input.survivorCompanyId,
            input.expectedSurvivorVersion,
            now,
          );
          const selectedOverrides = fields.flatMap((field) => {
            const decision = decisions.get(field);
            const selected = decision
              ? decision.overrideId
              : (loaded.survivorPins.get(field)?.id ??
                loaded.sourcePins.get(field)?.id ??
                null);
            return selected ? [{ field, overrideId: selected }] : [];
          });
          const manifest: MergeManifest = {
            id: mergeId,
            firmId: actor.firmId,
            sourceCompanyId: input.sourceCompanyId,
            survivorCompanyId: input.survivorCompanyId,
            actorId: actor.userId,
            reason: input.reason,
            digest: input.digest,
            decisions: input.decisions,
            duplicateReason: input.duplicateReason ?? null,
            before: loaded.before,
            after: {
              selectedOverrides,
              signalRevisions,
              sourceVersion: preview.source.version + 1,
              survivorVersion: preview.survivor.version + 1,
            },
            createdAt: now,
          };
          await tx.insertMerge(manifest);
          await tx.retireCompany(
            input.sourceCompanyId,
            input.survivorCompanyId,
            mergeId,
            now,
          );
          const auditDetail = {
            mergeId,
            sourceCompanyId: input.sourceCompanyId,
            survivorCompanyId: input.survivorCompanyId,
            reason: input.reason,
            decisions: input.decisions,
            duplicateReason: input.duplicateReason ?? null,
            counts: preview.counts,
            digest: preview.digest,
          };
          for (const [companyId, action] of [
            [input.sourceCompanyId, "company.merged.out"],
            [input.survivorCompanyId, "company.merged.in"],
          ] as const)
            await tx.appendAudit({
              id: clock.id().toLowerCase(),
              firmId: actor.firmId,
              companyId,
              actorId: actor.userId,
              action,
              detail: auditDetail,
              createdAt: now,
            });
          return { survivorCompanyId: input.survivorCompanyId, mergeId };
        },
      );
    },
  };
}
