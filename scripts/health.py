#!/usr/bin/env python3
"""The health check: the numbers in health.json may only get better. Reads the files git tracks.
usage: health.py | --write | --base <ref> | --list <rule> | --test"""
import json, os, re, subprocess, sys, tempfile
from collections import Counter
from datetime import date

CODE = re.compile(r"\.(ts|tsx|js|mjs|py|rs|swift|kt|contract|sh)$")
SKIP = re.compile(r"(^|/)(node_modules|vendor|dist|build|generated|\.exact|target|migrations|fixtures?|snapshots?)/|\.gen\.|\.min\.")
TEST = re.compile(r"(^|/)(tests?|e2e|__tests__)/|[._](test|spec|tests)\.|_test\.|test_[^/]*\.py$|(^|/)tests?\.rs$|_tests\.rs$")
RULES = ("files_over_500", "files_over_1000", "lines_over_500", "todo", "lint_off", "any", "test_skipped", "silent_catch")
CONFIG, ASK = "health.json", "Only Push Manager allows an exception."
LINT_OFF = r"eslint-disable|biome-ignore|oxlint-disable|@ts-ignore|@ts-expect-error|@ts-nocheck|# noqa|# type: ignore"
REASONED = (r"((# (ruff: )?noqa(:\s*[A-Z]+\d+(,\s*[A-Z]+\d+)*)?|# type: ignore(\[[^\]\n]*\])?)[ \t]*[-#]|(eslint|oxlint)-disable[^\n]*[ \t]--"
            r"|biome-ignore [^\n:]+:|@ts-(ignore|expect-error|nocheck)[ \t]*[:-]*)[ \t]*(?!noqa|type:)[^\W\d]{2,}")
STRING = r'"(?:\\.|[^"\\\n])*"'
QUOTED = STRING + r"|'(?:\\.|[^'\\\n])*'"
SLASH = r"(?P<c>//[^\n]*|/\*.*?\*/)|(?P<s>"
LEX = {  # comments and strings of each language; every other ending is read like C
    "py": r'(?P<c>#[^\n]*)|(?P<s>"""(?:\\.|[^\\])*?"""|' + r"'''(?:\\.|[^\\])*?'''|" + QUOTED + ")",
    "sh": r"(?P<c>(?<![^\s;])#[^\n]*)|" + r"""(?P<s>"(?:\\.|[^"\\])*"|'[^']*')""",
    "js": SLASH + r"`(?:\\.|[^`\\])*`|" + QUOTED + r")|(?P<r>(?<=[=(,:\[!&|?{};])[ \t]*/(?![/*])(?:\\.|\[(?:\\.|[^\]\n])*\]|[^/\\\n\[])+/)",
    # One character between single quotes only: a Rust lifetime has no closing quote.
    "other": SLASH + r'r#".*?"#|""".*?"""|' + STRING + r"|'(?:\\.|[^'\\\n])')",
    # Rust: block comments nest (one level read), strings span lines, raw strings end with their own number of #.
    "rs": r"(?P<c>//[^\n]*|/\*(?:/\*.*?\*/|(?!\*/).)*\*/)|(?P<s>" + r'b?r(?P<h>#*)".*?"(?P=h)|"(?:\\.|[^"\\])*"'
          + r"|'(?:\\u\{[0-9a-fA-F_]*\}|\\x[0-9a-fA-F]{2}|\\.|[^'\\\n])')",
}
TEST_MODULE = r"#\[cfg\(test\)\]\s*(?:#\[[^\]]*\]\s*)*(?:pub(?:\([^)]*\))?\s+)?mod\s+\w+\s*\{"
def views(name, text):
    """The text with only the code left, and with only the comments left; line numbers stay."""
    kind = name.rsplit(".", 1)[-1]
    code, comments = list(text), list(re.sub(r"[^\n]", " ", text))
    for m in re.finditer(LEX.get({"ts": "js", "tsx": "js", "mjs": "js"}.get(kind, kind), LEX["other"]), text, re.S):
        for i in range(*m.span()):
            if text[i] != "\n":
                code[i], comments[i] = " ", text[i] if m.lastgroup == "c" else " "
    return "".join(code), "".join(comments)
