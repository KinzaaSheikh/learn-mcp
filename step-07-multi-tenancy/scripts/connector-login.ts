// Lets stockroom_app (the Worker's least-privilege role, made by migration 0006) log in to one
// Neon branch, with a new random password, and writes its connection string to a git-ignored
// file. It prints no password and no connection string.
//
//   npm run db:connector -- .env
//       uses DATABASE_URL from .dev.vars (your dev branch, as the owner) and writes
//       CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE=... to .env, which cf dev reads
//       for the HYPERDRIVE binding (cf dev reads .env, not .dev.vars, for this one).
//
//   DATABASE_URL=<the production branch's owner string> npm run db:connector -- .env.production-connector
//       does the same on the production branch; you then give that file's value to
//       cf hyperdrive create (see NOTES.md), so the password never passes through a chat.
//
//   npm run db:connector -- .env HYPERDRIVE_ENTERPRISE_DEMO
//       the same for an enterprise company's own database: it uses
//       DATABASE_URL_HYPERDRIVE_ENTERPRISE_DEMO from .dev.vars and writes
//       CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE_ENTERPRISE_DEMO, so cf dev can
//       reach that binding too. The file keeps its other lines; only this one is replaced.
//
// Run it again any time to rotate the password; then update whatever uses the old one.
//
// Why a script and not the Neon console: resetting a password there works only for roles the
// console made, and those roles join neon_superuser and get BYPASSRLS (see migration 0006).
import { randomBytes } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import pg from "pg";

const ROLE = "stockroom_app";
const outFile = process.argv[2];
// Which Hyperdrive binding this is for: HYPERDRIVE (the shared database) unless named.
const binding = process.argv[3] ?? "HYPERDRIVE";
const ENV_NAME = `CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_${binding}`;
const ownerUrl = binding === "HYPERDRIVE" ? process.env.DATABASE_URL : process.env[`DATABASE_URL_${binding}`];
if (!/^HYPERDRIVE(_[A-Z0-9_]+)?$/.test(binding)) {
	console.error(`${binding} isn't a Hyperdrive binding name (HYPERDRIVE or HYPERDRIVE_<NAME>).`);
	process.exit(1);
}
if (!outFile || !ownerUrl || !/(^|[\\/])\.env(\.[\w-]+)?$/.test(outFile)) {
	console.error("Usage: npm run db:connector -- <.env or .env.something> [HYPERDRIVE_<NAME>]");
	console.error("The owner string comes from DATABASE_URL, or DATABASE_URL_<binding> for a dedicated database.");
	console.error("The output file must be named .env or .env.<name>, which .gitignore keeps out of git.");
	process.exit(1);
}

// 32 random bytes, base64url: about 256 bits, and no characters that need escaping in a URL.
const password = randomBytes(32).toString("base64url");

const client = new pg.Client({ connectionString: ownerUrl });
await client.connect();
try {
	const { rows } = await client.query<{ rolbypassrls: boolean; rolsuper: boolean }>(
		"select rolbypassrls, rolsuper from pg_roles where rolname = $1",
		[ROLE],
	);
	if (rows.length === 0) throw new Error(`${ROLE} doesn't exist on this branch yet: run npm run migrate first.`);
	if (rows[0]!.rolbypassrls || rows[0]!.rolsuper) throw new Error(`${ROLE} can bypass row-level security; stopping.`);
	// ALTER ROLE takes no $1 parameters, so the password is quoted as a literal. It is random
	// base64url text, so it can't break out of the quotes.
	await client.query(`alter role ${ROLE} login password ${client.escapeLiteral(password)}`);
} finally {
	await client.end();
}

// Same host and database as the owner, as the connector role.
const connector = new URL(ownerUrl);
connector.username = ROLE;
connector.password = password;
// Replace only this binding's line, keeping the others (the shared and each dedicated database).
const existing = await readFile(outFile, "utf8").catch(() => "");
const kept = existing.split("\n").filter((line) => line !== "" && !line.startsWith(`${ENV_NAME}=`));
await writeFile(outFile, [...kept, `${ENV_NAME}=${connector.toString()}`].join("\n") + "\n", { mode: 0o600 });
console.log(`${ROLE} can log in to ${connector.hostname.split(".")[0]}; its connection string is in ${outFile}.`);
