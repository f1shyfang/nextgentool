import { z } from "zod";
import type { JobsDependencies } from "../domain/jobs-types";
import { type Actor, CompanyError } from "../domain/types";

const uuid = z.uuid().transform((v) => v.toLowerCase());
const enqueue = z.object({ requestId: uuid }).strict();
const replay = enqueue
  .extend({
    expectedVersion: z.number().int().positive(),
    reason: z.string().trim().min(1).max(1000),
  })
  .strict();
function parse<T>(schema: z.ZodType<T>, raw: unknown): T {
  const value = schema.safeParse(raw);
  if (!value.success)
    throw new CompanyError("invalid", "Invalid refresh request");
  return value.data;
}
function admin(actor: Actor) {
  if (actor.role !== "admin")
    throw new CompanyError("forbidden", "Administrator membership is required");
}
export function createDurableJobsService({
  repository,
  clock,
  enabled,
}: JobsDependencies) {
  return {
    async workspace(actor: Actor, companyId: string) {
      admin(actor);
      return {
        enabled,
        ...(await repository.workspace(actor, parse(uuid, companyId))),
      };
    },
    async enqueue(actor: Actor, companyId: string, raw: unknown) {
      admin(actor);
      if (!enabled)
        throw new CompanyError(
          "unavailable",
          "Fixture refresh jobs are disabled",
        );
      const id = parse(uuid, companyId),
        input = parse(enqueue, raw);
      return repository.enqueue(
        actor,
        id,
        input.requestId,
        JSON.stringify(["enqueue", id]),
        clock.now(),
      );
    },
    async replay(actor: Actor, companyId: string, jobId: string, raw: unknown) {
      admin(actor);
      if (!enabled)
        throw new CompanyError(
          "unavailable",
          "Fixture refresh jobs are disabled",
        );
      const id = parse(uuid, companyId),
        jid = parse(uuid, jobId),
        input = parse(replay, raw);
      return repository.replay(
        actor,
        id,
        jid,
        input.expectedVersion,
        input.reason,
        input.requestId,
        JSON.stringify([
          "replay",
          id,
          jid,
          input.expectedVersion,
          input.reason,
        ]),
        clock.now(),
      );
    },
  };
}
