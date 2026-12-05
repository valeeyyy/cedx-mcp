#!/usr/bin/env node
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { registerCoreTools } from "./tools.ts";
import { registerBookingTools } from "./booking.ts";
import { registerLogbookTools } from "./logbook.ts";
import { registerSurveyTools } from "./survey.ts";
import { log } from "./redact.ts";

const server = new McpServer(
  { name: "cis", version: "0.1.0" },
  {
    instructions:
      "Access to the user's Ciputra CEdX student portal (student.ciputra.ac.id): academic transcript and class schedule, " +
      "library room bookings, Student Assistant logbook and surveys. Uses the saved login from .env / cis_login, or the user's " +
      "open, logged-in browser tab on macOS. Read tools are safe to use. Write tools (cis_book_room, cis_logbook_submit, " +
      "cis_survey_fill) ask for a macOS confirmation unless auto-approve is on; prefer dryRun first. If a tool reports a " +
      "logged-out session, tell the user to run pnpm signin or sign in to CEdX in their browser. Times are in WIB (UTC+7).",
  },
);

registerCoreTools(server);
registerBookingTools(server);
registerLogbookTools(server);
registerSurveyTools(server);

await server.connect(new StdioServerTransport());
log("cis server ready (stdio)");
