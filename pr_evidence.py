"""Cross-check public issue timelines against a bounded snapshot of open pull requests."""

import re

from investigation import ScanError, terms


# Ignore template examples, quotes, and code. A reference is evidence of a mention,
# not a guarantee that the PR closes the issue or is still being actively reviewed.
NON_PROSE = re.compile(
    r"<!--.*?(?:-->|\Z)|```.*?(?:```|\Z)|~~~.*?(?:~~~|\Z)|`[^`\n]*`|^[ \t]*>[^\n]*|^    [^\n]*",
    re.S | re.M,
)


def open_pulls(client, repo, issues):
    """One snapshot per scan, shared across all issues. Never return entire PR bodies."""
    numbers = {item["number"] for item in issues}
    name = re.escape(repo)
    # Match standalone #n, owner/repo#n or a canonical Issue URL. Don't take
    # the trailing #n from another repository's qualified reference.
    reference = re.compile(
        r"(?<![\w./#@-])(?:(?:fix(?:es|ed)?|clos(?:es?|ed)|resolv(?:es?|ed))[: \t]{1,16})?"
        rf"(?:https?://github\.com/{name}/issues/|(?:{name})?#)"
        r"([1-9][0-9]{0,9})(?![\w-])", re.I,
    )
    pulls = {}
    status = "complete"
    try:
        for page in (1, 2):
            rows, more = client.get(
                f"/repos/{repo}/pulls?state=open&sort=updated&direction=desc&per_page=50&page={page}"
            )
            if not isinstance(rows, list):
                raise ValueError
            for row in rows:
                number, title, body = row["number"], row["title"], row["body"]
                url = f"https://github.com/{repo}/pull/{number}"
                if (type(number) is not int or number <= 0 or row["html_url"] != url
                        or row["state"] != "open" or not isinstance(title, str)
                        or not (body is None or isinstance(body, str))):
                    raise ValueError
                refs = {}
                for match in reference.finditer(NON_PROSE.sub(" ", title + "\n" + (body or ""))):
                    target = int(match[1])
                    if target in numbers:
                        refs.setdefault(target, match[0])
                link = {"number": number, "title": title, "url": url, "state": "open"}
                pulls[url.lower()] = (link, refs)
            if not more:
                break
        else:
            status = "limited"
    except (ScanError, ValueError, TypeError, KeyError, AttributeError):
        status = "unavailable"
    return pulls, status


def cross_check(issue, prs, timeline, snapshot):
    """Keep positive evidence even when one source fails. Never infer a link from title alone."""
    pulls, status = snapshot
    title = terms(issue["title"])
    similar = []
    for url, (pr, refs) in pulls.items():
        if issue["number"] in refs:
            prs[url] = {**pr, "reference": refs[issue["number"]]}
        elif url not in prs:
            other = terms(pr["title"])
            overlap = len(title & other)
            if overlap >= 3 and 2 * overlap >= max(len(title), len(other)):
                similar.append(pr)
    issue["prCheck"] = {"timeline": timeline, "open": status}
    issue["possiblePrs"] = similar[:3]
    complete = timeline == status == "complete"
    issue["prs"] = list(prs.values()) if prs or complete else None
