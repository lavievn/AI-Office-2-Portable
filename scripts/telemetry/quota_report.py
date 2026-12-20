"""Write a rolling Petrichor and Claude Code quota report using local telemetry."""

import json
import os
import re
import sqlite3
from collections import Counter, defaultdict
from contextlib import closing
from datetime import UTC, datetime, timedelta
from math import isfinite
from pathlib import Path

DATABASE = Path(__file__).resolve().parents[2] / "data" / "office.db"
CLAUDE_PROJECTS = Path.home() / ".claude" / "projects"
REPORT_DIR = Path(os.environ.get("PETRICHOR_QUOTA_REPORT_DIR", Path(__file__).resolve().parents[2] / "data" / "quota-reports"))
UNKNOWN = "UNKNOWN"
SILENT_EXECUTION_START = "2026-12-11"
ACCEPTED = {"accepted", "approved"}
CODEX_EFFORTS = {"minimal", "low", "medium", "high", "xhigh", "max", "ultra", "persistent"}
MODEL_REASON = re.compile(r"^MODEL:[ \t]+[^\s@]+@[^\s@]+[ \t]+-[ \t]+([^\r\n]+)", re.MULTILINE)
COUNT_FIELDS = ("input", "output", "cache_read", "cache_write")
CLAUDE_FIELDS = (
    "input_tokens", "output_tokens", "cache_read_input_tokens",
    "cache_creation_input_tokens",
)
USAGE_HEADER = (
    "Group", "Input", "Output", "Cache read", "Cache write", "Calls",
    "Avg. context / call", "Cache hit %", "API-equivalent (USD)", "Cost records",
)


def identifier(value):
    if not isinstance(value, str) or not re.fullmatch(r"[A-Za-z0-9_.:/+-]{1,100}", value):
        return UNKNOWN
    if re.match(r"(?i)(sk[-_]|gh[pousr]_|github_pat_|xox[baprs]-|AIza|AKIA|eyJ)", value):
        return UNKNOWN
    return value


def count(value):
    return value if type(value) is int and value >= 0 else None


def cost(value):
    if type(value) in (int, float) and isfinite(value) and value >= 0:
        return value
    return None


def parse_timestamp(value):
    if not isinstance(value, str):
        return None
    try:
        stamp = datetime.fromisoformat(value)
        return stamp.astimezone(UTC) if stamp.tzinfo is not None else None
    except (ValueError, OverflowError):
        return None


def utc_milliseconds(value):
    return datetime.fromtimestamp(value / 1000, UTC)


def read_claude(projects, start, end):
    records, seen = [], set()
    skipped = Counter()
    for path in sorted(projects.rglob("*.jsonl")):
        try:
            with path.open(encoding="utf-8", errors="replace") as session:
                for line in session:
                    try:
                        event = json.loads(line)
                    except json.JSONDecodeError:
                        skipped["invalid JSON lines"] += 1
                        continue
                    if not isinstance(event, dict) or event.get("type") != "assistant":
                        continue
                    message = event.get("message")
                    if not isinstance(message, dict) or not isinstance(message.get("usage"), dict):
                        continue
                    stamp = parse_timestamp(event.get("timestamp"))
                    if stamp is None:
                        skipped["usage records with unknown timestamps"] += 1
                        continue
                    if not start <= stamp < end:
                        continue
                    message_id = message.get("id")
                    if isinstance(message_id, str) and message_id:
                        if message_id in seen:
                            continue
                        seen.add(message_id)
                    else:
                        skipped["included calls with unknown message IDs"] += 1
                    usage = message["usage"]
                    records.append((
                        "claude-code", UNKNOWN, identifier(message.get("model")), UNKNOWN,
                        stamp, tuple(count(usage.get(field)) for field in CLAUDE_FIELDS),
                        cost(usage.get("costUSD")),
                    ))
        except OSError:
            skipped["unreadable session files"] += 1
    return records, skipped


