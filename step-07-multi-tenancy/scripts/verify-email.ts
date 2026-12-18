// Marks one account's email as verified, so its owner can accept an invitation. An operator's
// job, done by hand after you have confirmed, outside the server, that the address really
// belongs to the person (TENANCY.md, "Limits written down"): this server sends no email, so it
// can't check that itself.
//
//   npm run user:verify -- someone@example.com            the deployed D1 database
//   npm run user:verify -- someone@example.com --local    the local copy cf dev uses
//
// The email is passed as a bound parameter (--params), never pasted into the SQL.
import { execFileSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

const email = process.argv[2]?.trim().toLowerCase();
const local = process.argv.includes("--local");
if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
	console.error("Usage: npm run user:verify -- <email> [--local]");
	process.exit(1);
}

// The AUTH_DB database ID, read from this step's own config, so it is never another step's.
const config = await readFile("cloudflare.config.ts", "utf8");
const databaseId = /AUTH_DB: bindings\.d1\(\{\s*id: "([0-9a-f-]+)"/.exec(config)?.[1];
if (!databaseId) {
	console.error("Couldn't find the AUTH_DB database ID in cloudflare.config.ts.");
	process.exit(1);
}

const cfBin = join(process.cwd(), "node_modules", "cf", "bin", "cf");
const args = [cfBin, "d1", "query", databaseId, "--sql", `update "user" set "emailVerified" = 1 where lower("email") = ?`, "--params", email];
if (local) args.push("--local");
try {
	const output = execFileSync(process.execPath, args, { encoding: "utf8" });
	const changes = /"changes":\s*(\d+)/.exec(output)?.[1];
	console.log(changes === "0" ? `No account has the email ${email}; nothing changed.` : `${email} is now verified${local ? " (local)" : ""}.`);
} catch (error) {
	const e = error as { stdout?: string; stderr?: string };
	console.error(`${e.stdout ?? ""}${e.stderr ?? ""}`);
	process.exit(1);
}
