from __future__ import annotations

import re
from urllib.parse import urlsplit
from typing import Any

from backend.models.discovery import Discovery
from backend.models.job import FuzzJob
from backend.models.timestamps import now_iso
from backend.models.tree_node import TreeNode
from backend.persistence import layout
from backend.persistence.atomic import read_json, write_json_atomic
from backend.persistence.slug import make_id


class TreeNodeNotFoundError(Exception):
    pass


def normalize_path(path: str) -> str:
    """Only enforces a leading "/" -- deliberately does NOT touch a trailing
    slash. Used to strip it here (so "/api/admin/" and "/api/admin" always
    landed on one node), but that silently diverged from a job's own `path`
    (which keeps whatever the pentester actually fuzzed, slash or not),
    producing a real, reported bug: fuzzing "/path/" showed the "Fuzzed" tag
    on a node stripped to "/path", and results grouping (frontend's own
    `normalizeKey`, used for grouping only, never storage) could disagree
    with which node that tag landed on. Storing exactly what was sent keeps
    one single source of truth end-to-end -- grouping/matching still goes
    through the frontend's own `normalizeKey` where two forms need to be
    treated as "the same place" (e.g. Results grouping a child under its
    parent), but the stored/displayed path itself is never mutated."""
    path = path.strip()
    if not path:
        raise ValueError("path is required")
    if len(path) > 2000:
        raise ValueError("The path must be 2000 characters or fewer")
    if any(ord(ch) < 32 or ord(ch) == 127 for ch in path):
        raise ValueError("The path cannot contain control characters")
    if "://" in path:  # a whole URL was pasted: only its path part belongs in the tree
        parts = urlsplit(path)
        path = (parts.path or "/") + (f"?{parts.query}" if parts.query else "")
    cut = min((i for i in (path.find("?"), path.find("#")) if i != -1), default=len(path))
    head, tail = path[:cut], path[cut:]
    segments: list[str] = []
    for segment in head.split("/"):
        if segment in ("", "."):
            continue
        if segment == "..":
            if segments:
                segments.pop()  # "/a/../b" is "/b"; going above the root stays at the root
            continue
        segments.append(segment)
    head = "/" + "/".join(segments)
    if segments and path[:cut].endswith("/"):
        head += "/"
    return head + tail


def _load_nodes(project_id: str, target_id: str) -> dict[str, TreeNode]:
    path = layout.tree_file(project_id, target_id)
    if not path.is_file():
        return {}
    data = read_json(path)
    return {n["id"]: TreeNode.from_dict(n) for n in data.get("nodes", [])}


def _save_nodes(project_id: str, target_id: str, nodes: dict[str, TreeNode]) -> None:
    write_json_atomic(
        layout.tree_file(project_id, target_id),
        {"nodes": [n.to_dict() for n in nodes.values()]},
    )


def _ensure_ancestors(nodes: dict[str, TreeNode], project_id: str, target_id: str, path: str) -> bool:
    """Adding "/a/b/c" also adds "/a" and "/a/b" as real nodes of their own --
    they're part of the tree now, with their own note, interesting flag, status
    and deletion, not just placeholders implied by a deeper path. Returns
    whether anything new was added."""
    key = _key_for_comparison(path)
    # A "/" inside a query belongs to the query: "/search/?file=../../etc/passwd" sits under "/search" only.
    query_at = key.find("?")
    segments = [s for s in (key if query_at == -1 else key[:query_at]).split("/") if s]
    existing = {_key_for_comparison(n.path) for n in nodes.values()}
    changed = False
    last = len(segments) + 1 if query_at != -1 else len(segments)
    for depth in range(1, last):
        ancestor = "/" + "/".join(segments[:depth])
        if ancestor in existing:
            continue
        node = TreeNode(
            id=make_id(ancestor), project_id=project_id, target_id=target_id, path=ancestor,
            created_at=now_iso(), discoveries=[Discovery(source="ancestor", at=now_iso())],
        )
        nodes[node.id] = node
        existing.add(ancestor)
        changed = True
    return changed


def _find_by_path(nodes: dict[str, TreeNode], path: str) -> TreeNode | None:
    for node in nodes.values():
        if node.path == path:
            return node
    return None


def list_nodes(project_id: str, target_id: str) -> list[TreeNode]:
    nodes = _load_nodes(project_id, target_id)
    if not any(n.path == "/" for n in nodes.values()):
        # The root is always part of the tree, whether or not it's ever been
        # explicitly fuzzed or added to it -- undeletable (see delete_node
        # below), with its own note/interesting/fuzz-history like any other
        # node. String-sorts first on its own ("/" is a prefix of every
        # other path), so no separate "show root first" logic is needed.
        add_path(project_id, target_id, "/", source="root")
        nodes = _load_nodes(project_id, target_id)
    # Trees saved before ancestors became real nodes get their missing ones here, once.
    changed = False
    for node in list(nodes.values()):
        changed |= _ensure_ancestors(nodes, project_id, target_id, node.path)
    if changed:
        _save_nodes(project_id, target_id, nodes)
    return sorted(nodes.values(), key=lambda n: n.path)


