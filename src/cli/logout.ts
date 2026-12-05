import { sessionFile } from "../config.ts";
import { clearSession } from "../session.ts";

const removed = await clearSession();
console.log(removed ? `Logged out of CEdX (removed ${sessionFile()}).` : "No saved CEdX session.");
