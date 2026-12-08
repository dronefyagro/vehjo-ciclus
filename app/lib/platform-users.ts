import "server-only";
import { promisify } from "node:util";
import { randomBytes, scrypt as scryptCallback } from "node:crypto";
import { getAccessToken } from "./google-sheets";
import { readSheetRowsPaginated } from "./sheet-pagination";
import { isUserRole, sha256Hex, type SignedSessionUser } from "./auth";
import { USER_RECORD_KIND, type SessionUser, type UserRole } from "./access-control";
import { latestUserRows } from "./platform-user-records";
import { matchesRecoveryPassword, matchesStoredPassword } from "./platform-password";

const scrypt = promisify(scryptCallback);
const DEFAULT_USER = "dronefyagro";

const configuredRecoveryHash = () => {
  const hash = process.env.CICLUS_ADMIN_PASSWORD_SHA256?.trim().toLowerCase() ?? "";
  return /^[a-f0-9]{64}$/.test(hash) ? hash : "";
};

export type StoredPlatformUser = SessionUser & {
  salt: string;
  passwordHash: string;
  active: boolean;
  createdAt: string;
  updatedAt: string;
  source: "bootstrap" | "sheets";
  sessionVersion: string;
};

const sessionVersion = (user: Pick<StoredPlatformUser, "username" | "role" | "active" | "updatedAt" | "passwordHash">) => sha256Hex([user.username.toLocaleLowerCase("pt-BR"), user.role, user.active ? "1" : "0", user.updatedAt, user.passwordHash].join("|"));

async function configurationRows() {
  const spreadsheetId = process.env.GOOGLE_SHEETS_ID;
  if (!spreadsheetId) return [];
  const token = await getAccessToken();
  const result = await readSheetRowsPaginated(spreadsheetId, { authorization: `Bearer ${token}` }, "Configurações", "A", "J", 2);
  if (result.partial) throw new Error("A lista de usuários excede o limite defensivo de leitura.");
  return result.rows;
}

export async function getPlatformUsers(): Promise<StoredPlatformUser[]> {
  const latest = new Map<string, StoredPlatformUser>();
  const storedRows = await configurationRows();
  for (const row of latestUserRows(storedRows, USER_RECORD_KIND)) {
    if (!isUserRole(row[3])) continue;
    const key = row[1].toLocaleLowerCase("pt-BR");
    const base = {
      username: row[1], name: row[2] || row[1], role: row[3], salt: row[4] || "", passwordHash: row[5] || "",
      active: !/^inativo$/i.test(row[6] || "Ativo"), createdAt: row[7] || "", updatedAt: row[8] || "", source: "sheets",
    } satisfies Omit<StoredPlatformUser, "sessionVersion">;
    const candidate: StoredPlatformUser = { ...base, sessionVersion: sessionVersion(base) };
    latest.set(key, candidate);
  }
  const bootstrapUsername = process.env.CICLUS_ACCESS_USER?.trim() || DEFAULT_USER;
  const recoveryHash = configuredRecoveryHash();
  if (recoveryHash && !latest.has(bootstrapUsername.toLocaleLowerCase("pt-BR"))) {
    const base = {
      username: bootstrapUsername, name: "Dronefy Agro", role: "admin", salt: "", passwordHash: recoveryHash,
      active: true, createdAt: "Conta inicial", updatedAt: "", source: "bootstrap",
    } satisfies Omit<StoredPlatformUser, "sessionVersion">;
    latest.set(bootstrapUsername.toLocaleLowerCase("pt-BR"), { ...base, sessionVersion: sessionVersion(base) });
  }
  return [...latest.values()];
}

export async function verifyPlatformUser(username: string, password: string): Promise<SignedSessionUser | null> {
  const requestedUsername = username.trim().toLocaleLowerCase("pt-BR");
  const bootstrapUsername = process.env.CICLUS_ACCESS_USER?.trim() || DEFAULT_USER;
  const recoveryUsernames = new Set([DEFAULT_USER, bootstrapUsername].map((value) => value.toLocaleLowerCase("pt-BR")));
  const users = await getPlatformUsers();
  const user = users.find((item) => item.username.toLocaleLowerCase("pt-BR") === requestedUsername)
    ?? (recoveryUsernames.has(requestedUsername)
      ? users.find((item) => item.username.toLocaleLowerCase("pt-BR") === bootstrapUsername.toLocaleLowerCase("pt-BR"))
      : undefined);
  if (!user?.active) return null;
  const storedPasswordMatches = await matchesStoredPassword(password, user.salt, user.passwordHash, user.source === "bootstrap");
  const recoveryHash = configuredRecoveryHash();
  const recoveryPasswordMatches = user.role === "admin"
    && recoveryUsernames.has(requestedUsername)
    && Boolean(recoveryHash)
    && matchesRecoveryPassword(password, recoveryHash);
  if (!storedPasswordMatches && !recoveryPasswordMatches) return null;
  return { username: user.username, name: user.name, role: user.role, sessionVersion: user.sessionVersion };
}

export async function passwordCredentials(password: string) {
  const salt = randomBytes(16).toString("hex");
  const hash = await scrypt(password, salt, 64) as Buffer;
  return { salt, hash: hash.toString("hex") };
}

export async function appendPlatformUser(input: { username: string; name: string; role: UserRole; password?: string; active?: boolean; createdAt?: string; actor: string; existing?: StoredPlatformUser }) {
  const spreadsheetId = process.env.GOOGLE_SHEETS_ID;
  if (!spreadsheetId) throw new Error("A fonte de dados não está configurada.");
  const token = await getAccessToken();
  const credentials = input.password
    ? await passwordCredentials(input.password)
    : input.existing?.source === "sheets" && input.existing.salt && input.existing.passwordHash
      ? { salt: input.existing.salt, hash: input.existing.passwordHash }
      : null;
  if (!credentials) throw new Error("Informe uma senha para concluir o cadastro.");
  const now = new Date().toISOString();
  const row = [USER_RECORD_KIND, input.username.trim(), input.name.trim(), input.role, credentials.salt, credentials.hash, input.active === false ? "Inativo" : "Ativo", input.createdAt || now, now, input.actor];
  const range = encodeURIComponent("'Configurações'!A:J");
  const response = await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values/${range}:append?valueInputOption=RAW&insertDataOption=INSERT_ROWS`, {
    method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ values: [row] }),
  });
  if (!response.ok) throw new Error("Não foi possível salvar o usuário.");
}

