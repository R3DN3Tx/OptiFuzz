from __future__ import annotations

from dataclasses import dataclass, field
from enum import Enum
from typing import Any


class JobStatus(str, Enum):
    QUEUED = "QUEUED"
    RUNNING = "RUNNING"
    PAUSED = "PAUSED"
    COMPLETED = "COMPLETED"
    FAILED = "FAILED"
    STOPPED = "STOPPED"


TERMINAL_STATUSES = frozenset({JobStatus.COMPLETED, JobStatus.FAILED, JobStatus.STOPPED})


@dataclass
class FuzzJob:
    """A Fuzz Job's metadata.

    `config` is the DirsearchJobConfig snapshot as a plain dict (url,
    extensions, threads, headers, ...) -- kept as a dict rather than the
    dataclass itself so this model has no dependency on the engine layer and
    serializes trivially.

    A job runs as ONE continuous dirsearch process against its full resolved
    wordlist (2026-09-24 -- no more fixed-size chunk subprocesses, see
    `JobManager._run_job`/`_run_segment`). `completed_lines`/
    `completed_requests` are the pause checkpoint that makes a graceful
    pause durable across an app restart: how much of the original
    wordlist is safely known to be done, computed at pause time from
    dirsearch's own live progress index minus a thread-count safety margin
    (see `JobManager._checkpoint_pause`) -- NOT updated during a live run,
    so an ungraceful crash (as opposed to a deliberate pause) loses whatever
    the current run segment had done since its own start, not just one
    chunk's worth; a deliberate Pause/auto-pause is unaffected.
    """

    id: str
    target_id: str
    project_id: str
    path: str
    config: dict[str, Any]
    status: JobStatus
    created_at: str
    started_at: str | None = None
    ended_at: str | None = None
    # Seconds the job has really spent RUNNING, summed over every run segment (a pause, an auto-pause, a
    # failure and the time it then sat waiting never count). `running_since` is when the current segment
    # started (None while not running). Real, reported bug: Elapsed was "now - started_at" minus the pauses
    # the open page happened to see, so a job that failed and sat paused for days showed 92:06:26 after a
    # reload or a resume. None = a job saved before this existed (the old estimate is all there is).
    active_seconds: float | None = None
    running_since: str | None = None
    total_wordlist_lines: int = 0
    # Estimated real HTTP-request count, extension-aware (raw lines expanded
    # by -e/-f, same rules dirsearch's own dictionary generation uses -- see
    # wordlist_resolver._estimate_requests), deduplicated across the WHOLE
    # wordlist -- lets progress reporting be extension-aware without
    # depending on dirsearch's own console-dependent progress bar alone.
    total_wordlist_requests: int = 0
    # How much of the ORIGINAL wordlist is safe to skip on the next run
    # segment (see this class's own docstring, and
    # JobManager._checkpoint_pause for how these are computed).
    completed_lines: int = 0
    completed_requests: int = 0
    # dirsearch's own live error counter (its progress bar's "errors:N"),
    # mirrored here so it survives a REST re-fetch/page reload -- only ever
    # updated in-memory on every JobManager._publish_progress call (2026-09-24,
    # JOBS' own live Rate/Errors columns), persisted to disk at whatever the
    # next natural save point is (no dedicated extra disk write per tick).
    errors: int = 0
    pid: int | None = None
    stop_requested: bool = False
    pause_requested: bool = False
    # Distinct from pause_requested (set by BOTH a manual Pause and an
    # auto-pause-on-status-code -- same underlying "cut this run short"
    # mechanism either way): this is ONLY true when the auto-pause feature
    # itself was the trigger, so the frontend's "⚠ auto" tag can tell the
    # two apart. Real, reported bug this fixes: pause_requested alone made
    # every manual pause show the auto-pause tag too.
    auto_paused: bool = False
    # The one status code that triggered the auto-pause (pause_on_status is the whole armed list).
    auto_pause_status: int | None = None
    # Where the job would restart if the word that auto-paused it were SKIPPED instead of repeated
    # (completed_lines/completed_requests always hold the repeat point). Set only by an auto-pause
    # that has the request that triggered it; consumed by resume_job.
    skip_completed_lines: int | None = None
    skip_completed_requests: int | None = None
    error_reason: str | None = None
    result_count: int = 0
    wordlist_sources: list[str] = field(default_factory=list)
    pause_on_status: list[int] = field(default_factory=list)
    output_stem: str = ""  # "" => pre-existing job, use layout.job_output_base_legacy
    output_flat: bool = False  # True => outputs/<stem>_<id>.{ext}, no per-job subfolder
    # The word that marked the fuzz position in `path` ("/api/FUZZ/users") when this job was created; "" for a
    # normal job. Kept with the job so changing the word in Settings never changes how an old job is shown.
    fuzz_keyword: str = ""

    def start_clock(self, at: str) -> None:
        """A run segment starts: from now on its time counts as active."""
        if self.active_seconds is None:
            self.active_seconds = 0.0  # an old job: only what runs from now on can be measured
        self.running_since = at

    def stop_clock(self, at: str) -> None:
        """The run segment ends (paused, failed, finished, stopped): its time is added to active_seconds."""
        if self.running_since is None:
            return
        from datetime import datetime  # local: this module stays import-light

        try:
            spent = (datetime.fromisoformat(at) - datetime.fromisoformat(self.running_since)).total_seconds()
        except ValueError:
            spent = 0.0
        self.active_seconds = (self.active_seconds or 0.0) + max(spent, 0.0)
        self.running_since = None

    @property
    def fuzzed_path(self) -> str:
        """The place this job fuzzes, the one that carries its "Fuzzed" tag: its path without the query; for a job
        made with the fuzz word, the directory the word sits in ("/api/" for "/api/FUZZ/crash", "/search/" for
        "/search/?q=FUZZ")."""
        if self.fuzz_keyword and self.fuzz_keyword in self.path:
            before = self.path.partition(self.fuzz_keyword)[0].split("?", 1)[0]
            return before[: before.rfind("/") + 1] or "/"
        cut = min((i for i in (self.path.find("?"), self.path.find("#")) if i != -1), default=len(self.path))
        return self.path[:cut]

    @property
    def fuzz_in_query(self) -> bool:
        """True when the fuzz word of this job sits in the query string ("/search/?q=FUZZ"): there the query is
        what changes from one request to the next, so Results keeps it as part of the path."""
        at = self.path.find(self.fuzz_keyword) if self.fuzz_keyword else -1
        return at != -1 and "?" in self.path[:at]

    @property
    def raw_filename(self) -> str:
        """Name of this job's raw dirsearch output (.txt), the same one the outputs mirror copy has."""
        from backend.persistence import layout  # lazy: persistence imports this module's package

        base = layout.job_output_base_for(
            self.project_id, self.target_id, self.id, self.output_stem, self.output_flat
        )
        return f"{base.name}.txt"

    def to_dict(self) -> dict[str, Any]:
        return {
            "raw_filename": self.raw_filename,  # derived: ignored when a job is loaded back
            "id": self.id,
            "target_id": self.target_id,
            "project_id": self.project_id,
            "path": self.path,
            "config": self.config,
            "status": self.status.value,
            "created_at": self.created_at,
            "started_at": self.started_at,
            "ended_at": self.ended_at,
            "active_seconds": self.active_seconds,
            "running_since": self.running_since,
            "total_wordlist_lines": self.total_wordlist_lines,
            "total_wordlist_requests": self.total_wordlist_requests,
            "completed_lines": self.completed_lines,
            "completed_requests": self.completed_requests,
            "errors": self.errors,
            "pid": self.pid,
            "stop_requested": self.stop_requested,
            "pause_requested": self.pause_requested,
            "auto_paused": self.auto_paused,
            "auto_pause_status": self.auto_pause_status,
            "skip_completed_lines": self.skip_completed_lines,
            "skip_completed_requests": self.skip_completed_requests,
            "error_reason": self.error_reason,
            "result_count": self.result_count,
            "wordlist_sources": self.wordlist_sources,
            "pause_on_status": self.pause_on_status,
            "output_stem": self.output_stem,
            "output_flat": self.output_flat,
            "fuzz_keyword": self.fuzz_keyword,
        }

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> "FuzzJob":
        return cls(
            id=data["id"],
            target_id=data["target_id"],
            project_id=data["project_id"],
            path=data["path"],
            config=data["config"],
            status=JobStatus(data["status"]),
            created_at=data["created_at"],
            started_at=data.get("started_at"),
            ended_at=data.get("ended_at"),
            active_seconds=data.get("active_seconds"),
            running_since=data.get("running_since"),
            total_wordlist_lines=data.get("total_wordlist_lines", 0),
            total_wordlist_requests=data.get("total_wordlist_requests", 0),
            completed_lines=data.get("completed_lines", 0),
            completed_requests=data.get("completed_requests", 0),
            errors=data.get("errors", 0),
            pid=data.get("pid"),
            stop_requested=data.get("stop_requested", False),
            pause_requested=data.get("pause_requested", False),
            auto_paused=data.get("auto_paused", False),
            auto_pause_status=data.get("auto_pause_status"),
            skip_completed_lines=data.get("skip_completed_lines"),
            skip_completed_requests=data.get("skip_completed_requests"),
            error_reason=data.get("error_reason"),
            result_count=data.get("result_count", 0),
            wordlist_sources=data.get("wordlist_sources", []),
            pause_on_status=data.get("pause_on_status", []),
            output_stem=data.get("output_stem", ""),
            output_flat=data.get("output_flat", False),
            fuzz_keyword=data.get("fuzz_keyword", ""),
        )
