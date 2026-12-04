import { z } from "zod";
import { dateBounds } from "../domain/signal-policy";
import type {
  ReassociationPreview,
  ReviewDependencies,
  ReviewTransaction,
  ReviewWorkspace,
  SignalReport,
} from "../domain/signal-review-types";
import type { FinancingRow, SignalDetail } from "../domain/signal-types";
import { type Actor, CompanyError } from "../domain/types";

const uuid = z.uuid().transform((value) => value.toLowerCase());
const reason = z.string().trim().min(1).max(1000);
const version = z.number().int().positive();
const reportSchema = z
  .object({
    requestId: uuid,
    expectedSignalVersion: version,
    kind: z.enum(["incorrect_company", "duplicate", "unreliable"]),
    reason,
  })
  .strict();
const resolutionSchema = z
  .object({
    requestId: uuid,
    expectedReportVersion: version,
    status: z.enum(["resolved", "dismissed"]),
    reason,
  })
  .strict();
const previewSchema = z.object({ targetCompanyId: uuid }).strict();
const moveSchema = z
  .object({
    requestId: uuid,
    targetCompanyId: uuid,
    expectedCompanyVersion: version,
    expectedTargetCompanyVersion: version,
    expectedSignalVersion: version,
    reason,
    duplicateReason: reason.optional(),
  })
  .strict();