def test_lines(code):
    """The line numbers of the #[cfg(test)] modules of Rust code; none if the end of one is not found."""
    found = set()
    for m in re.finditer(TEST_MODULE, code):
        depth = 1
        for brace in re.compile(r"[{}]").finditer(code, m.end()):
            depth += 1 if brace.group() == "{" else -1
            if not depth:
                found.update(range(code.count("\n", 0, m.start()) + 1, code.count("\n", 0, brace.start()) + 2))
                break
        if depth:
            return set()
    return found
def hits(name, text):
    """rule -> the line numbers of one file."""
    code, comments = views(name, text)
    test, kind, total = bool(TEST.search(name)), name.rsplit(".", 1)[-1], text.count("\n")
    def at(pattern, view):
        return [view.count("\n", 0, m.start()) + 1 for m in re.finditer(pattern, view)]
    said = set(at(REASONED, comments) + (at(r"//[ \t]*[^\W\d]{2,}", comments) + at(r"\breason[ \t]*=", code) if kind == "rs" else []))
    off = at(LINT_OFF, comments) + (at(r"#!?\[allow\(", code) if kind == "rs" else [])
    found = {
        "todo": at(r"\b(TODO|FIXME|HACK|XXX)\b", comments),
        "lint_off": [line for line in off if line not in said],
        "test_skipped": at(r"\b(it|test|describe)\.(skip|todo|fixme)\b|@pytest\.mark\.skip\b|#\[ignore", code),
    }
    if test:
        return found
    silent = at(r"\bcatch\s*(\([^)]*\))?\s*\{\s*\}", code)
    if kind == "py":
        # A suppress is silent unless its own line says why nothing is lost.
        said = set(at(r"#\s*\w", comments))
        silent += at(r"\bexcept\b[^:]*:\s*pass\b", code) + [line for line in at(r"\bsuppress\(", code) if line not in said]
    if kind in ("ts", "tsx", "js", "mjs"):
        silent += at(r"\.catch\(\s*(async\s+)?(\([^()]*\)|\w+)\s*=>\s*(\{\s*\}|undefined\b)\s*,?\s*\)", code)
    # The size rules count code lines only: a Rust test module inside the file is not code.
    tests = test_lines(code) if kind == "rs" else set()
    sized = [line for line in range(1, total + 1) if line not in tests]
    found.update(silent_catch=sorted(silent), files_over_500=[501] * (len(sized) > 500),
                 files_over_1000=[1001] * (len(sized) > 1000), lines_over_500=sized[500:])
    if kind in ("ts", "tsx"):
        # A file that binds a value called any: `key: any,` there is the value, not the type.
        binds = re.search(r"import\s*\{[^}]*\bany\b[^}]*\}|\b(const|let|var|function)\s+any\b", code)
        found["any"] = at((r":\s*any\b(?!\s*[,}])" if binds else r":\s*any\b") + r"|<any\b|\bas any\b|\bany\[\]|,\s*any>", code)
    return found
def git(*args):
    return subprocess.run(["git", *args], capture_output=True, text=True, errors="replace")
def scan(config):
    """rule -> (path, line) of every hit in the tracked files of the working tree."""
    found, generated = {rule: [] for rule in RULES}, tuple(config.get("generated", []))
    for name in git("ls-files", "-z").stdout.split("\0"):
        if not CODE.search(name) or SKIP.search(name) or (generated and name.startswith(generated)) or not os.path.isfile(name) or os.path.islink(name):
            continue
        with open(name, encoding="utf-8", errors="replace") as file:
            for rule, lines in hits(name, file.read()).items():
                found[rule] += [(name, line) for line in lines]
    return found