def read_office(database, start, end):
    bounds = tuple(int(stamp.timestamp() * 1000) for stamp in (start, end))
    with closing(sqlite3.connect(database.resolve().as_uri() + "?mode=ro", uri=True)) as db:
        db.execute("PRAGMA query_only = ON")
        db.execute("BEGIN")
        usage = [
            (identifier(provider), identifier(agent), identifier(model), identifier(task),
             utc_milliseconds(ts), tuple(count(value) for value in counts),
             cost(amount) if source == "reported" else None)
            for provider, agent, model, task, ts, amount, source, *counts in db.execute("""
                SELECT provider, agent_id, model, task_id, ts, cost_usd, cost_source,
                       input, output, cache_read, cache_write
                FROM usage WHERE ts >= ? AND ts < ?
            """, bounds)
        ]
        tasks = db.execute("""
            SELECT id, agent_id, status, accepted, started_at, finished_at, created_at,
                   lower(rtrim(title)) LIKE '% (retry)' AS retry_marker,
                   result, resumes, failover_count
            FROM tasks
            WHERE (finished_at >= ? AND finished_at < ?)
               OR (created_at >= ? AND created_at < ?)
               OR id IN (SELECT task_id FROM usage WHERE ts >= ? AND ts < ?)
        """, bounds * 3).fetchall()
        usage_times = defaultdict(list)
        for record in usage:
            usage_times[record[3]].append(int(record[4].timestamp() * 1000))
        models = defaultdict(set)
        usage_agents = defaultdict(set)
        for task, agent, provider, model in db.execute(
            "SELECT DISTINCT task_id, agent_id, provider, model FROM usage WHERE task_id IS NOT NULL"
        ):
            if provider == "codex" and isinstance(model, str):
                model = model.split("@", 1)[0].strip()
            models[task].add(
                UNKNOWN if model in {"auto", "codex-default", "codex-mac-dinh"} else identifier(model)
            )
            usage_agents[task].add(agent)
        efforts = {}
        for agent, spec in db.execute("SELECT id, model FROM agents WHERE provider = 'codex'"):
            if spec and "@" in spec:
                effort = spec.rsplit("@", 1)[1].strip().lower()
                if effort in CODEX_EFFORTS:
                    efforts[agent] = effort
        retry_sources = defaultdict(list)
        for retry, predecessor in db.execute("""
            SELECT retry.id, predecessor.id
            FROM tasks AS retry
            JOIN tasks AS predecessor
              ON predecessor.title = substr(rtrim(retry.title), 1, length(rtrim(retry.title)) - 8)
             AND predecessor.project_id IS retry.project_id
             AND predecessor.from_agent_id IS retry.from_agent_id
             AND (predecessor.id = retry.parent_task_id
               OR predecessor.parent_task_id IS retry.parent_task_id)
             AND predecessor.prompt = retry.prompt
             AND predecessor.created_at < retry.created_at
            WHERE lower(rtrim(retry.title)) LIKE '% (retry)'
              AND ((retry.created_at >= ? AND retry.created_at < ?)
                OR (retry.finished_at >= ? AND retry.finished_at < ?)
                OR retry.id IN (SELECT task_id FROM usage WHERE ts >= ? AND ts < ?))
        """, bounds * 3):
            retry_sources[retry].append(predecessor)
        undated = db.execute("""
            SELECT count(*) FROM tasks WHERE finished_at IS NULL
              AND status IN ('done', 'failed', 'cancelled')
        """).fetchone()[0]
        events = db.execute("""
            WITH metadata AS (
                SELECT ts, kind, lower(text) AS signature,
                       CASE WHEN json_valid(data) THEN data END AS payload
                FROM events
                WHERE ts >= ? AND ts < ?
                  AND kind IN ('system', 'task', 'error')
            ), classified AS (
                SELECT ts, json_extract(payload, '$.until') AS until_ms,
                       CASE
                         WHEN kind = 'system'
                          AND (signature LIKE '%quota/provider exhausted%back of queue%'
                               OR json_type(payload, '$.waitMin') IN ('integer', 'real'))
                           THEN 'Quota wait (task deferred)'
                         WHEN kind = 'system'
                          AND (signature LIKE '%auto-failing over task%'
                               OR signature LIKE '%auto-routed queued task%to fallback%')
                           THEN 'Failover'
                         WHEN kind = 'system' AND signature LIKE '%re-queued quota/balance-failed task%'
                           THEN 'Retry (quota requeue)'
                         WHEN kind = 'error' AND signature LIKE 'reconnecting%'
                           THEN 'Retry (provider reconnect)'
                         WHEN kind = 'system'
                          AND (signature LIKE 'agent placed on %cooldown due to quota/rate limit%'
                               OR signature LIKE '%exceeded daily cost limit%')
                           THEN 'Quota-limit event'
                       END AS category
                FROM metadata
            )
            SELECT ts, category, until_ms FROM classified WHERE category IS NOT NULL
        """, bounds).fetchall()
        progress = read_owner_progress(db, bounds)
    return usage, tasks, events, undated, (models, usage_agents, efforts, retry_sources, usage_times, progress)


