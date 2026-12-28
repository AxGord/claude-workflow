// Which claude.ai account a cloud session started from this process would use, as an opaque mark: enough to see that the
// account changed, and nothing that names it. Claude Code keeps the account in its user config (`oauthAccount`), an internal
// record read and never written; a missing or renamed field means "not known", and nothing is started then.
import { createHash } from "node:crypto";
import fs from "node:fs";
import { ClaudeFolderTrust } from "./claude-trust.js";

/** The mark of the account signed in under `env`'s Claude config; undefined when it is not known. */
export function accountMark(env: NodeJS.ProcessEnv = process.env): string | undefined {
  // a token in the environment wins over the signed-in account, and says nothing of whose it is
  if (env.CLAUDE_CODE_OAUTH_TOKEN || env.ANTHROPIC_API_KEY || env.ANTHROPIC_AUTH_TOKEN)
    return undefined;
  let account: { accountUuid?: unknown; organizationUuid?: unknown } | null | undefined;
  try {
    const config = JSON.parse(fs.readFileSync(new ClaudeFolderTrust(env).file, "utf8")) as {
      oauthAccount?: typeof account;
    } | null;
    account = config?.oauthAccount;
  } catch {
    return undefined;
  }
  const { accountUuid: id, organizationUuid: org } = account ?? {};
  if (typeof id !== "string" || id === "") return undefined;
  return createHash("sha256")
    .update(`cloud-account\0${id}\0${typeof org === "string" ? org : ""}`)
    .digest("hex")
    .slice(0, 12);
}
