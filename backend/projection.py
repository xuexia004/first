"""Server-side allowlist for the cross-device projection of a contribution.

Local copies, patches, raw test results and unreviewed history have no fields here.
The browser also uses this projection before transmitting records.
"""
import re
from typing import Annotated, Literal, Self

from pydantic import BaseModel, ConfigDict, Field, model_validator

REPO = r"[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,37}[a-zA-Z0-9])?/[a-zA-Z0-9_.-]{1,100}"
ISSUE_ID = re.compile(rf"(?:demo:)?{REPO}#[1-9][0-9]{{0,10}}")
# An Issue key without a suffix is its original conversation. Further pages
# use separate versioned records so continuing a chat never evicts older turns.
CHAT_ID = re.compile(rf"(?P<thread>overview|{ISSUE_ID.pattern}(?:~[a-f0-9]{{24}})?)(?::p[1-9][0-9]{{0,3}})?")
Number = Annotated[int, Field(gt=0, le=99_999_999_999)]
Name = Annotated[str, Field(max_length=200)]
Coverage = Literal["complete", "limited", "unavailable"]


class Schema(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True, str_max_length=131072)

    @model_validator(mode="after")
    def valid_fields(self) -> Self:
        for key in self.model_fields_set:
            value = getattr(self, key)
            # Optional TypeScript fields are omitted. Only explicit nullable
            # fields (such as unverified evidence) and tombstones accept null.
            if value is None and not type(self).model_fields[key].is_required():
                raise ValueError("unexpected null")
            items = value if isinstance(value, list) else [value]
            if any(isinstance(v, str) and "\x00" in v for v in items):
                raise ValueError("PostgreSQL JSONB cannot contain NUL")
        return self


class Profile(Schema):
    skills: list[Annotated[str, Field(min_length=1, max_length=100)]] = Field(max_length=50)
    # Existing accounts have only the skills field. Keep all additions optional.
    displayName: str = Field(default="", max_length=40)
    bio: str = Field(default="", max_length=180)
    experience: Literal["any", "beginner", "intermediate", "advanced"] = "any"
    timeBudget: Literal["any", "short", "medium", "long"] = "any"


class Turn(Schema):
    q: str = Field(max_length=1200)
    answer: str = Field(max_length=32768)
    mode: Name
    context: Name | None = None


class Conversation(Schema):
    turns: list[Turn] = Field(max_length=10)


class Pull(Schema):
    number: Number
    title: str
    url: str
    state: Literal["open", "closed", "merged", "draft"]
    reference: str | None = None


class Discussion(Schema):
    author: Name
    body: str
    url: str


class CoverageCheck(Schema):
    timeline: Coverage
    open: Coverage


class Issue(Schema):
    repo: str = Field(pattern=rf"^{REPO}$")
    number: Number
    title: str
    body: str
    labels: list[Name] = Field(max_length=500)
    updatedAt: Name
    comments: int = Field(ge=0, le=10**10)
    assignees: list[Name] = Field(max_length=100)
    prs: list[Pull] | None = Field(max_length=300)
    possiblePrs: list[Pull] | None = Field(default=None, max_length=3)
    prCheck: CoverageCheck | None = None
    discussion: list[Discussion] | None = Field(max_length=3)
    url: str
    language: Name
    summary: str | None = None
    suggestion: str | None = None
    demo: bool = False
    pending: bool = False

    @model_validator(mode="after")
    def links(self) -> Self:
        if self.repo.split("/")[1] in {".", ".."}:
            raise ValueError("repo")
        expected = "" if self.demo else f"https://github.com/{self.repo}/issues/{self.number}"
        if self.url != expected:
            raise ValueError("issue link")
        for comment in self.discussion or []:
            pattern = "" if self.demo else re.escape(expected) + r"#issuecomment-[0-9]+"
            if not re.fullmatch(pattern, comment.url, re.I):
                raise ValueError("comment link")
        for pr in (self.prs or []) + (self.possiblePrs or []):
            pattern = "" if self.demo else rf"https://github\.com/{REPO}/pull/{pr.number}"
            if not re.fullmatch(pattern, pr.url):
                raise ValueError("pull link")
        return self