def read_owner_progress(db, bounds):
    # Dashboard activity and assistant messages do not identify Owner progress updates.
    earliest = db.execute("""
        SELECT min(ts) FROM events
        WHERE agent_id = 'claude-desktop' AND (
            kind = 'owner_progress' OR (
                kind = 'progress' AND lower(json_extract(
                    CASE WHEN json_valid(data) THEN data END, '$.recipient'
                )) = 'owner'
            )
        )
    """).fetchone()[0]
    if earliest is None or earliest >= bounds[1]:
        return None
    return earliest, Counter(
        utc_milliseconds(ts).astimezone().date().isoformat()
        for ts, in db.execute("""
            SELECT ts FROM events
            WHERE agent_id = 'claude-desktop' AND ts >= ? AND ts < ? AND (
                kind = 'owner_progress' OR (
                    kind = 'progress' AND lower(json_extract(
                        CASE WHEN json_valid(data) THEN data END, '$.recipient'
                    )) = 'owner'
                )
            )
        """, bounds)
    )


def render_owner_progress(lines, progress, start, end):
    lines.extend(("## Claude Desktop progress messages to Owner", "",
                  "Counts use explicitly tagged Owner progress events and local calendar days. "
                  "Coverage before the earliest such event is UNKNOWN. "
                  f"Silent Execution starts {SILENT_EXECUTION_START}.", ""))
    rows = []
    day = start.astimezone().date()
    while day <= (end - timedelta(microseconds=1)).astimezone().date():
        label = day.isoformat()
        total = UNKNOWN
        if progress is not None:
            earliest, counts = progress
            if label >= utc_milliseconds(earliest).astimezone().date().isoformat():
                total = counts[label]
        before, after = (total, "—") if label < SILENT_EXECUTION_START else ("—", total)
        rows.append((label, before, after))
        day += timedelta(days=1)
    table(lines, ("Local day", "Before Silent Execution", "On or after Silent Execution"), rows)


def table(lines, headers, rows):
    lines.append("| " + " | ".join(headers) + " |")
    lines.append("| " + " | ".join("---" for _ in headers) + " |")
    for row in rows:
        lines.append("| " + " | ".join(str(cell) for cell in row) + " |")
    lines.append("")


def usage_row(label, records, per_call):
    totals = [
        sum(values) if None not in values else None
        for values in zip(*(row[5] for row in records), strict=True)
    ]
    input_count, _, cache_read, cache_write = totals
    parts = (input_count, cache_read, cache_write)
    context = sum(parts) if None not in parts else None
    costs = [row[6] for row in records if row[6] is not None]
    return (
        label, *(f"{value:,}" if value is not None else UNKNOWN for value in totals),
        f"{len(records):,}" if per_call else UNKNOWN,
        f"{context / len(records):,.1f}" if per_call and context is not None else UNKNOWN,
        f"{100 * cache_read / context:.1f}%" if context else UNKNOWN,
        f"{sum(costs):,.6f}" if costs else UNKNOWN,
        f"{len(costs):,}/{len(records):,}",
        f"{len(records):,}",
    )