def get_node(project_id: str, target_id: str, node_id: str) -> TreeNode:
    node = _load_nodes(project_id, target_id).get(node_id)
    if node is None:
        raise TreeNodeNotFoundError(node_id)
    return node


def add_path(
    project_id: str,
    target_id: str,
    path: str,
    *,
    source: str = "manual",
    job_id: str | None = None,
    status: int | None = None,
    size: str | None = None,
) -> TreeNode:
    """Add a path to the tree, or -- if it's already there -- record this as
    another Discovery on the existing node rather than duplicating it
   ."""
    normalized = normalize_path(path)
    nodes = _load_nodes(project_id, target_id)
    node = _find_by_path(nodes, normalized)
    _ensure_ancestors(nodes, project_id, target_id, normalized)
    discovery = Discovery(source=source, at=now_iso(), job_id=job_id, status=status, size=size)

    if node is None:
        # make_id() slugifies the path for the id, and "/" has no
        # alphanumeric characters to slugify -- give the root a fixed,
        # literal id instead (still passes validate_safe_id's [a-z0-9-]
        # pattern) rather than crashing on that one path.
        node_id = "root" if normalized == "/" else make_id(normalized)
        node = TreeNode(
            id=node_id,
            project_id=project_id,
            target_id=target_id,
            path=normalized,
            created_at=now_iso(),
            discoveries=[discovery],
        )
        nodes[node.id] = node
    else:
        node.discoveries.append(discovery)

    _save_nodes(project_id, target_id, nodes)
    return node


def record_fuzz_discoveries(
    project_id: str,
    target_id: str,
    job_id: str,
    findings: list[tuple[str, int, str | None]],
) -> None:
    """Real, reported bug (2026-09-25): a path added to the tree manually
    (or via /from-result) never updated again once a later fuzz job
    actually discovered a real hit at that exact path -- its status/size
    stayed whatever (or nothing) it was first recorded with, even though
    Results clearly showed a fresh, real finding there. This is the
    server-side half of that fix: called once per results batch (see
    JobManager._flush_results), so a busy job doesn't re-load/re-save the
    tree file once per individual result.

    Deliberately only ever UPDATES an existing node -- never creates one.
    Auto-creating a tree node for every single discovered path here would
    duplicate what Results' own "Add to TREE" button/hierarchy is for; the
    tree is still an intentional, curated list of paths a pentester chose
    to track, this just keeps an already-tracked one honest."""
    if not findings:
        return
    nodes = _load_nodes(project_id, target_id)
    if not nodes:
        return
    by_path = {node.path: node for node in nodes.values()}
    by_key = {_key_for_comparison(node.path): node for node in nodes.values()}
    changed = False
    for path, status, size in findings:
        exact = normalize_path(path)
        node = by_path.get(exact)
        if node is None:
            # "/es" and "/es/" are one place: a hit at one spelling refreshes the tracked other one, so
            # a "/es" that was recorded as a 302 shows the 200 of "/es/" once a fuzz finds it. It never
            # fills a node that has no status yet, and a redirect never replaces an answer.
            node = by_key.get(_key_for_comparison(exact))
            if node is not None and (latest_status(node) is None or status in REDIRECT_STATUSES):
                node = None  # a node with no status stays "-" until a fuzz hits its own path
        if node is None:
            continue
        node.discoveries.append(
            Discovery(source="fuzz", at=now_iso(), job_id=job_id, status=status, size=size)
        )
        changed = True
    if changed:
        _save_nodes(project_id, target_id, nodes)


def set_interesting(project_id: str, target_id: str, node_id: str, interesting: bool) -> TreeNode:
    nodes = _load_nodes(project_id, target_id)
    node = nodes.get(node_id)
    if node is None:
        raise TreeNodeNotFoundError(node_id)
    node.interesting = interesting
    _save_nodes(project_id, target_id, nodes)
    return node


def set_note(project_id: str, target_id: str, node_id: str, note: str) -> TreeNode:
    nodes = _load_nodes(project_id, target_id)
    node = nodes.get(node_id)
    if node is None:
        raise TreeNodeNotFoundError(node_id)
    node.note = note
    _save_nodes(project_id, target_id, nodes)
    return node


