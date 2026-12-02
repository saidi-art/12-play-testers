#!/usr/bin/env python3
"""Daily baseline check for the two KubeAI agent-facing hosts.

Reads the endpoints the A2A automation pack lists and opens ONE GitHub
issue if anything sits off its baseline. assurance.kubeai.info/a2a
returning 404 is the EXPECTED baseline (no /a2a endpoint exists there by
design, settled in PR #8 on saidi-art/agent-assurance); alert only if it
starts returning something else.
"""

import json
import os
import sys
import urllib.error
import urllib.request

REPO = os.environ.get("GITHUB_REPOSITORY", "saidi-art/12-play-testers")
EXPECTED = {
    "https://play.kubeai.info/": 200,
    "https://play.kubeai.info/.well-known/agent-card.json": 200,
    "https://play.kubeai.info/a2a": 200,
    "https://play.kubeai.info/availability.json": 200,
    "https://play.kubeai.info/llms.txt": 200,
    "https://assurance.kubeai.info/": 200,
    "https://assurance.kubeai.info/.well-known/agent-card.json": 200,
    # 404 is the baseline here by design (PR #8); anything else is breakage.
    "https://assurance.kubeai.info/a2a": 404,
    "https://assurance.kubeai.info/llms.txt": 200,
}
# The A2A endpoint's GET is a static descriptor; the abuse budgets only apply to POST, so the
# rate-limit check has to POST. The baseline for this deliberately invalid probe is 400
# (it carries no A2A-Version header).
A2A_POST_URL = "https://play.kubeai.info/a2a"
TITLE = "Site check: an endpoint is off its expected baseline"


def status(url):
    req = urllib.request.Request(url, method="GET", headers={"User-Agent": "kubeai-daily-check/1.0"})
    try:
        with urllib.request.urlopen(req, timeout=30) as r:
            return r.status
    except urllib.error.HTTPError as e:
        return e.code
    except Exception as e:
        return -1


def post_a2a():
    """POST an invalid A2A request. Returns (status, body text); 400 is the baseline.

    A 429 means the endpoint's abuse budgets are refusing clients, so a real client may be
    blocked even though every GET still looks healthy.
    """
    req = urllib.request.Request(
        A2A_POST_URL,
        method="POST",
        data=b"{}",
        headers={"Content-Type": "application/json",
                 "User-Agent": "kubeai-daily-check/1.0"},
    )
    try:
        with urllib.request.urlopen(req, timeout=30) as r:
            return r.status, r.read(600).decode(errors="replace")
    except urllib.error.HTTPError as e:
        return e.code, e.read(600).decode(errors="replace")
    except Exception:
        return -1, ""


def gh(path, token, method="GET", body=None):
    req = urllib.request.Request(
        f"https://api.github.com{path}",
        method=method,
        headers={
            "Accept": "application/vnd.github+json",
            "Authorization": f"Bearer {token}",
            "X-GitHub-Api-Version": "2022-11-28",
        },
        data=json.dumps(body).encode() if body is not None else None,
    )
    with urllib.request.urlopen(req) as r:
        return json.loads(r.read().decode() or "{}")


def main():
    breakages = []
    for url, want in EXPECTED.items():
        got = status(url)
        mark = "ok" if got == want else "OFF BASELINE"
        print(f"{got:>4} (want {want}) {mark}: {url}")
        if got != want:
            breakages.append(f"- `{url}` returned **{got}** (expected {want})")

    code, body = post_a2a()
    mark = "ok" if code == 400 else "OFF BASELINE"
    print(f"{code:>4} (want 400) {mark}: POST {A2A_POST_URL}")
    if code == 429:
        breakages.append(
            f"- `POST {A2A_POST_URL}` returned **429** (rate limited): the abuse budgets "
            "are refusing clients, so a real client may be blocked. Search the function "
            "log for `a2a rate limit` to see which budget and client triggered it. "
            f"Probe response: `{body.strip()[:300]}`")
    elif code != 400:
        breakages.append(
            f"- `POST {A2A_POST_URL}` returned **{code}** (expected 400 for a request "
            "without the A2A-Version header)")

    if not breakages:
        print("All endpoints on baseline.")
        sys.exit(0)

    token = os.environ.get("GITHUB_TOKEN")
    body = (
        "The daily baseline check found endpoints off their expected state.\n\n"
        + "\n".join(breakages)
        + "\n\nReminder: `assurance.kubeai.info/a2a` returning **404** is the "
        "expected baseline (no /a2a endpoint exists there by design). It only "
        "alerts when it returns something else.\n"
        "_This issue is opened at most once per breakage day; check for a "
        "newer one before debugging._")
    if token:
        open_issues = gh(
            f"/repos/{REPO}/issues?state=open&per_page=100", token)
        existing = [i for i in open_issues if i.get("title") == TITLE
                    and "pull_request" not in i]
        if existing:
            print(f"::notice::open issue #{existing[0]['number']} already "
                  "tracks this; not duplicating.")
        else:
            issue = gh("/repos/" + REPO + "/issues", token, "POST",
                       {"title": TITLE, "body": body})
            print(f"::notice::opened issue #{issue['number']}.")
    else:
        print("::error::breakage but no GITHUB_TOKEN: " + "; ".join(breakages))
        sys.exit(1)


if __name__ == "__main__":
    main()