class Basis(Schema):
    summary: str
    verification: str
    run: int | None = Field(default=None, ge=0, le=2**53 - 1)


class Tracking(Schema):
    number: Number
    title: str
    url: str
    state: Literal["open", "closed", "merged", "draft"]
    updatedAt: Name
    comments: int = Field(ge=0, le=10**10)


class ReviewMemo(Schema):
    number: Number
    memo: str


class PullDraft(Schema):
    title: str | None = None
    body: str | None = None
    bodyBasis: Basis | None = None
    fork: Name | None = None
    head: str | None = None
    tracked: Tracking | None = None
    memo: str | None = None
    memoHistory: list[ReviewMemo] | None = None

    @model_validator(mode="after")
    def known_provenance(self) -> Self:
        if (self.body is None) != (self.bodyBasis is None):
            raise ValueError("unversioned draft")
        numbers = [item.number for item in self.memoHistory or []]
        if len(numbers) != len(set(numbers)) or (self.tracked and self.tracked.number in numbers):
            raise ValueError("ambiguous PR memo")
        return self


class Work(Schema):
    evidenceAlert: Literal["changed", "closed", "unavailable"] | None = None
    archived: bool | None = None
    startedAt: Name | None = None
    via: Literal["feed", "search", "scan", "demo", "trends"] | None = None
    step: int | None = Field(default=None, ge=0, le=4)
    touched: Name | None = None
    summary: str | None = None
    pr: PullDraft | None = None


class Note(Schema):
    activeDays: list[Annotated[str, Field(pattern=r"^\d{4}-\d{1,2}-\d{1,2}$")]] | None = Field(default=None, max_length=168)
    issue: Issue
    saved: bool | None = None
    via: Literal["feed", "search", "scan", "demo", "trends"] | None = None
    draft: str | None = None
    verified: list[Annotated[int, Field(ge=0, le=2)]] | None = Field(default=None, max_length=3)
    work: Work | None = None

    @model_validator(mode="after")
    def tracking_link(self) -> Self:
        tracked = self.work and self.work.pr and self.work.pr.tracked
        if tracked:
            expected = "" if self.issue.demo else f"https://github.com/{self.issue.repo}/pull/{tracked.number}"
            if tracked.url.lower() != expected.lower():
                raise ValueError("tracking link")
        return self


class Change(Schema):
    kind: Literal["note", "profile", "conversation"]
    key: str = Field(max_length=256)
    version: int = Field(ge=0, lt=2**53 - 1)
    value: dict | None

    @model_validator(mode="after")
    def validate_projection(self) -> Self:
        if self.kind == "profile":
            valid_key = self.key == "preferences"
        elif self.kind == "conversation":
            valid_key = self.key == self.key.lower() and CHAT_ID.fullmatch(self.key)
        else:
            valid_key = self.key == self.key.lower() and ISSUE_ID.fullmatch(self.key)
        if not valid_key:
            raise ValueError("key")
        if self.value is not None:
            schema = {"profile": Profile, "conversation": Conversation, "note": Note}[self.kind]
            record = schema.model_validate(self.value)
            if isinstance(record, Conversation) and ("~" in self.key or valid_key["thread"] != self.key):
                thread = valid_key["thread"]
                if any(turn.context != thread for turn in record.turns):
                    raise ValueError("conversation context")
            if isinstance(record, Note):
                issue = record.issue
                key = ("demo:" if issue.demo else "") + f"{issue.repo.lower()}#{issue.number}"
                if key != self.key:
                    raise ValueError("identity")
            self.value = record.model_dump(exclude_unset=True)
        return self