def render_usage(lines, title, records, start, end, per_call):
    lines.extend((f"### {title}", ""))
    providers = defaultdict(list)
    for record in records:
        if start <= record[4] < end:
            providers[record[0]].append(record)
    if not providers:
        lines.extend(("No usable usage records in this window. Metrics are UNKNOWN.", ""))
    for provider, rows in sorted(providers.items()):
        lines.extend((f"#### {provider}", ""))
        groups = [("Provider total", rows)]
        for dimension, index in (("Agent", 1), ("Model", 2), ("Task", 3), ("UTC day", 4)):
            breakdown = defaultdict(list)
            for row in rows:
                key = row[index].date().isoformat() if index == 4 else row[index]
                breakdown[key].append(row)
            groups.extend((f"{dimension} / {key}", group) for key, group in sorted(breakdown.items()))
        table(lines, (*USAGE_HEADER, "Usage records"), (
            usage_row(label, group, per_call) for label, group in groups
        ))


def model_reason(result):
    matches = MODEL_REASON.findall(result or "")
    if not matches:
        return UNKNOWN
    return matches[-1].strip().replace("&", "&amp;").replace("<", "&lt;").replace(
        ">", "&gt;"
    ).replace("|", "&#124;") or UNKNOWN


def render_model_outcomes(lines, tasks, finished, routing, lower, upper):
    models, usage_agents, efforts, retry_sources, usage_times, _ = routing
    relevant = [
        row for row in tasks if lower <= row[6] < upper
        or row[5] is not None and lower <= row[5] < upper
        or any(lower <= stamp < upper for stamp in usage_times[row[0]])
    ]
    finished_ids = {row[0] for row in finished}
    outcomes = defaultdict(Counter)
    details = []
    for task, agent, status, accepted, started, ended, created, _, result, resumes, failovers in sorted(
        relevant, key=lambda row: (row[5] if row[5] is not None else row[6], row[0])
    ):
        duration = f"{(ended - started) / 1000:,.1f}" if started is not None and ended is not None and ended >= started else UNKNOWN
        decision = accepted if accepted in ACCEPTED | {"pending", "rejected"} else UNKNOWN
        observed_models = models[task] or {UNKNOWN}
        configured_effort = ", ".join(sorted({
            efforts.get(usage_agent, UNKNOWN) for usage_agent in usage_agents[task] or {agent}
        }))
        details.append((identifier(task), identifier(agent), identifier(status), decision, duration,
                        ", ".join(sorted(observed_models)), configured_effort, model_reason(result)))
        if task not in finished_ids:
            continue
        if accepted == "rejected" or any(type(n) is int and n > 0 for n in (resumes, failovers)):
            outcome = "rework"
        elif accepted in ACCEPTED and count(resumes) == count(failovers) == 0:
            outcome = "first"
        else:
            outcome = UNKNOWN
        for model in observed_models:
            outcomes[model][outcome] += 1

    if details:
        table(lines, ("Task", "Agent", "Status", "Acceptance", "Duration (s)", "Observed model(s)",
                      "Configured effort", "Model reason"), details)
    lines.extend(("### First-pass acceptance and rework by model", "",
                  "Rates use classified finished tasks. Rework means rejected, resumed or failed over. "
                  "First-pass acceptance requires acceptance and zero resumes and failovers. "
                  "Each task contributes to every model recorded for it, so rows can overlap. "
                  "Task models are usage labels. Codex records configured model names, and effort reflects "
                  "current Codex agent configuration.", ""))
    rows = []
    for model, counts in sorted(outcomes.items()):
        first, rework, unknown = (counts[k] for k in ("first", "rework", UNKNOWN))
        classified = first + rework
        rows.append((model, first, rework, unknown,
                     f"{first / classified:.1%}" if classified else UNKNOWN,
                     f"{rework / classified:.1%}" if classified else UNKNOWN))
    table(lines, ("Observed model(s)", "First-pass accepted", "Rework", "Unknown outcome",
                  "First-pass rate", "Rework rate"), rows)

    changes, unknown = 0, 0
    for task, _, _, _, _, _, _, retry, *_ in relevant:
        observed = models[task] - {UNKNOWN}
        predecessors = retry_sources[task]
        previous = models[predecessors[0]] if len(predecessors) == 1 else set()
        comparable = bool(observed and previous and UNKNOWN not in models[task] | previous)
        if len(observed) > 1 or retry and comparable and observed != previous:
            changes += 1
        elif not observed or UNKNOWN in models[task] or retry and not comparable:
            unknown += 1
    lines.extend(("### Model escalations and downgrades", "",
                  "Each task counts once when it used multiple known models or differed from its "
                  "identified retry predecessor. Usage covers the task lifetime.", ""))
    table(lines, ("Tasks with observed model changes", "Tasks with unknown change status"),
          ((changes, unknown),))


