import { createInterface } from "node:readline/promises";
import { Writable } from "node:stream";
import { loginWithCredentials } from "../auth.ts";
import { credentials, ENV_FILE, sessionFile } from "../config.ts";
import { redact } from "../redact.ts";

let muted = false;
const output = new Writable({
  write(chunk: Buffer, _encoding, callback) {
    if (!muted) process.stdout.write(chunk);
    callback();
  },
});
const rl = createInterface({ input: process.stdin, output, terminal: process.stdin.isTTY ?? false });

async function ask(question: string, hidden = false): Promise<string> {
  const answer = rl.question(question);
  muted = hidden;
  const value = await answer;
  if (hidden) process.stdout.write("\n");
  muted = false;
  return value.trim();
}

async function main(): Promise<void> {
  console.log("Ciputra CEdX Login (student.ciputra.ac.id)\n");
  // CIS_USERNAME / CIS_PASSWORD in .env log in without prompting
  const saved = credentials();
  if (saved) console.log(`Using CIS_USERNAME / CIS_PASSWORD from ${ENV_FILE}`);
  const username = saved?.username ?? (await ask("Username (or email/NIM): "));
  const password = saved?.password ?? (await ask("Password: ", true));

  if (!username || !password) {
    console.error("Username and password are required.");
    process.exitCode = 1;
    return;
  }

  console.log("Signing in to CEdX...");
  const session = await loginWithCredentials(username, password);
  console.log(`\n✓ Logged in as ${session.fullName} (${session.username})`);
  console.log(`✓ Session saved to ${sessionFile()} (mode 600)`);
}

try {
  await main();
} catch (error) {
  console.error(redact(`\nLogin failed: ${error instanceof Error ? error.message : String(error)}`));
  process.exitCode = 1;
} finally {
  rl.close();
}
