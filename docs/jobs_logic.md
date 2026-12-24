# Background jobs and the Jobs screen (`/jobs`)

| Piece | File |
|---|---|
| Job list, schedules, health rules | `etl/jobs_catalog.py` |
| Plain-English detail per job | `etl/jobs_info.py` |
| Run records | `etl/job_log.py` -> `meta_job_run` (history, 90 days), `meta_job_state` (latest) |
| API | `GET /api/jobs`, `GET /api/jobs/{key}/runs` (`api/routers/jobs.py`) |
| Screen | `web/jobs.html`, `web/jobs.js`; Dashboard panel `web/jobs_panel.js` |

**Adding a job:** add it to `JOBS` and `INFO`, and wrap the work in `job_run("<key>")` (after its "is it due?" checks).
`tests/test_jobs.py` fails if one is missing. Change the catalogue schedule whenever the scheduler gate changes.

**Failed** = the job raised, logged an ERROR in its thread, or returned `ok: False` / `errors`.
A job that only logs a warning when it fails still shows as healthy.
Frequent checks (watch check, Hedgeye, hourly feeds) keep a history row only when they did something or failed.

**Late** = a scheduled time passed (plus a grace period) with no run and no sign of one in the data.
Before a job's first record, "last run" comes from the data or the scheduler's state files and is labelled so.

Needs a scheduler restart to start recording; until then the screen says so. The screen is read-only.