def render_operations(lines, tasks, events, undated, routing, start, end):
    lower, upper = (int(stamp.timestamp() * 1000) for stamp in (start, end))
    finished = [row for row in tasks if row[5] is not None and lower <= row[5] < upper]
    outcomes = Counter(row[2] for row in finished)
    acceptance = Counter(row[3] for row in finished)
    lines.extend(("### Petrichor task outcomes and durations", ""))
    table(lines, ("Done", "Failed", "Cancelled", "Accepted", "Pending", "Rejected", "Unknown acceptance"), (
        (outcomes["done"], outcomes["failed"], outcomes["cancelled"],
         acceptance["accepted"] + acceptance["approved"],
         acceptance["pending"], acceptance["rejected"],
         sum(n for value, n in acceptance.items()
             if value not in {"accepted", "approved", "pending", "rejected"})),
    ))
    if undated:
        lines.extend((f"Window UNKNOWN for {undated} terminal tasks with no finish timestamp.", ""))
    render_model_outcomes(lines, tasks, finished, routing, lower, upper)

    lines.extend(("### Petrichor quota events, failovers and retries", ""))
    categories = {
        "Quota-limit event": [],
        "Quota wait (task deferred)": [],
        "Failover": [],
        "Retry (quota requeue)": [],
        "Retry (provider reconnect)": [],
    }
    for ts, category, until in events:
        if lower <= ts < upper:
            categories[category].append(
                (until - ts) / 60_000 if type(until) is int and until >= ts else None
            )
    event_rows = []
    for category, durations in categories.items():
        known = [duration for duration in durations if duration is not None]
        planned_wait = UNKNOWN
        coverage = UNKNOWN
        if category == "Quota wait (task deferred)":
            planned_wait = f"{sum(known):,.1f}" if known else UNKNOWN
            coverage = f"{len(known):,}/{len(durations):,}"
        event_rows.append((category, len(durations), planned_wait, coverage))
    retry_count = sum(bool(row[7]) for row in tasks if lower <= row[6] < upper)
    event_rows.append(("Retry (new task explicitly marked retry)", retry_count, UNKNOWN, UNKNOWN))
    table(lines, ("Signal", "Recorded count", "Known planned wait (min)", "Waits with duration"), event_rows)


