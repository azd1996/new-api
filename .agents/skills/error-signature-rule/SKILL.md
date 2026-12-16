---
name: error-signature-rule
description: >-
  Generate new-api detailed-error normalization rules (归一化规则 / 错误签名规则)
  from a raw upstream error string and the desired normalized display text. Use
  this whenever the user provides an error message and asks for a 归一化规则,
  错误签名规则, 错误归一化, 明细错误类型, wants an error collapsed/normalized to a
  stable signature (e.g. "展示为 ..." / "归一化后显示 ..."), or asks to validate or
  tune an existing rule's regex, signature, capture-group template, or
  attribution. Also use it for the 明细错误 page's "编辑归一化规则" configuration.
  Trigger even when the user only pastes an error and the expected short text.
---

# Error Signature Rule Generation

Generate or validate one `SignatureRule` for new-api's detailed error stats.
The runtime engine lives in `service/error_signature.go`; rules are ordered and
the **first matching enabled rule wins**, so a rule must describe a stable class
of errors, not a transient message.

## Input contract

The user gives (or implies):

1. A raw error string (often with dynamic IDs, timestamps, request IDs, status prefixes).
2. The desired normalized signature shown in the 明细错误 table.
3. Optionally an attribution (错误归因) and note.

If the user only gives an error and a desired short display, that is enough to
generate the rule. If no attribution is specified, propose the best value from
the standard set and say it is adjustable:

- `客户端问题-不可解决`
- `客户端问题-可解决`
- `源站问题`
- `上游网关问题`

## Rule schema

```json
{
  "name": "kebab-case-rule-name",
  "pattern": "Go RE2 regex matched against the complete raw error string",
  "signature": "fixed text or ${1}/${name} capture-group template",
  "attribution": "源站问题",
  "note": "why this class exists (optional)",
  "enabled": true
}
```

Key semantics:

- `pattern` is applied with `MatchString` (substring search, not anchored) to
  the **complete raw error**. No prefix/suffix stripping happens first.
- On a match, `signature` is the result. Fixed text is used verbatim; a
  template is expanded against **the first match** using Go's
  `ExpandString` (`${1}`, `${name}`, `$$` for a literal `$`). Unmatched raw
  prefix/suffix are discarded automatically.
- `name` is also the 明细错误类型 written to new error logs, so it must be a
  stable, human-readable class name.
- Built-in fallback normalization runs only when **no** user rule matches.
- New rules affect only errors logged after they are saved; historical rows are
  not reclassified.

## Workflow

1. **Find the invariant part.** Identify the fragment that is identical across
   every occurrence of this error class. Ignore dynamic prefixes such as
   `status_code=400,`, `InvokeModelWithResponseStream: operation error ...`,
   request IDs, timestamps, and account/model names.
2. **Choose the pattern style** (see below).
3. **Derive the signature.** If the desired output is a prefix/stable fragment,
   use fixed text. If it must retain a variable token (a provider name, a
   concrete reason, a model name), capture it in the pattern and reference it
   with `${1}` or `${name}`.
4. **Pick attribution** from the standard set; ask the user only when the class
   is genuinely ambiguous.
5. **Verify with the bundled script** before presenting the rule. Never present
   an unverified regex.

## Pattern design rules

- Escape literal regex metacharacters: `.` → `\.`, `(` `)` → `\(` `\)`,
  `+` → `\+`, `|` → `\|`, etc.
- Do **not** anchor with `^` or `$` unless the error truly always starts/ends
  that way. Raw errors often carry dynamic prefixes like `status_code=503, `.
- Match a distinctive stable fragment, not the whole message. A pattern that is
  too generic (e.g. `error`) will swallow unrelated errors and shadow later
  rules.
- Include enough context to be specific. Prefer
  `Cannot fetch content from the provided URL\.` over `Cannot fetch`.
- Go RE2 only: no lookaheads (`(?=...)`, `(?!...)`), no lookbehinds, no
  backreferences (`\1`), no atomic groups. `\b`, non-greedy `*?`, `(?s)`,
  `(?i)`, and named groups are supported.