def count(found, config):
    """The numbers after the exceptions, and what is wrong with the exceptions."""
    numbers, wrong = {rule: len(found[rule]) for rule in RULES}, []
    for e in config.get("exceptions", []):
        rule, label = e.get("rule"), f"exception {e.get('rule')} {e.get('file')}"
        if rule not in (*RULES, "alert"):
            wrong.append(f"{label}: unknown rule")
        elif not str(e.get("reason", "")).strip() or not e.get("until"):
            wrong.append(f"{label}: needs a reason and an until date")
        elif date.fromisoformat(e["until"]) < date.today():
            wrong.append(f"{label}: ended on {e['until']}")
        elif rule == "alert":
            continue
        elif "count" not in e:
            wrong.append(f"{label}: needs a count")
        elif (have := sum(path == e.get("file") for path, _ in found[rule])) < e["count"]:
            wrong.append(f"{label}: says {e['count']} hits, the file has {have}")
        else:
            numbers[rule] -= e["count"]
    return numbers, wrong
def against(ref, config):
    """What health.json allows today that health.json of the ref did not."""
    if git("rev-parse", "--verify", "--quiet", ref + "^{commit}").returncode:
        return [f"{ref}: no such commit"]
    shown = git("show", f"{ref}:{CONFIG}")
    if shown.returncode:
        return print(f"{ref} has no {CONFIG}: nothing to compare with.") or []
    base = json.loads(shown.stdout)
    wrong = [f"{rule}: {CONFIG} says {new}, {ref} says {base['numbers'][rule]}" for rule, new in config["numbers"].items()
             if new > base["numbers"].get(rule, new)]
    for e in config.get("exceptions", []):
        if not any(o.get("rule") == e.get("rule") and o.get("file") == e.get("file") and o.get("count", 0) >= e.get("count", 0)
                   and o.get("until", "") >= e.get("until", "") for o in base.get("exceptions", [])):
            wrong.append(f"new exception: {e.get('rule')} {e.get('file')}")
    wrong += [f"new generated line: {line}" for line in config.get("generated", []) if line not in base.get("generated", [])]
    return wrong + [ASK] if wrong else []
def main(args):
    os.chdir(git("rev-parse", "--show-toplevel").stdout.strip() or ".")
    config = json.load(open(CONFIG, encoding="utf-8")) if os.path.exists(CONFIG) else None
    found = scan(config or {})
    if args[:1] == ["--list"] and args[1:]:
        if args[1] not in RULES:
            return print(f"Unknown rule: {args[1]}. Rules: {', '.join(RULES)}") or 1
        for path, line in found[args[1]]:
            text = open(path, encoding="utf-8", errors="replace").read().split("\n")[line - 1]
            print(f"{path}:{line} {text.strip()}"[:150])
        return 0
    base = args[1] if args[:1] == ["--base"] and len(args) == 2 else None
    if args not in ([], ["--write"]) and not base:
        return print(__doc__) or 2
    if config is None and args != ["--write"]:
        return print(f"No {CONFIG}. Make it with: python3 scripts/health.py --write") or 1
    numbers, wrong = count(found, config or {})
    print(" ".join(f"{rule}={n}" for rule, n in numbers.items()))
    old = config["numbers"] if config else numbers
    higher = [rule for rule in RULES if numbers[rule] > old.get(rule, 0)]
    for rule in higher:
        print(f"WORSE {rule} {old.get(rule, 0)} -> {numbers[rule]}. Most hits:")
        for path, n in Counter(path for path, _ in found[rule]).most_common(5):
            print(f"  {n:6} {path}")
    print("".join(line + "\n" for line in wrong), end="")
    if args == ["--write"]:
        if higher or wrong:
            return print(f"{CONFIG} is not changed: --write only lowers numbers.") or 1
        with open(CONFIG, "w", encoding="utf-8") as file:
            print(json.dumps({**(config or {"generated": [], "exceptions": []}), "numbers": numbers}, indent=2, ensure_ascii=False), file=file)
        return 0
    lower = [rule for rule in RULES if numbers[rule] < old.get(rule, 0)]
    if lower:
        print("".join(f"BETTER {rule} {old[rule]} -> {numbers[rule]}\n" for rule in lower) + "Lower health.json: python3 scripts/health.py --write")
    refused = against(base, config) if base else []
    print("".join(line + "\n" for line in refused), end="")
    return 1 if higher or lower or wrong or refused else 0