def render_quota_guardian(lines):
    guardian_path = DATABASE.parent / "quota-guardian.json"
    lines.extend(("## Quota Guardian pools", ""))
    if not guardian_path.is_file():
        lines.extend(("Quota Guardian persisted state is UNKNOWN (`data/quota-guardian.json` not yet initialized).", ""))
        return
    try:
        data = json.loads(guardian_path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        lines.extend(("Quota Guardian persisted state is UNKNOWN (unreadable JSON).", ""))
        return
    pools = data.get("pools") if isinstance(data, dict) else None
    if not isinstance(pools, dict) or not pools:
        lines.extend(("No Quota Guardian pools recorded.", ""))
        return
    cfg = data.get("config") if isinstance(data.get("config"), dict) else {}
    lines.extend((
        f"Mode: {'DRY-RUN' if cfg.get('dryRun') else 'ENFORCED'} · "
        f"Hold <= {cfg.get('holdThresholdPct', 10)}% · Resume > {cfg.get('resumeThresholdPct', 20)}% · "
        f"Audit entries: {len(data.get('auditLog') or [])}.", "",
    ))
    rows = []
    for pool_id, p in sorted(pools.items()):
        if not isinstance(p, dict):
            continue
        wins = p.get("windows") if isinstance(p.get("windows"), list) else []
        rem_vals = [w.get("remainingPct") for w in wins if isinstance(w, dict) and isinstance(w.get("remainingPct"), (int, float))]
        min_rem = f"{min(rem_vals):.1f}%" if rem_vals else UNKNOWN
        obs = utc_milliseconds(p["observedAt"]).isoformat() if isinstance(p.get("observedAt"), (int, float)) else UNKNOWN
        rst_ms = p.get("proactiveHoldUntil") or p.get("resetAt")
        rst = utc_milliseconds(rst_ms).isoformat() if isinstance(rst_ms, (int, float)) else UNKNOWN
        rows.append((
            identifier(pool_id),
            identifier(p.get("state")),
            min_rem,
            identifier(p.get("confidence")),
            obs,
            rst,
            str(p.get("holdReason") or "-").replace("|", "/"),
        ))
    table(lines, ("Pool", "State", "Min remaining", "Confidence", "Observed (UTC)", "Reset / Hold until (UTC)", "Hold reason"), rows)


def main():
    end = datetime.now(UTC).replace(microsecond=0)
    week_start = end - timedelta(days=7)
    try:
        office, tasks, events, undated, routing = read_office(DATABASE, week_start, end)
        office_available = True
    except sqlite3.Error:
        office, tasks, events, undated = [], [], [], 0
        office_available = False
    claude_available = CLAUDE_PROJECTS.is_dir()
    claude, skipped = read_claude(CLAUDE_PROJECTS, week_start, end) if claude_available else ([], {})
    lines = [
        "# Daily quota report", "",
        f"Generated at {end.isoformat()}. Windows include the start and exclude the end. Day buckets use UTC.", "",
        "Petrichor and Claude Code JSONL can overlap. Each source has its own provider totals. "
        "Petrichor usage records may summarize a turn or multiple calls, so its call counts and "
        "per-call averages are UNKNOWN. JSONL calls count assistant messages with usage, deduplicated by message ID.", "",
        "Context = input + cache read + cache write. Cache hit % = cache read / context. "
        "A metric with missing inputs is UNKNOWN. API-equivalent (USD) sums known source-reported values. "
        "Cost records shows coverage for that subtotal.", "",
        "Task outcomes use finish time and the current acceptance field. Duration uses the recorded start "
        "and finish. Quota counts are recorded cooldown or limit signals. Wait minutes are planned and can overlap. "
        "Retries are recorded signals. Unmarked retries and the time actually spent waiting are UNKNOWN.", "",
    ]
    if not office_available:
        lines.extend(("Petrichor database availability is UNKNOWN (read failed).", ""))
    if not claude_available:
        lines.extend(("Claude Code session log availability is UNKNOWN (project directory unavailable).", ""))
    if skipped:
        lines.extend(("Claude Code log coverage: " + ", ".join(
            f"{value:,} {label}" for label, value in sorted(skipped.items())
        ) + ".", ""))
    for label, start in (("Last 24 hours", end - timedelta(days=1)), ("Last 7 days", week_start)):
        lines.extend((f"## {label}", "", f"{start.isoformat()} to {end.isoformat()}", ""))
        render_usage(lines, "Petrichor usage", office, start, end, per_call=False)
        render_usage(lines, "Claude Code session usage", claude, start, end, per_call=True)
        if office_available:
            render_operations(lines, tasks, events, undated, routing, start, end)
        else:
            lines.extend(("Petrichor operations metrics are UNKNOWN.", ""))
    render_owner_progress(lines, routing[-1] if office_available else None, week_start, end)
    render_quota_guardian(lines)
    REPORT_DIR.mkdir(parents=True, exist_ok=True)
    output = REPORT_DIR / f"daily-{end.astimezone().date().isoformat()}.md"
    output.write_text("\n".join(lines), encoding="utf-8")
    print(output)


if __name__ == "__main__":
    main()