- Use `(?s)` if the error may contain newlines that `.` must cross.
- When the desired output is exactly a stable prefix, pattern = escaped prefix
  (plus any trailing punctuation you want to require), signature = that prefix
  with no regex syntax.
- When the desired output keeps a variable piece, capture only that piece and
  reference it. Example:
  - Error: `ValidationException: invalid signature in request 12345`
  - Pattern: `ValidationException: ([a-z]+) signature in request`
  - Signature: `ValidationException: ${1} signature`

## Signature template rules

- `${1}` … `${9}`: numbered capture groups.
- `${name}`: named capture group (`(?P<name>...)`).
- `$$`: literal `$`.
- Fixed text without references is returned as-is.
- Do not put `.*` or raw regex syntax in `signature`; it is a template, not a
  pattern.
- The signature must be stable for the whole class — it is what rows are
  grouped by, so dynamic values (IDs, timestamps) must not leak into it.
- Prefer leaving the signature empty only when you intentionally want no
  signature; an empty signature produces an empty hash and rows become
  ungrouped. Normally supply a non-empty fixed/template value.

## Naming convention

- kebab-case, stable, describes the error class, not the transient text.
- Good: `bedrock-invalid-thinking-signature`, `url-blocked-by-rules`,
  `openai-content-policy-violation`.
- Bad: `error-400`, `rule-1`, `timeout-123`.

## Verification (mandatory)

Run the bundled verifier from the repo root with the raw error(s) the user
provided, including any prefixed/suffixed variants you can construct:

```bash
go run .agents/skills/error-signature-rule/scripts/verify_rule.go \
  -pattern '(?s)Cannot fetch content from the provided URL\.' \
  -signature 'Cannot fetch content from the provided URL' \
  'Cannot fetch content from the provided URL. The URL is blocked by ***.txt rules. Please confirm the URL is allowed to be crawled.' \
  'status_code=400, Cannot fetch content from the provided URL. The URL is blocked by ***.txt rules. (request id: abc123)'
```

The script:

- compiles the pattern with Go's RE2 engine (rejects PCRE-only syntax),
- warns about template references to non-existent capture groups,
- prints the normalized signature for each input,
- exits non-zero if any input does not match.

A rule is only valid if every representative raw error produces the expected
signature. If the user supplied only one raw error, construct at least one
variant with a dynamic prefix and request-id suffix and verify that too.

## Output format

Present the rule as a table for the UI plus a JSON object:

| 字段 | 值 |
| --- | --- |
| 规则名称（明细错误类型） | `...` |
| 匹配正则 | `...` |
| 归一化后的错误签名 | `...` |
| 错误归因 | `...` |
| 备注 | `...` |
| 启用 | 开 |

```json
{
  "name": "...",
  "pattern": "...",
  "signature": "...",
  "attribution": "...",
  "note": "...",
  "enabled": true
}
```

Then state clearly:

- where to add it (明细错误 page → 编辑归一化规则 → 添加规则 → 保存), and
- that the editor saves the full rule list, so existing rules are preserved;
  adding the new rule in the UI is preferred over a raw API call that would
  replace the list.

If the user asks for multiple error classes, output one rule per class, ordered
most-specific first, and verify each with the script.

## Common pitfalls

- **Anchoring**: `^Cannot fetch` fails when the raw error has a
  `status_code=...` prefix. Match unanchored.
- **Unescaped dots/brackets**: `***.txt` in the error must be matched as
  `\*\*\*\.txt` if used in the pattern.
- **Capture leakage**: a signature like `${1}` where group 1 captures a
  request ID creates unbounded distinct signatures. Capture the stable reason,
  not the dynamic token.
- **RE2 syntax**: lookahead/backreference patterns compile in PCRE but fail in
  Go, which would make the whole rule set fail to apply. The verifier catches
  this.
- **Wrong attribution semantics**: choose 归因 by who can fix it — 客户端问题
  (caller's request), 源站问题 (target site/provider content), 上游网关问题
  (gateway/provider infrastructure). If unsure, say so and let the user pick.
