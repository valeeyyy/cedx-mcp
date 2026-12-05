# cedx-mcp

An MCP server that connects Claude to **CEdX**, the Universitas Ciputra student portal (`student.ciputra.ac.id`). Ask Claude in plain language to check your grades and schedule, book library rooms, submit Student Assistant logbook entries, or fill in surveys.

## Requirements

- macOS or Linux
- Node.js 22.18 or later (Docker is used as a fallback if Node is missing)
- Claude Code

## Installation

```bash
git clone https://github.com/valeeyyy/cedx-mcp.git
```

```bash
cd cedx-mcp && ./install.sh
```

The installer creates `.env` with your CEdX credentials, signs in once to verify them, and registers the server with Claude Code as `cis`. Start a new Claude Code session to use it. Re-running the installer is safe and keeps your existing `.env`.

## Configuration

Settings are read from `.env` (see `.env.example`). Environment variables take precedence, and changes apply without a restart.

| Variable | Description |
| --- | --- |
| `CIS_USERNAME` | CEdX username, student email, or NIM |
| `CIS_PASSWORD` | CEdX password. Leave empty to sign in with `pnpm signin` instead |
| `CIS_AUTO_APPROVE_BOOKINGS` | Skip the confirmation dialog for room bookings (default `false`) |
| `CIS_AUTO_APPROVE_LOGBOOK` | Skip the confirmation dialog for logbook entries (default `false`) |
| `CIS_AUTO_APPROVE_SURVEY` | Skip the confirmation dialog for surveys (default `false`) |
| `CIS_CONFIG_DIR` | Session storage directory (default `~/.config/cis-mcp`) |
| `CIS_BROWSER_APP` | Browser used for the macOS fallback (default `Google Chrome`) |

## Tools

| Area | Tool | Description |
| --- | --- | --- |
| Account | `cis_login` | Sign in and save the session |
| | `cis_status` | Show the signed-in account |
| Academic | `cis_get_transcript` | Transcript with a computed cumulative GPA |
| | `cis_get_schedule` | This week's class schedule |
| Library | `cis_list_library_rooms` | Bookable rooms and their capacity |
| | `cis_room_schedule` | Free and taken slots for a room on a given date |
| | `cis_my_bookings` | Your bookings and their approval status |
| | `cis_book_room` | Request a room booking |
| Logbook | `cis_logbook_classes` | Classes you assist, with student counts |
| | `cis_logbook_history` | Submitted entries and their status |
| | `cis_logbook_submit` | Submit an entry with an attachment and attendance |
| Surveys | `cis_survey_list` | Active and completed surveys |
| | `cis_survey_get` | Questions in the current survey section |
| | `cis_survey_fill` | Fill in and submit a survey |

**GPA calculation:** Σ(credits × grade point) / Σ credits, using the grade scale published on the portal. Courses graded `T` or without a grade are excluded, and retaken courses count only the latest attempt.

**Portal rules enforced before submitting:**
- Bookings: up to 2 slots, today or tomorrow only, within room capacity, no conflicts.
- Logbook: weekdays only, no future dates, at most 2 days late, attachment jpg/png/pdf up to 2 MB.

## Submitting Data

`cis_book_room`, `cis_logbook_submit`, and `cis_survey_fill` change data on the portal. Each one:

1. Supports `dryRun: true`, which validates the request without sending it.
2. Shows a macOS confirmation dialog before sending, unless auto-approve is enabled. Requests are cancelled on systems that cannot show the dialog.
3. Reports the portal's response. Logbook and survey submissions are also re-checked against the portal to confirm they were recorded.

## Security

- All requests, including redirects, are restricted to `https://student.ciputra.ac.id`.
- Passwords, cookies, and CSRF tokens are redacted from all tool output and logs.
- `.env` and the saved session are stored with `600` permissions, and `.env` is git-ignored.

When no saved session is available on macOS, the server can send requests through a signed-in CEdX tab in Chrome. This requires **View → Developer → Allow JavaScript from Apple Events**. Logbook submissions always need a saved session.

## Troubleshooting

| Problem | Solution |
| --- | --- |
| Login fails with a captcha message | Sign in once through the browser, wait a moment, then run `pnpm signin` |
| `cis_*` tools are not available | Start a new Claude Code session and check `claude mcp get cis` |
| Submissions are always cancelled | The confirmation dialog requires macOS. Enable the matching `CIS_AUTO_APPROVE_*` setting elsewhere |

## Development

```bash
pnpm signin       # sign in and save the session
```

```bash
pnpm signout      # remove the saved session
```

```bash
pnpm typecheck && pnpm test
```

No build step is required: Node runs the TypeScript sources in `src/` directly. Tests use HTML fixtures and a mocked `fetch`, so they never contact the real portal.