def test():
    def one(name, text):
        return {rule: len(lines) for rule, lines in hits(name, text).items() if lines}
    long = "x = 1\n" * (1001 if not SKIP.search("src/clock.py") and not SKIP.search("scripts/build_openapi.ts") else 0)
    assert one("a.py", long) == {"files_over_500": 1, "files_over_1000": 1, "lines_over_500": 501} and one("tests/test_a.py", long) == {}
    # 590 lines, 286 of them code: a test module in the middle, with braces in a string, a character and comments.
    inside = ('#[cfg(test)]\nmod tests {\n    const A: &str = "}";\n    const B: char = \'}\';\n    const C: &str = r##"\n}"# }\n"##;\n'
              "    // }\n    /* /* */ } */\n    fn f<'a>(x: &'a str) {}\n")
    inside += "    fn g() {}\n" * (303 - inside.count("\n")) + "}\n"
    mixed = "fn a() {}\n" * 100 + inside + "fn b() {}\n" * 186
    assert mixed.count("\n") == 590 and one("a.rs", mixed) == {}
    assert one("a.rs", mixed + "fn c() {}\n" * 215) == {"files_over_500": 1, "lines_over_500": 1}
    assert one("a.rs", mixed.replace(inside, inside[:-2] + "\n")) == {"files_over_500": 1, "lines_over_500": 90}
    assert one("a.py", "x = 1  # TODO\n") == {"todo": 1} and one("a.rs", "fn f<'a>(x: &'a str) {} // TODO\n") == {"todo": 1}
    assert one("a.py", 'P = r"(TODO|FIXME)"\n"""TODO"""\n') == {} and one("a.ts", 'const p = /TODO|"/; const s = "TODO";\n') == {}
    assert one("a.ts", "// eslint-disable-next-line\n/* @ts-ignore */\n") == {"lint_off": 2} and one("a.rs", "#[allow(dead_code)]\n") == {"lint_off": 1}
    assert one("a.py", 'BAD = "x = 1  # noqa"\n') == {} and one("a.py", "import x  # noqa\n") == {"lint_off": 1}
    said = "import x  # noqa: F401 - re-exported\ny = 1  # type: ignore[misc]  # _dump is untyped\nz = 1  # noqa: E501 # 주소가 길다\n"
    assert one("a.py", said) == {} and one("a.py", "y = 1  # type: ignore[misc]  # noqa: F401\n# why\nimport x  # noqa: F401\n") == {"lint_off": 3}
    assert one("a.ts", "// oxlint-disable-next-line a/b -- typed so\n// @ts-expect-error: bad on purpose\n") == {} and one("a.ts", "// why, above\n// eslint-disable-next-line a/b\n") == {"lint_off": 1}
    assert one("a.rs", "#[allow(dead_code)] // read by the macro\n#[allow(unused, reason = \"ffi\")]\n") == {}
    assert one("a.ts", "let a: any; f<any>(a as any); const b: any[] = []; let c: Map<string, any>;\n") == {"any": 5}
    assert one("a.ts", '// x: any\nconst s = "as any";\n') == {} and one("a.py", "def f(x: int): return any(x)\n") == {}
    assert one("a.ts", 'import { any, obj } from "./z";\nsse({ event: any, b: 1 });\nfunction f(x: any) {}\n') == {"any": 1}
    assert one("a.test.ts", "it.skip('x')\n") == {"test_skipped": 1} and one("a.py", "@pytest.mark.skip\n") == {"test_skipped": 1}
    assert one("a.py", "@pytest.mark.skipif(not x, reason='no x')\n") == {}
    silent = "try:\n    a()\nexcept A as e:\n    pass\ntry:\n    a()\nexcept (B,\n        C):  # why\n    pass\n"
    assert one("a.py", silent) == {"silent_catch": 2} and one("a.py", "try:\n    a()\nexcept A:\n    log()\n") == {}
    assert one("a.py", "with suppress(A):\n    a()\nwith contextlib.suppress(B):  #\n    b()\n") == {"silent_catch": 2}
    assert one("a.py", "with suppress(A):  # nothing is lost\n    a()\nfrom contextlib import suppress\n") == {}
    assert one("a.ts", "try { a() } catch {}\np.catch(() => {});\np.catch(() => undefined);\ntry {} catch (e) { /* no */ }\n") == {"silent_catch": 4}
    assert one("a.ts", "p.catch(() => null);\n") == {} and one("a.swift", "do { try a() } catch {}\n") == {"silent_catch": 1}
    with tempfile.TemporaryDirectory() as folder:
        def shell(*args):
            subprocess.run(["git", "-C", folder, "-c", "user.name=t", "-c", "user.email=t@t", *args], check=True)
        def put(name, text):
            with open(os.path.join(folder, name), "w") as file:
                file.write(text)
            shell("add", name)
        def run(*args, **env):
            done = subprocess.run([sys.executable, os.path.abspath(__file__), *args], cwd=folder, capture_output=True, text=True, env={**os.environ, **env})
            return done.returncode, done.stdout + done.stderr
        def config(**change):
            put(CONFIG, json.dumps({**json.load(open(os.path.join(folder, CONFIG))), **change}))
        def commit():
            shell("add", "-A")
            shell("commit", "-qm", "x")
        shell("init", "-q")
        put("a.py", "x = 1\n")
        commit()
        assert run("--write")[0] == 0 and run()[0] == 0
        assert run("--base", "HEAD") == (0, run()[1] + f"HEAD has no {CONFIG}: nothing to compare with.\n")
        assert run("--base", "nowhere")[0] == 1
        commit()
        put("a.py", "x = 1  # TODO\n")
        code, out = run()
        assert code == 1 and "WORSE todo 0 -> 1" in out and "a.py" in out
        assert run("--write")[0] == 1 and json.load(open(os.path.join(folder, CONFIG)))["numbers"]["todo"] == 0
        assert run("--list", "todo") == (0, "a.py:1 x = 1  # TODO\n")
        entry = {"rule": "todo", "file": "a.py", "count": 1, "reason": "r", "until": "9999-01-01"}
        alert = {"rule": "alert", "file": "some-package", "reason": "r", "until": "9999-01-01"}
        config(exceptions=[entry, alert])
        assert run()[0] == 0
        for bad, says in (({**entry, "count": 2}, "says 2 hits"), ({**entry, "until": "2000-01-01"}, "ended on"), ({**alert, "rule": "todo"}, "needs a count"),
                          ({**entry, "reason": " "}, "needs a reason"), ({**alert, "until": "2000-01-01"}, "ended on"),
                          ({**alert, "reason": ""}, "needs a reason"), ({**alert, "rule": "nonsense"}, "unknown rule")):
            config(exceptions=[bad])
            code, out = run()
            assert code == 1 and says in out and "Traceback" not in out, bad
        config(exceptions=[entry], generated=["b/"])
        for env in ({}, {"HEALTH_ALLOW": "1"}):
            code, out = run("--base", "HEAD", **env)
            assert code == 1 and "new exception: todo a.py" in out and "new generated line: b/" in out and ASK in out
        put("a.py", "x = 1\n")
        config(exceptions=[], generated=[], numbers={**dict.fromkeys(RULES, 0), "todo": 1})
        code, out = run()
        assert code == 1 and "BETTER todo 1 -> 0" in out and "--write" in out
        code, out = run("--base", "HEAD")
        assert code == 1 and "todo: health.json says 1, HEAD says 0" in out
        assert run("--write")[0] == 0 and run("--base", "HEAD")[0] == 0
        assert run("--list", "nonsense")[0] == 1
        config(exceptions=[alert])
        assert "new exception: alert some-package" in run("--base", "HEAD")[1]
        commit()
        config(exceptions=[{**alert, "until": "9999-02-01"}])
        assert "new exception: alert some-package" in run("--base", "HEAD")[1]
    return print("ok") or 0
if __name__ == "__main__":
    sys.exit(test() if sys.argv[1:] == ["--test"] else main(sys.argv[1:]))