function parse<T>(schema: z.ZodType<T>, raw: unknown): T {
  const result = schema.safeParse(raw);
  if (!result.success)
    throw new CompanyError(
      "invalid",
      result.error.issues
        .map((issue) => `${issue.path.join(".")}: ${issue.message}`)
        .join("; "),
    );
  return result.data;
}
function writer(actor: Actor) {
  if (actor.role !== "contributor" && actor.role !== "admin")
    throw new CompanyError("forbidden", "Contributor membership is required");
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
async function company(tx: ReviewTransaction, id: string) {
  const value = await tx.getCompany(id);
  if (!value) throw new CompanyError("not_found", "Company not found");
  return value;
}
async function signal(
  tx: ReviewTransaction,
  companyId: string,
  signalId: string,
) {
  const value = await tx.getSignal(companyId, signalId);
  if (!value)
    throw new CompanyError(
      "not_found",
      "Signal not found at this company; reload the company timeline",
    );
  return value;
}
async function workspace(
  tx: ReviewTransaction,
  companyId: string,
): Promise<ReviewWorkspace> {
  await company(tx, companyId);
  return {
    reports: await tx.listReports(companyId),
    transfers: await tx.listTransfers(companyId),
  };
}
async function preview(
  tx: ReviewTransaction,
  companyId: string,
  signalId: string,
  targetId: string,
): Promise<ReassociationPreview> {
  if (companyId === targetId)
    throw new CompanyError("invalid", "Choose a different company");
  const source = await company(tx, companyId);
  const target = await company(tx, targetId);
  const detail = await signal(tx, companyId, signalId);
  const revision = latest(detail);
  const duplicate = await tx.findDuplicate(
    targetId,
    detail.signal.duplicateKey,
    signalId,
  );
  return {
    sourceCompany: {
      id: source.id,
      name: source.name,
      version: source.version,
    },
    targetCompany: {
      id: target.id,
      name: target.name,
      version: target.version,
    },
    signalId,
    signalVersion: detail.signal.version,
    revisionId: revision.id,
    title: revision.payload.title,
    hasFinancing: Boolean(
      revision.payload.financing &&
        ["unreviewed", "verified"].includes(revision.payload.status),
    ),
    duplicateSignalId: duplicate?.id ?? null,
  };
}
export function createSignalReviewsService({
  repository,
  clock,
}: ReviewDependencies) {
  async function audit(
    tx: ReviewTransaction,
    actor: Actor,
    companyId: string,
    action: string,
    detail: Record<string, unknown>,
    now: string,
  ) {
    await tx.appendAudit({
      id: clock.id().toLowerCase(),
      firmId: actor.firmId,
      companyId,
      actorId: actor.userId,
      action,
      detail,
      createdAt: now,
    });
  }
  return {
    async workspace(actor: Actor, companyId: string): Promise<ReviewWorkspace> {
      companyId = parse(uuid, companyId);
      return repository.read(actor, (tx) => workspace(tx, companyId));
    },
    async report(
      actor: Actor,
      companyId: string,
      signalId: string,
      raw: unknown,
    ): Promise<ReviewWorkspace> {
      writer(actor);
      companyId = parse(uuid, companyId);
      signalId = parse(uuid, signalId);
      const input = parse(reportSchema, raw);
      return repository.write(
        actor,
        input.requestId,
        JSON.stringify({
          action: "reportSignal",
          companyId,
          signalId,
          ...input,
        }),
        async (tx) => {
          await company(tx, companyId);
          const detail = await signal(tx, companyId, signalId);
          if (detail.signal.version !== input.expectedSignalVersion)
            throw new CompanyError("conflict", "Signal version has changed");
          const revision = latest(detail);
          const now = clock.now();
          const report: SignalReport = {
            id: clock.id().toLowerCase(),
            firmId: actor.firmId,
            companyId,
            signalId,
            revisionId: revision.id,
            title: revision.payload.title,
            kind: input.kind,
            reason: input.reason,
            status: "open",
            version: 1,
            createdBy: actor.userId,
            createdAt: now,
            resolutionReason: null,
            resolvedBy: null,
            resolvedAt: null,
          };
          await tx.insertReport(report);
          await audit(
            tx,
            actor,
            companyId,
            "signal.reported",
            {
              reportId: report.id,
              signalId,
              revisionId: revision.id,
              kind: report.kind,
              reason: report.reason,
            },
            now,
          );
          return workspace(tx, companyId);
        },
      );
    },
    async resolveReport(
      actor: Actor,
      companyId: string,
      reportId: string,
      raw: unknown,
    ): Promise<ReviewWorkspace> {
      writer(actor);
      companyId = parse(uuid, companyId);
      reportId = parse(uuid, reportId);
      const input = parse(resolutionSchema, raw);
      return repository.write(
        actor,
        input.requestId,
        JSON.stringify({
          action: "resolveSignalReport",
          companyId,
          reportId,
          ...input,
        }),
        async (tx) => {
          await company(tx, companyId);
          const report = await tx.getReport(companyId, reportId);
          if (!report)
            throw new CompanyError("not_found", "Signal report not found");
          if (
            report.version !== input.expectedReportVersion ||
            report.status !== "open"
          )
            throw new CompanyError(
              "conflict",
              "Report has already changed; reload reports",
            );
          let resolutionRevisionId: string | null = null;
          if (input.status === "resolved") {
            let detail = await tx.getSignal(companyId, report.signalId);
            const visited = new Set<string>([companyId]);
            const pending = [companyId];
            while (!detail && pending.length) {
              const current = pending.shift();
              if (!current) break;
              // Transfer endpoints retain historical IDs, including members of a merged company cohort.
              for (const transfer of await tx.listTransfers(current)) {
                if (
                  transfer.signalId !== report.signalId ||
                  visited.has(transfer.toCompanyId)
                )
                  continue;
                visited.add(transfer.toCompanyId);
                detail = await tx.getSignal(
                  transfer.toCompanyId,
                  report.signalId,
                );
                if (detail) break;
                pending.push(transfer.toCompanyId);
              }
            }
            if (!detail)
              throw new CompanyError(
                "conflict",
                "Reload the current company association before resolving this report",
              );
            resolutionRevisionId = latest(detail).id;
            if (resolutionRevisionId === report.revisionId)
              throw new CompanyError(
                "conflict",
                "Correct or reassociate the reported signal before resolving this report",
              );
          }
          const now = clock.now();
          await tx.saveReport(
            {
              ...report,
              status: input.status,
              version: report.version + 1,
              resolutionReason: input.reason,
              resolvedBy: actor.userId,
              resolvedAt: now,
            },
            input.expectedReportVersion,
          );
          await audit(
            tx,
            actor,
            companyId,
            `signal.report.${input.status}`,
            {
              reportId,
              signalId: report.signalId,
              reportedRevisionId: report.revisionId,
              resolutionRevisionId,
              reason: input.reason,
            },
            now,
          );
          return workspace(tx, companyId);
        },
      );
    },
    async preview(
      actor: Actor,
      companyId: string,
      signalId: string,
      raw: unknown,
    ): Promise<ReassociationPreview> {
      companyId = parse(uuid, companyId);
      signalId = parse(uuid, signalId);
      const input = parse(previewSchema, raw);
      return repository.read(actor, (tx) =>
        preview(tx, companyId, signalId, input.targetCompanyId),
      );
    },
    async reassociate(
      actor: Actor,
      companyId: string,
      signalId: string,
      raw: unknown,
    ): Promise<{ targetCompanyId: string }> {
      writer(actor);
      companyId = parse(uuid, companyId);
      signalId = parse(uuid, signalId);
      const input = parse(moveSchema, raw);
      return repository.write(
        actor,
        input.requestId,
        JSON.stringify({
          action: "reassociateSignal",
          companyId,
          signalId,
          ...input,
        }),
        async (tx) => {
          const checked = await preview(
            tx,
            companyId,
            signalId,
            input.targetCompanyId,
          );
          if (
            checked.sourceCompany.version !== input.expectedCompanyVersion ||
            checked.targetCompany.version !==
              input.expectedTargetCompanyVersion ||
            checked.signalVersion !== input.expectedSignalVersion
          )
            throw new CompanyError(
              "conflict",
              "Company or signal version has changed; review a fresh reassociation preview",
            );
          if (checked.duplicateSignalId && !input.duplicateReason)
            throw new CompanyError(
              "conflict",
              "A matching signal exists at the destination; provide a duplicate reason to keep a distinct event",
            );
          const detail = await signal(tx, companyId, signalId);
          const previous = latest(detail);
          const now = clock.now();
          const revision = {
            ...previous,
            id: clock.id().toLowerCase(),
            companyId: input.targetCompanyId,
            revision: detail.signal.version + 1,
            material: true,
            reason: input.reason,
            createdBy: actor.userId,
            createdAt: now,
          };
          await tx.replaceFinancing(companyId, signalId, null);
          await tx.moveSignal(
            companyId,
            {
              ...detail.signal,
              companyId: input.targetCompanyId,
              version: revision.revision,
              updatedAt: now,
            },
            input.targetCompanyId,
            input.expectedSignalVersion,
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
              companyId: input.targetCompanyId,
              signalId,
              revisionId: revision.id,
              title: payload.title,
              ...payload.financing,
              ...dateBounds(payload.eventDate),
              eventDate: payload.eventDate,
              status: payload.status,
              createdAt: now,
            };
          await tx.replaceFinancing(input.targetCompanyId, signalId, row);
          const transfer = {
            id: clock.id().toLowerCase(),
            firmId: actor.firmId,
            signalId,
            title: previous.payload.title,
            fromCompanyId: companyId,
            toCompanyId: input.targetCompanyId,
            fromCompanyName: checked.sourceCompany.name,
            toCompanyName: checked.targetCompany.name,
            reason: input.reason,
            createdBy: actor.userId,
            createdAt: now,
          };
          await tx.insertTransfer(transfer);
          const auditDetail = {
            transferId: transfer.id,
            signalId,
            fromCompanyId: companyId,
            toCompanyId: input.targetCompanyId,
            previousRevisionId: previous.id,
            revisionId: revision.id,
            reason: input.reason,
            duplicateReason: input.duplicateReason ?? null,
          };
          await audit(
            tx,
            actor,
            companyId,
            "signal.reassociated.out",
            auditDetail,
            now,
          );
          await audit(
            tx,
            actor,
            input.targetCompanyId,
            "signal.reassociated.in",
            auditDetail,
            now,
          );
          await tx.bumpVersion(companyId, input.expectedCompanyVersion, now);
          await tx.bumpVersion(
            input.targetCompanyId,
            input.expectedTargetCompanyVersion,
            now,
          );
          return { targetCompanyId: input.targetCompanyId };
        },
      );
    },
  };
}
