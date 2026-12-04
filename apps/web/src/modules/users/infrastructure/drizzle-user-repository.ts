import { DuplicateUserEmailError } from "../domain/errors";
import type { UserRepository } from "../domain/user-repository";
import { database } from "./database";
import { users } from "./schema";

export function createDrizzleUserRepository(): UserRepository {
  return {
    async create({ email }) {
      const [user] = await database
        .insert(users)
        .values({ email })
        .onConflictDoNothing({ target: users.email })
        .returning();
      if (!user) throw new DuplicateUserEmailError(email);
      return user;
    },
  };
}
