"""Fixes reported after 1.1.6: Elapsed counting only active time, live progress read from dirsearch's log
when its bar is silent, the clean Raw header, and the dirsearch options list."""
import threading
import time
from pathlib import Path

from backend.engine.dirsearch import DirsearchEngine
from backend.engine.mock import MockDirsearchEngine
from backend.events.bus import EventBus
from backend.job_manager.manager import JobManager, _clean_plain_report
from backend.models.job import FuzzJob, JobStatus
from backend.models.job_config import DirsearchJobConfig, config_to_dict
from backend.persistence import layout
from backend.persistence.atomic import read_json, write_json_atomic


def _wordlist(tmp_path: Path, count: int = 20) -> Path:
    path = tmp_path / "words.txt"
    path.write_text("\n".join(f"word{i}" for i in range(count)) + "\n", encoding="utf-8")
    return path


def _wait_until(predicate, timeout: float = 8.0, interval: float = 0.02) -> None:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if predicate():
            return
        time.sleep(interval)
    raise AssertionError("condition not met within timeout")


# ---- Elapsed: only the time the job really ran ------------------------------------------------------------

def test_clock_adds_only_running_segments() -> None:
    job = FuzzJob(id="j", target_id="t", project_id="p", path="/", config={}, status=JobStatus.QUEUED,
                  created_at="2026-01-01T00:00:00+00:00", active_seconds=0.0)
    job.start_clock("2026-01-01T10:00:00+00:00")
    job.stop_clock("2026-01-01T10:00:30+00:00")  # 30 s, then failed and sat paused for days
    job.start_clock("2026-01-05T09:00:00+00:00")
    job.stop_clock("2026-01-05T09:00:15+00:00")
    assert job.active_seconds == 45
    assert job.running_since is None
    job.stop_clock("2026-01-06T00:00:00+00:00")  # not running: nothing added
    assert job.active_seconds == 45


def test_old_job_without_active_seconds_starts_counting_when_it_runs_again() -> None:
    job = FuzzJob.from_dict({"id": "j", "target_id": "t", "project_id": "p", "path": "/", "config": {},
                             "status": "PAUSED", "created_at": "2026-01-01T00:00:00+00:00"})
    assert job.active_seconds is None  # the frontend falls back to its old estimate
    job.start_clock("2026-01-01T10:00:00+00:00")
    job.stop_clock("2026-01-01T10:00:10+00:00")
    assert job.active_seconds == 10
    assert FuzzJob.from_dict(job.to_dict()).active_seconds == 10


def test_paused_time_is_not_counted_after_resume(workspace_root, tmp_path: Path) -> None:
    manager = JobManager(MockDirsearchEngine(every=1, delay=0.05), max_concurrent_jobs=1)
    job = manager.create_job(
        project_id="p1", target_id="t1", path="/", config=DirsearchJobConfig(url="https://target.local/", threads=1),
        wordlist_files=[_wordlist(tmp_path, 400)],
    )
    _wait_until(lambda: manager.get_job(job.id).status == JobStatus.RUNNING)
    time.sleep(0.3)
    manager.pause_job(job.id)
    _wait_until(lambda: manager.get_job(job.id).status == JobStatus.PAUSED)
    first = manager.get_job(job.id).active_seconds
    assert first is not None and 0.2 < first < 3
    assert manager.get_job(job.id).running_since is None
    time.sleep(1.5)  # sitting paused: must not count
    manager.resume_job(job.id)
    _wait_until(lambda: manager.get_job(job.id).status == JobStatus.RUNNING)
    assert manager.get_job(job.id).running_since is not None
    time.sleep(0.2)
    manager.stop_job(job.id)
    _wait_until(lambda: manager.get_job(job.id).status == JobStatus.STOPPED)
    total = manager.get_job(job.id).active_seconds
    assert first < total < first + 1.4  # the 1.5 s paused never got in
    saved = read_json(layout.job_file("p1", "t1", job.id))
    assert saved["active_seconds"] == total and saved["running_since"] is None


