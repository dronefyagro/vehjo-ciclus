import type { SessionUser, UserRole } from "./access-control";

export type SessionAuthorization = SessionUser & { sessionVersion: string };
export type CurrentAuthorization = { username: string; role: UserRole; active: boolean; sessionVersion: string };

export function sessionIsCurrent(session: SessionAuthorization, current: CurrentAuthorization | null | undefined) {
  return !!current
    && current.active
    && current.username.toLocaleLowerCase("pt-BR") === session.username.toLocaleLowerCase("pt-BR")
    && current.role === session.role
    && current.sessionVersion === session.sessionVersion;
}