def _key_for_comparison(path: str) -> str:
    """Same idea as the frontend's own normalizeKey() -- a trailing slash
    never changes which node a path refers to. Comparison-only: never used
    to mutate a stored path (see normalize_path's own docstring)."""
    return path[:-1] if path != "/" and path.endswith("/") else path


def _self_and_descendants(nodes: dict[str, TreeNode], path: str, exact_self: bool = False) -> list[str]:
    """`exact_self`: the node itself only matches with its own spelling -- "/es" and "/es/" are two
    different nodes (each its own answer), so removing one must leave the other. Everything under
    the place goes either way."""
    target_key = _key_for_comparison(path)
    prefix = f"{target_key}/"  # never "/" itself -- callers reject root before this runs
    return [
        node_id
        for node_id, node in nodes.items()
        if (node.path == path if exact_self else _key_for_comparison(node.path) == target_key)
        or _key_for_comparison(node.path).startswith(prefix)
    ]


def delete_node(project_id: str, target_id: str, node_id: str) -> list[str]:
    """Deletes a node -- and explicit request: any other REAL node whose
    path is a descendant of it too, not just the one node_id. Before this,
    deleting a manually-added parent path (one WITH real children already
    in the tree, e.g. "/admin" when "/admin/panel" was separately added)
    only removed the parent's own entry -- the hierarchy walk in
    tree_service.list_nodes()/the frontend's own buildPathHierarchy()
    still implies "/admin" exists (any real descendant's own key walks
    back up through it), so it immediately reappeared as a synthetic
    placeholder, making the parent effectively undeletable in practice.

    Returns every node id actually removed (the requested one, first,
    followed by any cascaded descendants) -- purely informational for a
    caller that wants to know what happened; nothing in this app's own
    API currently uses it beyond a 204 response.
    """
    nodes = _load_nodes(project_id, target_id)
    node = nodes.get(node_id)
    if node is None:
        raise TreeNodeNotFoundError(node_id)
    if node.path == "/":
        raise ValueError('The tree root ("/") cannot be removed.')

    twin_stays = any(
        other.id != node_id and _key_for_comparison(other.path) == _key_for_comparison(node.path)
        for other in nodes.values()
    )
    if twin_stays:
        # "/es" and "/es/" are two nodes of ONE place: the place (and everything under it) is still
        # in the tree through the other one, so only this node goes.
        to_delete = [node_id]
    else:
        to_delete = _self_and_descendants(nodes, node.path, exact_self=True)
    for did in to_delete:
        del nodes[did]
    _save_nodes(project_id, target_id, nodes)
    return to_delete


def delete_subtree(project_id: str, target_id: str, path: str) -> list[str]:
    """Same cascading delete as delete_node(), but starting from a PATH
    rather than an existing node's id -- for a SYNTHETIC ancestor (one
    implied purely by a deeper real path, e.g. deleting "/path1" when only
    "/path1/path2/test" was ever actually added) that has no real node of
    its own to call delete_node() with at all. Explicit follow-up report:
    delete_node()'s own cascading fix didn't cover this case, since a
    synthetic node was never delete-able in the first place (no id to
    delete). Removes every real node at exactly this path or under it;
    a no-op (returns an empty list, doesn't raise) if nothing real is
    actually there -- unlike delete_node(), there's no "node not found"
    error to raise, a synthetic path not existing as a real node is the
    expected, common case.
    """
    normalized = normalize_path(path)
    if _key_for_comparison(normalized) == "/":
        raise ValueError('The tree root ("/") cannot be removed.')

    nodes = _load_nodes(project_id, target_id)
    to_delete = _self_and_descendants(nodes, normalized)
    if not to_delete:
        return []
    for did in to_delete:
        del nodes[did]
    _save_nodes(project_id, target_id, nodes)
    return to_delete


def latest_status(node: TreeNode) -> dict[str, Any] | None:
    for discovery in reversed(node.discoveries):
        if discovery.status is not None:
            return {"status": discovery.status, "size": discovery.size, "at": discovery.at}
    return None


def fuzz_history(node: TreeNode, jobs: list[FuzzJob]) -> list[dict[str, Any]]:
    """Every Fuzz Job launched directly against this node's own path -- a
    node can be fuzzed multiple times, each an independent history entry,
    never overwriting the last."""
    return fuzz_history_for_path(node.path, jobs)