def test_restart_closes_the_clock_of_a_job_that_was_running(workspace_root, tmp_path: Path) -> None:
    manager = JobManager(MockDirsearchEngine(every=1), max_concurrent_jobs=1)
    job = manager.create_job(
        project_id="p1", target_id="t1", path="/", config=DirsearchJobConfig(url="https://target.local/"),
        wordlist_files=[_wordlist(tmp_path, 3)],
    )
    _wait_until(lambda: manager.get_job(job.id).status == JobStatus.COMPLETED)
    job_file = layout.job_file("p1", "t1", job.id)
    data = read_json(job_file)
    # As a session that died mid-run leaves it: RUNNING, its segment started long ago, nothing closed it.
    data.update(status="RUNNING", active_seconds=5.0, running_since="2020-01-01T00:00:00+00:00", pid=None)
    write_json_atomic(job_file, data)

    reloaded = JobManager(MockDirsearchEngine(every=1), max_concurrent_jobs=1).get_job(job.id)
    assert reloaded.status == JobStatus.PAUSED
    assert reloaded.running_since is None
    assert reloaded.active_seconds > 5.0  # closed at the last write of the job's files, not "never"


# ---- Live progress from the log when the bar is silent -----------------------------------------------------

def test_progress_is_read_from_the_log_when_every_request_is_a_hit(workspace_root, tmp_path: Path) -> None:
    """Real, reported case: "/indexes/FUZZ/search" answered every word, dirsearch never drew its bar,
    and the job showed 0% (0/3558) while results kept coming."""
    bus = EventBus()
    events: list[dict] = []
    bus.publish = lambda name, payload: events.append(payload) if name == "job.progress" else None
    manager = JobManager(MockDirsearchEngine(every=1), max_concurrent_jobs=1, event_bus=bus)
    job = FuzzJob(id="j1", target_id="t1", project_id="p1", path="/", config={}, status=JobStatus.RUNNING,
                  created_at="2026-01-01T00:00:00+00:00", total_wordlist_requests=10)
    log_file = tmp_path / "dirsearch.log"
    log_file.write_text(
        # A calibration probe (not a word of the wordlist) never counts; every answered word does.
        '2026-01-01 00:00:00,000 [INFO] "GET https://t.local/indexes/chrononomium" 404 - 9B\n'
        + "".join(f'2026-01-01 00:00:01,000 [INFO] "GET https://t.local/indexes/word{i}" 200 - 9B\n' for i in range(4)),
        encoding="utf-8",
    )
    stop = threading.Event()
    state = {"last": None, "tail": "", "log_done": 0}
    thread = threading.Thread(target=manager._watch_log_for_progress, args=(
        job, log_file, stop, {f"word{i}" for i in range(10)}, "/indexes/", state, 0, 0,
    ))
    thread.start()
    try:
        _wait_until(lambda: state["log_done"] == 4)
        _wait_until(lambda: events and events[-1]["overall_done"] == 4)
        assert events[-1]["overall_total"] == 10
        with open(log_file, "a", encoding="utf-8") as handle:
            handle.write('2026-01-01 00:00:02,000 [INFO] "GET https://t.local/indexes/word4" 200 - 9B\n')
        _wait_until(lambda: events[-1]["overall_done"] == 5)
    finally:
        stop.set()
        thread.join()


def test_the_bar_never_shows_less_than_the_log() -> None:
    from backend.parser.stdout_parser import ParsedProgress

    bar = ParsedProgress(percent=1, index=3, length=100, rate=5, errors=0)
    assert JobManager._with_log_position(bar, {"log_done": 40}).index == 40
    assert JobManager._with_log_position(bar, {"log_done": 2}).index == 3
    assert JobManager._with_log_position(bar, {"log_done": 500}).index == 100


# ---- Raw: only the command, then the results ----------------------------------------------------------------

LAUNCHER = (
    "python.exe -c import dirsearch\nimport re\ntry:\n    import lib.core.logger as _log\nexcept Exception:\n"
    "    pass\nfrom dirsearch.dirsearch import main\nmain() -u https://t/api/ -w w.txt -o out.{extension}"
)


