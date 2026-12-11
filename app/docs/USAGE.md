# OptiFuzz user guide

Everything OptiFuzz does, screen by screen. Installation and updating are in the [README](../../README.md).

Use OptiFuzz only against systems you own or have explicit permission to test (see the [legal disclaimer](../../README.md#legal-disclaimer)).

## Contents

- [1. Overview](#1-overview)
  - [How work is organised](#how-work-is-organised)
  - [The screens](#the-screens)
  - [Moving around](#moving-around)
- [2. Getting started](#2-getting-started)
- [3. Projects and targets](#3-projects-and-targets)
  - [Projects](#projects)
  - [Targets](#targets)
- [4. Starting a fuzz](#4-starting-a-fuzz)
  - [Where to start one](#where-to-start-one)
  - [Main fields](#main-fields)
  - [Fuzzing inside a path](#fuzzing-inside-a-path)
  - [The wordlist picker](#the-wordlist-picker)
  - [Advanced options](#advanced-options)
  - [What is remembered](#what-is-remembered)
- [5. Managing jobs](#5-managing-jobs)
  - [The job list](#the-job-list)
  - [Job states](#job-states)
  - [Pause, Resume, Stop and Delete](#pause-resume-stop-and-delete)
  - [Details a job was started with](#details-a-job-was-started-with)
  - [Queue and concurrency](#queue-and-concurrency)
  - [Output files](#output-files)
    - [The Raw column](#the-raw-column)
- [6. Auto-pause and early stops](#6-auto-pause-and-early-stops)
- [7. Results](#7-results)
  - [Reading the list](#reading-the-list)
  - [The NEW badge](#the-new-badge)
  - [The Fuzzed tag](#the-fuzzed-tag)
  - [Actions on a path](#actions-on-a-path)
  - [Search, filters and hide rules](#search-filters-and-hide-rules)
- [8. Tree](#8-tree)
- [9. Fuzzing deeper](#9-fuzzing-deeper)
- [10. Exporting](#10-exporting)
  - [Saving an export](#saving-an-export)
  - [Export target (HTML)](#export-target-html)
  - [Export URLs (TXT)](#export-urls-txt)
  - [Export all targets](#export-all-targets)
  - [Outputs mirror](#outputs-mirror)
- [11. Settings](#11-settings)
- [12. Where your data lives](#12-where-your-data-lives)

---

## 1. Overview

### How work is organised

OptiFuzz has three levels. Everything a target produces (jobs, results, tree, notes, reports) stays separate from every other target.

- **Project**: a client, an engagement or a lab.
- **Target**: one host inside a project, defined by a base URL and port.
- **Jobs, Results and Tree**: what you work with inside a target. Jobs are the fuzzes you started, Results is everything they found, and the Tree is the short list of paths you decided to keep.

### The screens

- **Projects**: the start page. Create, search, rename, move and delete projects, and group them in folders.
- **Targets**: opened by clicking a project. Add targets to it, set the project's outputs mirror, and export all its targets at once.
- **Target workspace**: opened by clicking a target. It has the **JOBS**, **RESULTS** and **TREE** tabs and the buttons to export that single target.
- **Settings**: the gear icon at the top right of the header, next to the version number. It holds the app-wide options (see [Settings](#11-settings)).

### Moving around

The line at the top of every page shows where you are, for example `Projects / Demo Project / api.example.com / RESULTS`. Click `Projects` to go back to the project list, or the project name to go back to its targets page. The target name and the tab are only labels; change tab with the workspace tabs.

Each tab remembers its scroll position, so switching between JOBS, RESULTS and TREE takes you back to where you were.

---

## 2. Getting started

1. Start OptiFuzz from the Start menu (Windows) or the application menu (Linux).
2. On **Projects**, type a name, click **+ New Project**, then click the new project.
3. Fill in the target's name and base URL (for example `https://target.example`), click **+ New Target**, then click the target.
4. On **JOBS**, leave the path as `/`, pick a wordlist, optionally type extensions (for example `php,html`) and click **Fuzz**.
5. Watch the job run. When findings appear, open **RESULTS**.
6. On a result, click the fuzz icon <img src="images/icons/fuzz.svg" width="16" alt="fuzz icon"> to fuzz inside that path, or the tree icon <img src="images/icons/tree.svg" width="16" alt="tree icon"> to add it to the Tree.
7. In **TREE**, star what looks interesting and write a note about it.
8. Click **Export target (HTML)** when you want a report.

**Wordlists.** The repository includes one example list, `wordlists/test_wordlist.txt`. For real work, use your own: copy them into the `wordlists` folder of OptiFuzz, or point OptiFuzz at a folder you already have (SecLists, for example) in [Settings](#wordlists-folder).

**Trying it without a real target.** `app/dev/demo-target/` is a small fake website for practising every feature safely. Start it with `python app/dev/demo-target/demo_server.py`, then create a target with base URL `http://127.0.0.1` and port `8910`. Its [walkthrough](../dev/demo-target/README.md) explains what each path returns and what to try.

---

## 3. Projects and targets

### Projects

Type a name and click **+ New Project**. Click a card to open the project; the search box above the cards filters them by name.

The three dots (⋯) at the top right of a card open its menu:

- **Rename**: type the new name in place and press Enter.
- **Move**: see [Folders](#folders).
- **Delete**: removes the project with all its targets, jobs and results.

A small orange dot on a card means something is fuzzing inside it right now. Hover it to see each running job with its target, path and progress, updated live.

#### Folders

Click **+ New folder** (next to **+ New Project**) to group projects. Folders are the yellow cards with a folder icon. Inside one, the page works like Projects but lists only what the folder holds, and anything you create there goes into it. Folders can hold other folders, and the top bar shows the way back (**Projects / Clients / example_client**, each part a link).

- Folders have the same **Rename** and **Delete** as projects, but only an empty folder can be deleted. Two folders in the same place cannot share a name (folder and project names are checked separately).
- **Move** (in the menu of folders and projects) opens a tree of your folders, with projects greyed out for context. Pick the destination, or **Projects (top level)**, and click **Move**. A folder cannot go into itself or one of its subfolders. Moving only changes where something is shown; no project data is touched.

### Targets

Opening a project shows its targets page. To add a target, fill in:

- **Target name**: a label of your choice, for example `api.example.com`. It is used in file names and reports.
- **Base URL**: the scheme and host, for example `https://api.example.com/`.
- **Port** (optional): empty means the scheme's default (443 for `https`, 80 for `http`). The port is added to the URL for you, unless it is the default.

Then click **+ New Target**. Target cards work like project cards (open, rename, delete, orange dot); the search box filters them by name or URL.

The targets page also has two project-wide tools, described in [Exporting](#10-exporting): the **Outputs mirror** and **Export all targets**.

---

## 4. Starting a fuzz

### Where to start one

The **New Fuzz** form is at the top of the JOBS tab.

To fuzz inside a path you already found, click its fuzz icon <img src="images/icons/fuzz.svg" width="16" alt="fuzz icon"> in RESULTS or TREE: the same form opens under that row with the path filled in. Click the icon again to close it.

### Main fields

- **Path**: where to fuzz. `/` fuzzes the whole site, `/api/` fuzzes inside `/api/`. A trailing slash is added if you leave it out, because dirsearch always fuzzes a directory. A query string is kept and sent with every request, after the word: `/search/?lang=en` requests `/search/word?lang=en`.
- **Wordlist**: the list of words to try (see [the picker](#the-wordlist-picker)).
- **Extensions**: comma-separated, for example `php,html`. Left empty, dirsearch uses its default list and the field says *Default extensions activated*; hover it or click inside it to see the list. See [Default extensions](#default-extensions-force-extensions).
- **Threads**: requests in parallel (default 5, at most 500).
- **Fuzz**: starts the job, or queues it if the target is already running as many jobs as it is allowed.

### Fuzzing inside a path

By default the wordlist goes at the end of the path. To put it somewhere else, type `FUZZ` where each word should go. It turns into a blue tag:

- `/api/FUZZ/users` requests `/api/admin/users`, `/api/backup/users`, and so on.
- `/api/v1-FUZZ` requests `/api/v1-admin`, `/api/v1-backup`, and so on.
- `/search/?q=FUZZ` requests `/search/?q=admin`, and so on. `FUZZ` can also be a parameter name (`/search/?FUZZ=1`). In a query the words are sent exactly as they are in the wordlist.

Notes:

- Use `FUZZ` once, and not after a `#`. Backspace or Delete next to the tag removes it whole. If your target already uses `FUZZ` in its paths, change the word in [Fuzz word](#fuzz-word).
- **Force extensions (-f)** is turned off and greyed out while the path has `FUZZ`, since it would add the extension in the middle of the path. It comes back as it was when you remove `FUZZ`. Wordlist lines with `%EXT%` still get extensions.
- In the job list the path shows the tag and is not a link (it is a pattern, not a page). Its Results count, and its **Fuzzed** tag, go to the folder where `FUZZ` sits: `/api/` for `/api/FUZZ/users`, `/search/` for `/search/?q=FUZZ`. There the details table gets a **Path** column with the pattern.
- In Results, paths found with `FUZZ` in the query show that query (`?q=admin`). A fixed query you typed is not shown in the path (hover it to see the full URL) and appears in the job details as `query*`.

### The wordlist picker

Click it to open the files of your [wordlists folder](#wordlists-folder), with subfolders as groups you can expand and collapse. The search box finds files in every folder.

The star <img src="images/icons/star.svg" width="16" alt="star icon"> next to a file makes it the default wordlist for new targets in every project (one at a time). When the form opens, it selects the first of: the last list used on this target, the starred default, the last list you picked anywhere, and the example list.

### Advanced options

Click **Advanced options** under the form to see them.

- **Force extensions (-f)** (on by default): every word is also tried as `word/` and `word.<extension>` for each extension. When off, extensions are only added to wordlist lines with `%EXT%`.
- **Authenticated** (off by default): adds `__AUTH` to the job's output file name, to tell authenticated runs apart. It does not change any request.
- **Auto-pause on status codes**: comma-separated codes that pause the job (default `429,503`); empty turns auto-pause off. See [Auto-pause](#6-auto-pause-and-early-stops).
- **Concurrent fuzzes**: how many jobs of this target run at once (default 2, at most 10). Applies immediately, to this target only.
- **Extra headers (-H)**: one `Name: value` per row; the value may contain colons (`Authorization: Bearer abc:def`). **+ Add header** adds a row, **×** removes it. A row that dirsearch cannot send (not `Name: value`, an invalid name, or a value with non-ASCII characters such as `é` or `…`) turns red with the reason, and the fuzz does not start until you fix or remove it. The row is kept as typed, also after switching tabs.
- **Custom options**: any other dirsearch flag, as on its command line, for example `--max-rate 50 --timeout 10 --proxy 127.0.0.1:8080`. It goes after everything else. **View options**, next to the label, lists every option of the dirsearch OptiFuzz runs (its `--help-all`) with a filter box. Recursion flags are not officially supported: see [Fuzzing deeper](#9-fuzzing-deeper).
- **Default headers**: dirsearch always sends `User-Agent`, `Accept`, `Accept-Encoding`, `Keep-Alive` and `Cache-Control`, and `-H` can only override them. Untick one to stop sending it (for example `Keep-Alive`, which HTTP/2 servers reject). The title shows how many are off.

### What is remembered

Everything on the form except the path is saved automatically as the target's default options, even if you never click Fuzz, and new forms (also those opened from Results and Tree) start from them. Each job keeps the exact options it ran with.

---

## 5. Managing jobs

### The job list

Each job is a row of the **Running / Jobs** table:

- **Status**: the [state](#job-states), sometimes with a tag such as `⚠ auto` or `⚠ stopped early`.
- **Information icon** <img src="images/icons/info.svg" width="16" alt="info icon">: [the details the job was started with](#details-a-job-was-started-with).
- **Buttons**: Resume, Pause and Stop, depending on the state.
- **Path**: the fuzzed path. Click it to open it in your browser.
- **Progress**: percentage and `(done/total)` requests, updated live.
- **Results**: findings of the job, identical ones counted once. Click the number to see them in Results.
- **Rate**: requests per second while running; the average once stopped.
- **Errors**: failed requests over the whole job (not reset by pause and resume).
- **Elapsed**: time actually spent running, over every run. Time paused, auto-paused or failed never counts, even across app restarts.
- **Trash icon** <img src="images/icons/trash.svg" width="16" alt="trash icon">: deletes the job (see [Delete](#pause-resume-stop-and-delete)).

### Job states

| State | Meaning |
|---|---|
| QUEUED | Waiting for a free slot (see [Queue and concurrency](#queue-and-concurrency)) |
| RUNNING | dirsearch is running |
| PAUSED | Stopped at a checkpoint, ready to resume. Paused by you, by [auto-pause](#auto-pause-on-status-codes), by dirsearch [quitting early](#jobs-that-stop-early) or by closing the app |
| COMPLETED | The whole wordlist was requested |
| STOPPED | You stopped it. Its findings are kept, but it cannot be resumed |
| FAILED | It could not run or it crashed (the information button next to the status says why, for example *Unreachable host*). It can be resumed once the cause is fixed |

### Pause, Resume, Stop and Delete

- **Pause** stops the run and remembers the exact position.
- **Resume** continues from that position on paused and failed jobs; only the few requests in flight are repeated. After an auto-pause it has an extra option: see [Choosing what Resume does](#choosing-what-resume-does).
- **Stop** ends the job for good.
- **Delete** (trash icon; not available while the job is queued, running or paused) removes the job with its results and output files. The Tree keeps its paths; their **Fuzzed** tag just stops listing the job.

Progress is saved about every 15 seconds. If the app closes or crashes, running jobs come back paused with the `⚠ auto` tag, ready to resume.

### Details a job was started with

The information icon <img src="images/icons/info.svg" width="16" alt="info icon"> of a job shows what it was launched with: **wordlist**, **extensions** (dirsearch's default list marked `(default)` when it had none), **headers** (plus `query*` when the path had a query string), **options** (threads, force extensions, `AUTH`, auto-pause codes, HTTP method, proxy, disabled default headers, custom options), the start **date** and the [Raw](#the-raw-column) arrow.

Clicking a **Fuzzed** tag in Results or Tree shows the same table, one row per job that fuzzed that path, with two more columns: **Status** and **Results**.

### Queue and concurrency

A target runs at most as many jobs at once as its **Concurrent fuzzes** option allows. The rest wait as QUEUED and start when a running one finishes, pauses or is stopped.

### Output files

Every job writes two files in the target's `outputs` folder (see [Where your data lives](#12-where-your-data-lives)):

- **A `.txt`** with dirsearch's raw output: a first line with the command the job ran (`dirsearch` and every option, as you would type it), then one result per line. This is the file meant for you to read.
- **dirsearch's JSON report**, which is where OptiFuzz reads the results from.

Both are named with the pattern of [Output filenames](#output-filenames), then the job id, plus `__AUTH` when the job is marked **Authenticated**. Deleting the job deletes both.

If the project has an [Outputs mirror](#outputs-mirror), a copy of the `.txt` is also saved in the folder you chose when the job finishes, and deleting the job removes it too.

#### The Raw column

The last column of every details table (the Jobs list and the **Fuzzed** tags in Results and Tree), **Raw**, has an arrow <img src="images/icons/raw.svg" width="16" alt="raw file arrow icon"> on each row that opens that job's `.txt`.

It always opens the **copy in the [Outputs mirror](#outputs-mirror)**, never the original: the originals are what feed OptiFuzz, so they are kept out of reach to avoid changing them by accident. The copy is yours to read, search or edit freely.

- **Hover** the arrow to see the full path of the copy. If the project has no Outputs mirror, or the job has not finished yet (the copy is made when it finishes), the tooltip says so.
- **Click** it to open the file in the program your system uses for `.txt` files.
- **Right-click** it and choose **Copy path** to copy the full path of the copy.

---

## 6. Auto-pause and early stops

### Auto-pause on status codes

A `429` (too many requests) or `503` means the target wants you to slow down, and a firewall may start answering `403` to everything once it notices the fuzzing. The job pauses on the first response with any code listed in **Auto-pause on status codes**; hover its `⚠ auto` tag to see which code it was.

- dirsearch normally ends the whole scan at the first `429`; OptiFuzz turns that off so the job pauses instead.
- Responses that dirsearch hides from its output (such as a `403` page filtered by its wildcard detection) also trigger it, because OptiFuzz reads dirsearch's request log.
- Nothing resumes by itself: check whether the target is down or blocking you, then resume.

### Choosing what Resume does

After an auto-pause, the **Resume** button has a gear <img src="images/icons/gear.svg" width="16" alt="gear icon"> on its right with one option, **Repeat the word that paused it**:

- **Ticked** (default): that word is requested again. Use it when you think the answer was a block.
- **Unticked**: the job goes on after that word. Use it when that path really answers, say, `403` and you were not blocked. The gear shows an orange dot and the Resume tooltip says the word will be skipped.

The choice is remembered for the job. Either way, the job keeps pausing on every code you listed.

### Jobs that stop early

When dirsearch quits before the end of the wordlist, the job is not marked COMPLETED: it is PAUSED where it really stopped, tagged `⚠ stopped early`. The information button next to the tag says why; then resume. Typical reasons:

- Too many request errors in a row (dirsearch gives up after 75). The message adds how many requests failed and the most common error, for example `7x ReadTimeout`.
- dirsearch's own time limit for the target.
- Any other error that aborted the run, such as a connection reset while reading a response.
- The job ended well short of its total without saying why.

---

## 7. Results

The Results tab lists everything dirsearch found for the target, grouped by directory and updated live while jobs run.

### Reading the list

Each row shows the **status** code, the response **size**, two action icons, the **path** and its **redirect**. Paths are indented under their parent directory; the arrow beside a directory folds or unfolds it (remembered). `(10)` next to a directory is its number of direct children, and `(10 · 3 hidden)` means three are hidden by your [hide rules](#hide-rules).

Status colours: purple 1xx, green 2xx, cyan 3xx, yellow 401 and 403, grey other 4xx, orange 429, red 5xx.

A redirect inside the same host shows only its path; one to another host or port shows the full URL in orange, since it leaves the target. Hover a redirect to see its full address, click it to open it.

### The NEW badge

**NEW** marks findings you have not seen yet, so after a new run you only look at what changed. A finding counts as seen once it has been on screen; rows you never scrolled to, or inside a folded directory, stay NEW.

### The Fuzzed tag

Paths that have been fuzzed get a **Fuzzed** tag, in Results and in Tree. Click it to unfold the [details](#details-a-job-was-started-with) of the jobs that fuzzed that path; the number in its Results column links to their findings.

### Actions on a path

- **Open it**: click the path to open it in your browser (chosen in [Settings](#browser-for-opening-results)).
- **Copy it**: right-click a path to copy its full path (`/admin/panel/users`), although the row only shows its last part (`users`). Works in Results, Tree and the job list.
- **Fuzz inside it**: the fuzz icon <img src="images/icons/fuzz.svg" width="16" alt="fuzz icon"> opens the [New Fuzz form](#where-to-start-one) under the row.
- **Add it to the Tree**: the tree icon <img src="images/icons/tree.svg" width="16" alt="tree icon"> adds the path to the Tree, or removes it if it is already there (after asking, since its note would be lost).

### Search, filters and hide rules

All of these are remembered per target, also after restarting the app.

- **Search path…**: shows only paths containing the text.
- **Filters**: **Fuzzed** shows only fuzzed paths; **Status** shows only the codes you list (`200,301`), where `*` is any digit (`2**` is every 2xx).
- **Sorting**: click the **Status** or **Size** header (also in the Tree and in exported reports). Clicks cycle through descending (▼), ascending (▲) and the original order. Children are sorted inside their parent, never moved out of it. Rows with no status or size always go last.
- **View**: **Expand all** and **Collapse all** open or close every folder at once (the Tree has it too).
- **Hide rules**: see below.

#### Hide rules

Hide rules keep rows you do not want to see out of the list. Nothing is deleted: remove the rule and the rows come back.

A rule has up to four fields: **Status**, **Size**, **Parent path** and **Depth**. Fill the ones you need and click **+ Hide**. Empty fields match anything; a result is hidden when it matches every field you filled in:

- **Status** `404` only: hides every 404, whatever its size or where it is.
- **Status** `404` and **Size** `3KB`: hides the 404 responses of exactly 3KB, wherever they are.
- **Parent path** `/static/` only: hides everything under `/static/`, whatever its status or size.
- **Status** `403`, **Size** `3KB` and **Parent path** `/admin/`: hides only the 403 responses of 3KB under `/admin/`.

In **Status** and **Size**, a `*` stands for any one character: `4**` hides every 4xx, `1*KB` hides every size from 10KB to 19KB.

**Depth** is how many levels below **Parent path** the rule reaches: `1` (default) is only its direct children, `0` is everything under it. Without a Parent path it is ignored.

The **Hide rules** button shows how many rules are active. Remove one with the ✕ on its chip; click the rule itself to put its values back in the fields, edit them and click **+ Hide** again.

Tip: in these fields (and in a new target's name and URL), Left and Right at the edge of the text jump to the previous or next field.

---

## 8. Tree

The Tree is the short list of paths you decided matter. **Only what you add appears**, so it stays readable. The root `/` is always there and cannot be removed.

### Adding paths

- **By hand**: type the path in **Add path** (for example `/api/internal`) and press Enter or click **+ Add path**.
- **From Results**: click the tree icon <img src="images/icons/tree.svg" width="16" alt="tree icon"> on a result. It keeps that result's status and size.

Adding a deep path such as `/api/v2/internal` also adds its parents (`/api`, `/api/v2`) as normal rows, showing the status and size Results has for them, if any.

### Working with the tree

- **Star** <img src="images/icons/star.svg" width="16" alt="star icon">: marks a path as interesting (it turns yellow <img src="images/icons/star-filled.svg" width="16" alt="filled star icon">).
- **Note**: type directly in the row; it saves when you click elsewhere.
- **Trash icon** <img src="images/icons/trash.svg" width="16" alt="trash icon">: removes the path and everything under it, after asking. Jobs and results are not touched.
- The path, the fuzz icon <img src="images/icons/fuzz.svg" width="16" alt="fuzz icon">, folding and the [Fuzzed tag](#the-fuzzed-tag) work as in Results.

**Search path…**, **Filters** and **View** also work as in Results; Filters has **Interesting** (starred only) and **Fuzzed**. For **Export URLs (TXT)** see [Exporting](#export-urls-txt).

---

## 9. Fuzzing deeper

OptiFuzz is made for manual, step-by-step exploration and **never recurses on its own**: when a result looks worth exploring, you start that fuzz yourself, as a new job with its own options.

dirsearch's recursion flags (`-r`, `-R` and others) can go in **Custom options**, and the job records everything found, nested paths included. They are **not officially supported**, though: progress and Pause/Resume assume a single pass over the wordlist, so progress only reflects the first level and a resumed job loses dirsearch's recursion queue.

---

## 10. Exporting

Exports let you share your findings, or keep a snapshot, without OptiFuzz. HTML reports need no internet or backend and stay interactive: search, filters, hide rules, folding, sorting and **View** keep working in the file. Each target's report opens with its saved hide rules, search and filters, and the reader can change them.

### Saving an export

In the desktop app, an export button opens a **Save As** window starting in your Downloads folder. Once saved, a notice at the top right of the OptiFuzz window offers:

- **Open file**: HTML reports open in the browser chosen in [Settings](#browser-for-opening-results), brought to the front; other files open with their usual program.
- **Show in folder**: shows the file in your file manager.

The notice closes after a few seconds, or with its ×. In a plain browser tab, the file downloads as usual.

### Export target (HTML)

**Export target (HTML)**, at the top right of the target workspace on every tab, saves one HTML file with that target's jobs, results and tree.

### Export URLs (TXT)

**Export URLs (TXT)**, on the Tree tab, saves a text file with the absolute URL of every path in the tree, one per line, ready to import into scanners, crawlers and similar tools.

### Export all targets

**Export all targets**, on the targets page, saves every target of the project at once. The arrow on its right picks the format (remembered); the file is only saved when you click the button itself.

- **Separate reports (.zip)**: one HTML report per target.
- **Combined report (.html)**: one page with every target and navigation between them.

**The Raw column in reports.** A report is meant to be shared, so it never contains paths from your computer: hovering the Raw arrow shows only the raw file's **name**, and clicking or right-clicking it offers **Copy filename**.

### Outputs mirror

The outputs mirror keeps a copy of every job's raw `.txt` in a folder you choose, outside OptiFuzz. It is set per project, at the top of the project's targets page: type the folder path or pick it with the folder button <img src="images/icons/folder.svg" width="16" alt="folder icon">.

- Each job's `.txt` is copied when the job finishes, into a subfolder named after its target. Jobs already finished are copied when you set the folder.
- Changing the folder moves the copies already made to the new one.
- Deleting a job removes its copy.
- Emptying the field turns the mirror off; copies already made are left where they are.

The originals inside OptiFuzz are never moved or changed. The mirror copy is what the [Raw column](#the-raw-column) opens.

---

## 11. Settings

The gear icon at the top right opens the settings. Each entry has its own page; the back arrow returns to the list.

### Browser for opening results

The browser that opens a path or redirect when you click it. Pick one of the browsers found on your computer, or type the path of another one's executable and click **Use**.

### Output filenames

The pattern for each job's [output files](#output-files), with `{target}` (the target's name), `{port}` and `{path}` (the fuzzed path, slashes turned into underscores). The default, `dirsearch_{target}_{port}`, shows as a hint; empty the field to go back to it. The job id is always added at the end so no two jobs share a file, and an example of the final name shows below the field. It applies to jobs created after saving and survives restarts and updates.

**Tip: avoid `{path}` on Windows.** Deep paths make very long names, and a `.zip` made with the Windows built-in tools can then fail to extract (Windows limits full paths to about 260 characters). 7-Zip handles them; Linux has no such limit. That is why the default leaves `{path}` out.

### Default extensions (Force extensions)

What a fuzz uses when you type no extensions. It matters most with **Force extensions** on, where every word is also tried with each of them.

- **Empty** (the default after installing): dirsearch's built-in list, `php,asp,aspx,jsp,html,htm`, as when running dirsearch by hand.
- **Use no extensions instead**: no extensions at all.
- **Your own comma-separated list**: used instead.

Extensions typed in a fuzz always take priority. The New Fuzz form shows *Default extensions activated* when this list applies, and job details mark it `(default)`.

### Wordlists folder

The folder the wordlist picker reads. Empty means the `wordlists` folder that comes with OptiFuzz; otherwise type or pick a folder you already have. Its subfolders appear as groups in the picker. OptiFuzz never changes it.

### Fuzz word

The word that marks where the wordlist goes in a path (see [Fuzzing inside a path](#fuzzing-inside-a-path)). `FUZZ` by default; type another of 3 to 32 letters, digits or underscores, or empty the field to go back to `FUZZ`. Existing jobs keep the word they were made with.

### Desktop app port

The local port the app listens on, always on `127.0.0.1`. Empty means the default, 58947. Takes effect the next time you start OptiFuzz.

### Display zoom (Linux)

Scales the whole interface from 50 to 300 percent, immediately and remembered. Empty means automatic. On Windows the app follows the system's display scaling.

### Updates

**Check for updates** compares your copy with the repository you installed it from. If there is a newer version, **Update now** downloads it, refreshes the dependencies and restarts OptiFuzz. Running and queued jobs are paused first; resume them afterwards. Your projects, targets, jobs and wordlists are kept (see [Where your data lives](#12-where-your-data-lives)). It works on any copy installed with `git clone` and refuses to overwrite files you modified yourself.

---

## 12. Where your data lives

Your projects, targets, jobs and settings are stored outside the program folder, so they survive updates. The data folder is:

- **Windows**: `%APPDATA%\OptiFuzz\workspace` (usually `C:\Users\<you>\AppData\Roaming\OptiFuzz\workspace`)
- **Linux**: `~/.local/share/OptiFuzz/workspace`

Everything below is inside that folder:

```text
workspace/
├── app_settings.json                      app-wide settings
└── projects/
    └── <project>/
        ├── project.json
        └── targets/
            └── <target>/
                ├── target.json
                ├── tree.json              the Tree
                ├── hide_rules.json        the Results hide rules
                ├── results_seen.json      what you have already seen (NEW badge)
                ├── outputs/               the raw .txt and JSON report of each job
                └── jobs/                  one file per job, plus its working files
```

Folder names for projects, targets and jobs are generated by OptiFuzz. Everything is stored as plain JSON and dirsearch's untouched output, written so that a crash cannot corrupt it.

---

*Back to the [README](../../README.md).*