def fuzz_history_for_path(path: str, jobs: list[FuzzJob]) -> list[dict[str, Any]]:
    # A job's path may carry a query string ("/gs/htc/?a=a"); the node it
    # fuzzed is the path before it. "/x" and "/x/" are the same place for
    # matching; tree_views then shows the tag on one of the two rows only.
    def directory(value: str) -> str:
        return value.rstrip("/") or "/"

    wanted = directory(path)
    matching = [
        j for j in jobs
        if directory(normalize_path(j.fuzzed_path)) == wanted
    ]
    matching.sort(key=lambda j: j.created_at, reverse=True)
    return [
        {
            "job_id": j.id,
            "path": j.path,  # a job made with the fuzz word keeps its pattern ("/api/FUZZ/users")
            "fuzz_keyword": j.fuzz_keyword,
            "status": j.status.value,
            "wordlist_sources": j.wordlist_sources,
            "extensions": j.config.get("extensions", []),
            "created_at": j.created_at,
            "ended_at": j.ended_at,
            "result_count": j.result_count,
            "output_stem": j.output_stem,
            "raw_filename": j.raw_filename,
            "pause_on_status": j.pause_on_status,
            "error_reason": j.error_reason,
            # Full config too (threads, headers, method, filters, ...) --
            # the UI's "already fuzzed" detail shows every option a fuzz
            # actually ran with, not just wordlist/extensions.
            "config": j.config,
        }
        for j in matching
    ]


REDIRECT_STATUSES = (301, 302, 303, 307, 308)


def primary_paths(entries: list[tuple[str, int | None]]) -> dict[str, str]:
    """For each place (path without its trailing slash), which of its rows carries the
    Fuzzed tag when "/x" and "/x/" both exist: a row that is not a redirect, then the
    one with the slash (what dirsearch requests as the directory), then the first.
    Servers differ -- "/x" -> 301 -> "/x/" on one, "/x/" -> 308 -> "/x" on another --
    so the rule looks at the answers, never assumes which spelling is the real one.
    Mirrors pickPrimaryItem in the frontend."""
    groups: dict[str, list[tuple[str, int | None]]] = {}
    for path, status in entries:
        groups.setdefault(_key_for_comparison(path), []).append((path, status))
    chosen: dict[str, str] = {}
    for key, rows in groups.items():
        pool = [r for r in rows if r[1] not in REDIRECT_STATUSES] or rows
        pool = sorted(pool, key=lambda r: (not r[0].endswith("/") and r[0] != "/", r[0]))
        chosen[key] = pool[0][0]
    return chosen


def _created_implied(node: TreeNode) -> bool:
    """A node that came into the tree because a deeper path was added ("/a" and "/a/b" for "/a/b/c"): it stands
    for the folder, whichever of its two spellings answered. A later fuzz that hits "/a/b" (the 301 to "/a/b/")
    must not hide the folder's real answer either."""
    return bool(node.discoveries) and node.discoveries[0].source == "ancestor"


def _implied_parent_status(path: str, latest: dict[str, dict[str, Any]]) -> dict[str, Any] | None:
    """The status/size Results has for an implied parent. Real, reported bug: adding "/a/b/c" to the tree
    left its parent "/a/b" at "-" although Results showed it with a status and size -- the parent was created
    as "/a/b" and dirsearch had found the folder as "/a/b/". Either spelling is the same place here; a real
    answer wins over a redirect, then the spelling of the node itself."""
    key = _key_for_comparison(path)
    spellings = [path] + [p for p in (key, f"{key}/") if p != path]
    found = [latest[p] for p in spellings if p in latest]
    real = [s for s in found if s["status"] not in REDIRECT_STATUSES]
    return (real or found or [None])[0]


def node_to_view(node: TreeNode, jobs: list[FuzzJob]) -> dict[str, Any]:
    data = node.to_dict()
    data["status"] = latest_status(node)
    data["fuzz_history"] = fuzz_history(node, jobs)
    return data


def tree_views(project_id: str, target_id: str, jobs: list[FuzzJob], results: list[Any]) -> list[dict[str, Any]]:
    """Every node, with its status and Fuzzed history. A node's own stored
    discovery wins; if it has none yet, the latest result found at its exact
    path fills it in -- exact, not normalized: "x/" and "x" never share a result."""
    latest: dict[str, dict[str, Any]] = {}
    for result in results:
        latest[result.path] = {"status": result.status, "size": result.size, "at": None}
    views = []
    for node in list_nodes(project_id, target_id):
        view = node_to_view(node, jobs)
        if view["status"] is None:
            view["status"] = latest.get(node.path)
        if _created_implied(node) and (view["status"] is None or view["status"]["status"] in REDIRECT_STATUSES):
            view["status"] = _implied_parent_status(node.path, latest) or view["status"]
        views.append(view)
    primary = primary_paths(
        [(v["path"], v["status"]["status"] if v["status"] else None) for v in views]
    )
    for view in views:
        if primary[_key_for_comparison(view["path"])] != view["path"]:
            view["fuzz_history"] = []
    return views