def test_raw_header_is_one_line_even_when_it_had_piled_up() -> None:
    piled = (
        f"# Dirsearch started at 2026-11-26 11:53:59 as: {LAUNCHER}\n{LAUNCHER[LAUNCHER.index('import re'):]}\n"
        "\n301   239B https://t/api/@/  (24ms)\n\n200    1KB https://t/api/x\n\n"
    )
    cleaned = _clean_plain_report(piled, "dirsearch -u https://t/api/ -w w.txt")
    assert cleaned == (
        "# Dirsearch started at 2026-11-26 11:53:59 as: dirsearch -u https://t/api/ -w w.txt\n"
        "301   239B https://t/api/@/  (24ms)\n200    1KB https://t/api/x\n"
    )
    assert _clean_plain_report(cleaned, "dirsearch -u https://t/api/ -w w.txt") == cleaned  # idempotent


def test_display_command_keeps_every_chosen_option_and_none_of_the_plumbing() -> None:
    engine = DirsearchEngine(python_executable="python.exe")
    config = DirsearchJobConfig(
        url="https://t.local/api/", extensions=("php",), force_extensions=True, threads=9,
        headers={"X-Api": "a b"}, cookie="s=1", proxy="http://127.0.0.1:8080", max_rate=20,
        extra_args=("--random-agent",), disabled_default_headers=("keep-alive",),
    )
    shown = engine.display_command(config, wordlist=r"C:\lists\my words.txt")
    assert shown.startswith("dirsearch -u https://t.local/api/ -w ")
    for expected in ('"C:\\lists\\my words.txt"', "-t 9", "-e php", "-f", '-H "X-Api: a b"', "--cookie s=1",
                     "--proxy http://127.0.0.1:8080", "--max-rate 20", "--random-agent"):
        assert expected in shown, expected
    for plumbing in ("python", "import", "-o ", "-O ", "--config", "--log", "--no-color", "--full-url"):
        assert plumbing not in shown, plumbing


def test_tidy_raw_report_cleans_a_finished_job_only(workspace_root, tmp_path: Path) -> None:
    manager = JobManager(DirsearchEngine(python_executable="python.exe"), max_concurrent_jobs=1)
    config = DirsearchJobConfig(url="https://t.local/api/")
    for status in (JobStatus.COMPLETED, JobStatus.PAUSED):
        job = FuzzJob(id=f"job{status.value.lower()}", target_id="t1", project_id="p1", path="/api/",
                      config=config_to_dict(config), status=status, created_at="2026-01-01T00:00:00+00:00",
                      wordlist_sources=["w.txt"])
        manager._jobs[job.id] = job
        base = layout.job_output_base_current("p1", "t1", job)
        base.parent.mkdir(parents=True, exist_ok=True)
        txt = base.parent / f"{base.name}.txt"
        txt.write_text(f"# Dirsearch started at X as: {LAUNCHER}\n\n200 1B https://t.local/api/a\n", encoding="utf-8")
        manager.tidy_raw_report(job.id)
        text = txt.read_text(encoding="utf-8")
        if status == JobStatus.COMPLETED:
            assert text.startswith("# Dirsearch started at X as: dirsearch -u https://t.local/api/ -w w.txt")
            assert "import" not in text
        else:
            assert "import re" in text  # dirsearch may still append to a paused job's report


# ---- dirsearch options list ---------------------------------------------------------------------------------

def test_engine_help_comes_from_the_engine() -> None:
    manager = JobManager(MockDirsearchEngine(), max_concurrent_jobs=1)
    assert "--threads" in manager.engine_help()


# ---- Jobs order -----------------------------------------------------------------------------------------------

def test_jobs_are_listed_by_creation_time_also_after_a_restart(workspace_root, tmp_path: Path) -> None:
    """Real, reported: after closing and opening the app the Jobs list came back in the order the job files were
    read from disk (random ids), not newest first."""
    manager = JobManager(MockDirsearchEngine(every=1), max_concurrent_jobs=5)
    ids = []
    for i in range(6):
        job = manager.create_job(project_id="p1", target_id="t1", path=f"/p{i}/",
                                 config=DirsearchJobConfig(url="https://target.local/"), wordlist_files=[_wordlist(tmp_path, 2)])
        ids.append(job.id)
        time.sleep(0.01)
    _wait_until(lambda: all(manager.get_job(i).status == JobStatus.COMPLETED for i in ids))
    reloaded = JobManager(MockDirsearchEngine(every=1), max_concurrent_jobs=5)
    listed = [j.id for j in reloaded.list_jobs("t1")]
    assert listed == ids  # oldest first; the Jobs table shows them reversed (newest first)
